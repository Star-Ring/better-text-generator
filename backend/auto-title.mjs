/**
 * 事件驱动的新会话自动标题监听器（原版 CodexHost 独立插件版）
 * - 通过客户端通道 /v1/events 订阅 turn/completed 与 thread/name/updated 事件（替代定时全量轮询）
 * - 启动全量盘点既有会话（不截断 40 条），盘点失败 fail-safe 保护全部旧标题
 * - 严格首轮门禁、跳过子智能体与临时线程、改名成功后才落盘偏好
 * - 检测用户手动改名后立即中止在途自动生成并锁定 manualTitle
 */

import {
  isAutoReplaceableTitleSource,
  isTitleDefaultOrFallback,
  needsAutoTitle,
  resolveSessionTitlePolicy,
} from "../shared/contract.mjs";
import { sanitizeGeneratedTitle } from "./prompts.mjs";
import { isAbortError } from "./providers.mjs";
import { readSessionTitlePrefs, updateSessionTitlePref } from "./store.mjs";

const DEFAULT_DEBOUNCE_MS = 600;
const MAX_TRACKED_THREADS = 500;
const PLUGIN_RENAME_WINDOW_MS = 6_000;

function createWatcherAbortError(message = "Auto-title aborted") {
  const err = new Error(message);
  err.name = "AbortError";
  err.code = "ABORTED";
  return err;
}

export class AutoTitleWatcher {
  #dataDir;
  #bridge;
  #readSettings;
  #computeTitleTargetStatus;
  #runDirectGeneration;
  #renameWithTracking;
  #debounceMs;

  #knownAtBootIds = new Set();
  #autoTitledIds = new Set();
  #inFlightControllers = new Map();
  #pendingTimers = new Map();
  #recentPluginRenames = new Map();
  #closeAbortController = new AbortController();

  #unsubscribe = null;
  #bootSeedPromise = null;
  #bootSeedState = "unseeded"; // "unseeded" | "ready" | "failed"
  #startedAtMs = 0;
  #started = false;
  #closed = false;

  constructor({
    dataDir,
    bridge,
    readSettings,
    computeTitleTargetStatus,
    runDirectGeneration,
    renameSession,
    debounceMs = DEFAULT_DEBOUNCE_MS,
  }) {
    this.#dataDir = dataDir;
    this.#bridge = bridge;
    this.#readSettings = readSettings;
    this.#computeTitleTargetStatus = computeTitleTargetStatus;
    this.#runDirectGeneration = runDirectGeneration;
    this.#renameWithTracking = renameSession;
    this.#debounceMs = debounceMs;
  }

  /**
   * 启动事件订阅并在启用自动标题时盘点全量既有会话
   */
  start() {
    if (this.#started || this.#closed) return;
    this.#started = true;
    this.#startedAtMs = Date.now();
    void this.#seedBootIfConfigured();
    if (typeof this.#bridge.subscribeEvents === "function") {
      this.#unsubscribe = this.#bridge.subscribeEvents(
        (event) => this.handleClientEvent(event),
        { signal: this.#closeAbortController.signal },
      );
    }
  }

  /**
   * 记录插件自身发起的重命名，避免将插件写回的标题误判为外部手动修改
   */
  recordPluginRename(threadId, title) {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return;
    this.#recentPluginRenames.set(cleanId, {
      title: String(title || "").trim(),
      at: Date.now(),
    });
    if (this.#recentPluginRenames.size > MAX_TRACKED_THREADS) {
      const cutoff = Date.now() - PLUGIN_RENAME_WINDOW_MS;
      for (const [id, entry] of this.#recentPluginRenames) {
        if (entry.at < cutoff) this.#recentPluginRenames.delete(id);
      }
    }
  }

  /**
   * 用户显式切回 AI 模式或要求重生成时清除已处理标记
   */
  resetThread(threadId) {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return;
    this.#autoTitledIds.delete(cleanId);
  }

  /**
   * 确认用户手动改名后，立即中止排队/在途自动生成并标记保护，绝不覆盖人工标题
   */
  markManual(threadId) {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (!cleanId) return;
    const pendingTimer = this.#pendingTimers.get(cleanId);
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      this.#pendingTimers.delete(cleanId);
    }
    const controller = this.#inFlightControllers.get(cleanId);
    if (controller && !controller.signal.aborted) {
      controller.abort(createWatcherAbortError("Thread renamed manually"));
    }
    this.#markAutoTitled(cleanId);
  }

  /**
   * 停止事件监听并中止全部进行中的自动标题生成任务
   */
  close() {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#unsubscribe?.();
    } catch {
      // 忽略取消订阅异常
    }
    this.#unsubscribe = null;
    for (const timer of this.#pendingTimers.values()) {
      clearTimeout(timer);
    }
    this.#pendingTimers.clear();
    const abortErr = createWatcherAbortError("Auto-title watcher closed");
    for (const controller of this.#inFlightControllers.values()) {
      if (!controller.signal.aborted) {
        controller.abort(abortErr);
      }
    }
    if (!this.#closeAbortController.signal.aborted) {
      this.#closeAbortController.abort(abortErr);
    }
  }

  /**
   * 处理来自 CodexHost 客户端通道 /v1/events 的事件
   */
  handleClientEvent(event) {
    if (this.#closed || !event || typeof event !== "object") return;
    if (event.type !== "changed") return;
    const threadId = typeof event.threadId === "string" ? event.threadId.trim() : "";
    if (!threadId) return;

    if (event.method === "thread/name/updated") {
      void this.#handleExternalRenameEvent(threadId);
      return;
    }

    if (event.method !== "turn/completed") return;
    const status = event.completedTurn?.status;
    if (status === "failed" || status === "cancelled" || status === "interrupted") return;
    if (this.#autoTitledIds.has(threadId) || this.#inFlightControllers.has(threadId)) return;

    const existingTimer = this.#pendingTimers.get(threadId);
    if (existingTimer) clearTimeout(existingTimer);
    const timer = setTimeout(() => {
      this.#pendingTimers.delete(threadId);
      void this.maybeAutoTitleThread(threadId);
    }, this.#debounceMs);
    timer.unref?.();
    this.#pendingTimers.set(threadId, timer);
  }

  /**
   * 当收到外部 thread/name/updated 时，检测已由 AI 命名的会话是否被用户手动改写，若是则锁定 manualTitle
   */
  async #handleExternalRenameEvent(threadId) {
    if (this.#closed) return;
    try {
      const [prefs, context] = await Promise.all([
        readSessionTitlePrefs(this.#dataDir).catch(() => ({})),
        this.#bridge.readSessionContext(threadId).catch(() => null),
      ]);
      if (this.#closed || !context || context.threadReadOk !== true) return;
      const newTitle = typeof context.title === "string" ? context.title.trim() : "";
      if (!newTitle) return;

      const recent = this.#recentPluginRenames.get(threadId);
      if (recent && Date.now() - recent.at <= PLUGIN_RENAME_WINDOW_MS && recent.title === newTitle) {
        return;
      }

      const pref = prefs[threadId];
      // 若曾由本插件 AI 命名，且新标题既非 aiTitle 也非 nativeTitle，确认属于用户手动改名
      const editedAfterAi = Boolean(
        pref?.generatedOnce &&
          pref?.aiTitle &&
          newTitle !== pref.aiTitle &&
          newTitle !== pref.nativeTitle,
      );
      // 若宿主明确提供 titleSource === "user"/"manual"（未来兼容），也立即锁定
      const explicitManualSource =
        context.titleSource === "user" || context.titleSource === "manual";

      if (editedAfterAi || explicitManualSource) {
        this.markManual(threadId);
        if (pref?.manualTitle !== newTitle) {
          await updateSessionTitlePref(this.#dataDir, threadId, {
            manualTitle: newTitle,
            hidden: true,
          }).catch(() => undefined);
        }
      }
    } catch {
      // 忽略瞬态读取失败
    }
  }

  async #seedBootIfConfigured() {
    const settings = await this.#readSettings().catch(() => null);
    if (!settings || settings.titleGenerationMode !== "auto-first" || !settings.routing?.title) {
      return;
    }
    await this.#ensureBootSeeded();
  }

  /**
   * 启动目录全量盘点（不截断 40 条）；失败时 fail-safe 并保留下次事件重试能力
   */
  async #ensureBootSeeded() {
    if (this.#bootSeedState === "ready" || this.#closed) return;
    if (!this.#bootSeedPromise) {
      const attempt = (async () => {
        try {
          const catalog =
            typeof this.#bridge.readCatalogThreads === "function"
              ? await this.#bridge.readCatalogThreads()
              : await this.#readFallbackCatalog();
          if (!catalog?.ok) {
            this.#bootSeedState = "failed";
            return;
          }
          for (const item of catalog.threads) {
            if (
              typeof item.createdAt === "number" &&
              this.#startedAtMs > 0 &&
              item.createdAt > this.#startedAtMs
            ) {
              continue;
            }
            if (item.threadId && !needsAutoTitle(item.title, item.preview)) {
              this.#knownAtBootIds.add(item.threadId);
            }
          }
          this.#bootSeedState = "ready";
        } finally {
          if (this.#bootSeedState !== "ready") {
            this.#bootSeedPromise = null;
          }
        }
      })();
      this.#bootSeedPromise = attempt;
    }
    await this.#bootSeedPromise;
  }

  async #readFallbackCatalog() {
    try {
      const listed = await this.#bridge.listSessionsAndWorkspaces?.();
      if (!listed || !Array.isArray(listed.sessions)) {
        return { ok: false, threads: [] };
      }
      return { ok: true, threads: listed.sessions };
    } catch {
      return { ok: false, threads: [] };
    }
  }

  /**
   * 检查并按需为指定已完成首轮的未命名/默认标题会话生成 AI 标题
   */
  async maybeAutoTitleThread(threadId) {
    const cleanId = typeof threadId === "string" ? threadId.trim() : "";
    if (this.#closed || !cleanId) return false;
    if (this.#autoTitledIds.has(cleanId) || this.#inFlightControllers.has(cleanId)) return false;

    const threadController = new AbortController();
    const onCloseAbort = () =>
      threadController.abort(
        this.#closeAbortController.signal.reason ?? createWatcherAbortError("Watcher closed"),
      );
    if (this.#closeAbortController.signal.aborted) return false;
    this.#closeAbortController.signal.addEventListener("abort", onCloseAbort, { once: true });
    this.#inFlightControllers.set(cleanId, threadController);

    try {
      await this.#ensureBootSeeded();
      // 启动目录盘点失败时 fail-safe：保护所有既有标题，绝不外发会话内容或改名
      if (this.#closed || threadController.signal.aborted || this.#bootSeedState !== "ready") {
        return false;
      }

      if (this.#knownAtBootIds.has(cleanId)) {
        this.#markAutoTitled(cleanId);
        return false;
      }

      const [settings, prefs] = await Promise.all([
        this.#readSettings(),
        readSessionTitlePrefs(this.#dataDir).catch(() => ({})),
      ]);
      if (this.#closed || threadController.signal.aborted) return false;
      if (!settings?.routing?.title) return false;

      const pref = prefs[cleanId];
      const policy = resolveSessionTitlePolicy(settings, pref);
      if (policy.effectiveMode !== "auto-first" || policy.generatedOnce || policy.isManualProtected) {
        return false;
      }

      const titleAvail = await this.#computeTitleTargetStatus(settings);
      if (!titleAvail?.available) return false;
      if (this.#closed || threadController.signal.aborted) return false;

      const context = await this.#bridge.readSessionContext(cleanId).catch(() => null);
      if (!context || !context.excerpt) return false;

      // 无法核实会话元数据或回合历史时 fail-safe，保护已有标题
      if (context.threadReadOk !== true || context.turnsReadOk !== true) return false;

      // 跳过子智能体派生线程与临时隐藏线程，避免覆盖子智能体角色/任务名
      if (context.isSubagent === true || context.ephemeral === true) {
        this.#markAutoTitled(cleanId);
        return false;
      }

      // 仅对真正的首轮会话自动命名，排除多轮历史会话
      if (
        (context.turnCount ?? 0) > 1 ||
        (context.completedAssistantTurns ?? 0) > 1 ||
        context.hasMoreTurns === true
      ) {
        this.#markAutoTitled(cleanId);
        return false;
      }

      // 仅在当前标题为空、默认占位、首句兜底或自动生成的原生标题时生成，绝不覆盖手动标题
      if (
        (pref?.manualTitle && pref.manualTitle === context.title) ||
        !isTitleDefaultOrFallback(context.title, {
          firstUserMessage: context.firstUserMessage,
          preview: context.preview,
          titleSource: context.titleSource,
        })
      ) {
        this.#markAutoTitled(cleanId);
        return false;
      }

      if (this.#closed || threadController.signal.aborted) return false;

      const generated = await this.#runDirectGeneration({
        task: "title",
        input: context.excerpt,
        settings,
        signal: threadController.signal,
      });

      const cleanTitle = sanitizeGeneratedTitle(generated?.text || "");
      if (!cleanTitle) return false;

      if (this.#closed || threadController.signal.aborted) return false;

      // 写回前二次核实：全局/单会话偏好未切为 manual/native，且生成期间未被手动改名
      const [latestSettings, latestPrefs, latest] = await Promise.all([
        this.#readSettings(),
        readSessionTitlePrefs(this.#dataDir).catch(() => ({})),
        this.#bridge.readSessionContext(cleanId).catch(() => null),
      ]);
      if (this.#closed || threadController.signal.aborted) return false;

      const latestPref = latestPrefs[cleanId];
      const latestPolicy = resolveSessionTitlePolicy(latestSettings, latestPref);
      if (
        latestPolicy.effectiveMode !== "auto-first" ||
        latestPolicy.generatedOnce ||
        latestPolicy.isManualProtected
      ) {
        return false;
      }
      if (!latest || latest.threadReadOk !== true) {
        return false;
      }
      const titleChangedMidRun = latest.title !== context.title;
      const latestStillReplaceable =
        !(latestPref?.manualTitle && latestPref.manualTitle === latest.title) &&
        isTitleDefaultOrFallback(latest.title, {
          firstUserMessage: latest.firstUserMessage,
          preview: latest.preview,
          titleSource: latest.titleSource,
        });
      if (
        !latestStillReplaceable ||
        (titleChangedMidRun && !isAutoReplaceableTitleSource(latest.titleSource))
      ) {
        this.#markAutoTitled(cleanId);
        return false;
      }

      const baselineTitle = latest.title || context.title;
      const nativeSnapshot =
        !latestPref?.nativeTitle && baselineTitle && baselineTitle !== latestPref?.aiTitle
          ? baselineTitle
          : "";

      // 严格先确认重命名成功（不吞错），再持久化 generatedOnce/hidden 与标记已处理
      await this.#renameWithTracking(cleanId, cleanTitle);
      this.#markAutoTitled(cleanId);
      await updateSessionTitlePref(this.#dataDir, cleanId, {
        generatedOnce: true,
        hidden: latestSettings.hideAfterFirstTitle,
        ...(nativeSnapshot ? { nativeTitle: nativeSnapshot } : {}),
        aiTitle: cleanTitle,
        manualTitle: "",
      });
      return true;
    } catch (error) {
      if (this.#closed || threadController.signal.aborted || isAbortError(error, threadController.signal)) {
        return false;
      }
      return false;
    } finally {
      this.#closeAbortController.signal.removeEventListener("abort", onCloseAbort);
      if (this.#inFlightControllers.get(cleanId) === threadController) {
        this.#inFlightControllers.delete(cleanId);
      }
    }
  }

  #markAutoTitled(threadId) {
    if (this.#autoTitledIds.size >= MAX_TRACKED_THREADS) {
      this.#autoTitledIds.clear();
    }
    this.#autoTitledIds.add(threadId);
  }
}
