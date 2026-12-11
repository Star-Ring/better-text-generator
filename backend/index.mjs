/**
 * CodexHost 文本生成器单实例 Node 后端入口
 * - 统一托管自定义 API 提供方与本机 0600 凭据存储
 * - 桥接 CodexHost 当前模型与会话重命名能力
 * - 执行真实 SSE 流式生成、只读 Git 检查与可选新会话自动标题补全
 */

import { randomUUID } from "node:crypto";
import path from "node:path";
import {
  CODEXHOST_PROVIDER_ID,
  GENERATION_TASKS,
  createCodedError,
  normalizeSettings,
  resolveEffectiveTarget,
  resolveSessionTitlePolicy,
  slotForTask,
} from "../shared/contract.mjs";
import { createCodexHostBridge } from "./codexhost-bridge.mjs";
import { inspectGitRepository } from "./git.mjs";
import { buildGenerationPrompts, sanitizeGeneratedTitle } from "./prompts.mjs";
import { fetchProviderModels, streamCustomProviderCompletion } from "./providers.mjs";
import {
  deleteProvider,
  getProviderWithSecret,
  listPublicProviders,
  maskSecrets,
  readExtendedConfig,
  readSessionTitlePrefs,
  toggleProviderEnabled,
  updateProviderProbe,
  updateSessionTitlePref,
  upsertProvider,
  writeExtendedConfig,
} from "./store.mjs";

const MAX_JOBS = 40;
const JOB_TTL_MS = 10 * 60_000;
const AUTO_TITLE_INTERVAL_MS = 3_000;

/**
 * 严格对应 manifest.json 中 settingsSchema 声明的标量键，
 * 避免向 ctx.writeSettings 写入未声明键触发宿主 Unknown extension setting 错误
 */
export const SCHEMA_SETTING_KEYS = Object.freeze([
  "titleGenerationMode",
  "showInlineControls",
  "hideAfterFirstTitle",
  "showComposerButton",
  "showWidget",
  "widgetAutoTuck",
  "workbenchEnabled",
  "streamMode",
  "reasoningEffort",
  "shortcutEnabled",
]);

function pickSchemaSettings(settings) {
  const out = {};
  for (const key of SCHEMA_SETTING_KEYS) {
    if (settings[key] !== undefined) out[key] = settings[key];
  }
  return cleanJson(out);
}

function pickExtendedConfig(settings) {
  return cleanJson({
    codexHostEnabled: settings.codexHostEnabled,
    routing: settings.routing,
    titleInstructions: settings.titleInstructions,
    temperature: settings.temperature,
    maxTokens: settings.maxTokens,
    timeoutSeconds: settings.timeoutSeconds,
    commitStyle: settings.commitStyle,
  });
}

/**
 * 递归清洗 IPC 返回值，剔除 undefined/函数/非有限数，保证严格符合 Host JSON 序列化要求
 */
export function cleanJson(value) {
  if (value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => (item === undefined ? null : cleanJson(item)));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
    out[k] = cleanJson(v);
  }
  return out;
}

/**
 * 判断某个会话标题是否属于“未命名、新建默认名或首句硬截断兜底标题”，用于自动标题补全守卫
 */
function needsAutoTitle(title, preview = "") {
  const t = typeof title === "string" ? title.trim() : "";
  if (!t) return true;
  if (/^(?:untitled|new\s+chat|new\s+session|新建对话|新会话|未命名)/iu.test(t)) return true;
  // CodexHost 首句兜底标题常见特征：长度接近 60 且以省略号结尾，或直接等同于首句预览前缀
  if (t.length >= 48 && (t.endsWith("…") || t.endsWith("..."))) return true;
  const p = typeof preview === "string" ? preview.replace(/\s+/gu, " ").trim() : "";
  if (p && t.length >= 24 && p.startsWith(t.replace(/[….]$/u, ""))) return true;
  return false;
}

export async function activate(ctx, options = {}) {
  const codexHostDataDir = options.codexHostDataDir ?? path.resolve(ctx.dataDir, "..", "..");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const bridge = options.bridge ?? createCodexHostBridge(codexHostDataDir, fetchImpl);

  const jobs = new Map();
  const autoTitledIds = new Set();
  const knownAtBootIds = new Set();
  let bootSeeded = false;
  let disposed = false;
  let autoTitleTimer = null;
  let autoTitleRunning = false;
  let cachedCodexHost = { connected: false, harnesses: [], models: [], updatedAt: 0 };
  let activeWebSession = null;

  const pruneJobs = () => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.status !== "streaming" && now - job.updatedAt > JOB_TTL_MS) {
        jobs.delete(id);
      }
    }
    while (jobs.size > MAX_JOBS) {
      const oldest = jobs.keys().next().value;
      const entry = jobs.get(oldest);
      if (entry?.status === "streaming") break;
      jobs.delete(oldest);
    }
  };

  async function readMergedSettings() {
    const [hostSettings, extConfig] = await Promise.all([
      ctx.readSettings().catch(() => ({})),
      readExtendedConfig(ctx.dataDir).catch(() => ({})),
    ]);
    return normalizeSettings({
      ...(extConfig && typeof extConfig === "object" ? extConfig : {}),
      ...(hostSettings && typeof hostSettings === "object" ? hostSettings : {}),
    });
  }

  async function writeMergedSettings(nextSettings, previousSettings = null) {
    const normalized = normalizeSettings(nextSettings);
    const rawHost = await ctx.readSettings().catch(() => null);
    const nextSchema = pickSchemaSettings(normalized);
    const hasUnknownRawKey =
      rawHost &&
      typeof rawHost === "object" &&
      Object.keys(rawHost).some((key) => !SCHEMA_SETTING_KEYS.includes(key));
    const prevSchema =
      rawHost && typeof rawHost === "object"
        ? rawHost
        : previousSettings
          ? pickSchemaSettings(normalizeSettings(previousSettings))
          : null;
    const schemaChanged =
      !prevSchema ||
      hasUnknownRawKey ||
      SCHEMA_SETTING_KEYS.some((key) => prevSchema[key] !== nextSchema[key]);

    await writeExtendedConfig(ctx.dataDir, pickExtendedConfig(normalized));
    if (schemaChanged) {
      try {
        await ctx.writeSettings(nextSchema);
      } catch {
        // 遇到 settingsRevision 瞬态竞争时重试一次
        await ctx.readSettings().catch(() => ({}));
        await ctx.writeSettings(nextSchema);
      }
    }
    return normalized;
  }

  async function refreshCodexHostState(force = false) {
    const now = Date.now();
    if (!force && now - cachedCodexHost.updatedAt < 12_000 && cachedCodexHost.updatedAt > 0) {
      return cachedCodexHost;
    }
    try {
      const inspected = await bridge.inspectModels(ctx);
      cachedCodexHost = {
        ...inspected,
        updatedAt: Date.now(),
      };
    } catch {
      cachedCodexHost = { connected: false, harnesses: [], models: [], updatedAt: Date.now() };
    }
    return cachedCodexHost;
  }

  /**
   * 依据任务与可选临时覆写解析最终生效的提供方与模型
   */
  async function resolveExecutionTarget(settings, task, overrideTarget = null) {
    const slot = slotForTask(task);
    const chosen = overrideTarget || resolveEffectiveTarget(settings.routing, slot);
    if (!chosen) {
      throw createCodedError(
        "NO_MODEL_CONFIGURED",
        "尚未为该任务配置模型。请先在「文本生成器」中添加 API 或选择 CodexHost 当前模型。",
      );
    }

    if (chosen.providerId === CODEXHOST_PROVIDER_ID) {
      if (!settings.codexHostEnabled) {
        throw createCodedError("PROVIDER_DISABLED", "已停用「CodexHost 当前模型」，请先开启或切换自定义 API。");
      }
      const chState = await refreshCodexHostState(false);
      if (!chState.connected) {
        throw createCodedError("HOST_OFFLINE", "当前无法连接本地 CodexHost 客户端通道，请改用自定义 API 提供方。");
      }
      const matched = chState.models.find((m) => m.id === chosen.modelId);
      return {
        kind: "codexhost",
        providerName: "CodexHost",
        modelId: chosen.modelId,
        modelLabel: matched?.label || chosen.displayLabel || chosen.modelId,
      };
    }

    const provider = await getProviderWithSecret(ctx.dataDir, chosen.providerId);
    if (!provider) {
      throw createCodedError("PROVIDER_NOT_FOUND", "当前任务指向的文本生成器已被删除，请重新选择模型。");
    }
    if (!provider.enabled) {
      throw createCodedError("PROVIDER_DISABLED", `文本生成器「${provider.name}」当前处于关闭状态。`);
    }
    return {
      kind: "custom",
      provider,
      providerName: provider.name,
      modelId: chosen.modelId,
      modelLabel: chosen.displayLabel || chosen.modelId,
    };
  }

  /**
   * 执行一次同步文本生成（供自动标题补全与一键标题生成调用）
   */
  async function runDirectGeneration({ task, input, settings, locale = "zh-CN", signal }) {
    const target = await resolveExecutionTarget(settings, task);
    const { systemPrompt, userPrompt } = buildGenerationPrompts({
      task,
      input,
      settings,
      locale,
    });
    const timeoutMs = (settings.timeoutSeconds || 45) * 1000;
    const text =
      target.kind === "codexhost"
        ? await bridge.runCodexHostGeneration({
            modelId: target.modelId,
            task,
            systemPrompt,
            userPrompt,
            safeCwd: ctx.dataDir,
            reasoningEffort: settings.reasoningEffort,
            timeoutMs,
            signal,
          })
        : await streamCustomProviderCompletion({
            provider: target.provider,
            modelId: target.modelId,
            systemPrompt,
            userPrompt,
            reasoningEffort: settings.reasoningEffort,
            temperature: settings.temperature,
            maxTokens: settings.maxTokens,
            timeoutMs,
            signal,
            fetchImpl,
          });
    return {
      text,
      modelLabel: target.modelLabel,
      providerName: target.providerName,
    };
  }

  /**
   * 后台巡检：遵循全局总开关与单会话覆盖策略
   * - 仅在启动后新出现的会话（或明显未命名/截断兜底的会话）上执行一次自定义 AI 标题补全
   * - 写回前自动快照 nativeTitle，支持用户在「更多」菜单中一键切回原生原标题
   */
  async function runAutoTitleSweep() {
    if (disposed || autoTitleRunning) return;
    autoTitleRunning = true;
    try {
      const settings = await readMergedSettings();
      const [activity, listed] = await Promise.all([
        ctx.activity?.read?.().catch(() => null),
        bridge.listSessionsAndWorkspaces(ctx).catch(() => ({ sessions: [] })),
      ]);
      const candidateMap = new Map();
      const now = Date.now();
      for (const item of Array.isArray(activity?.sessions) ? activity.sessions : []) {
        if (item?.threadId) candidateMap.set(item.threadId, item);
      }
      for (const item of Array.isArray(listed?.sessions) ? listed.sessions : []) {
        if (!item?.threadId || candidateMap.has(item.threadId)) continue;
        if (item.updatedAt && now - item.updatedAt <= 15 * 60_000) {
          candidateMap.set(item.threadId, item);
        }
      }

      // 首次巡检记录既有会话（避免误改历史会话）；仅对原本就未命名的会话保留补全机会
      if (!bootSeeded) {
        bootSeeded = true;
        for (const item of candidateMap.values()) {
          if (item?.threadId && !needsAutoTitle(item.title, item.preview)) {
            knownAtBootIds.add(item.threadId);
          }
        }
      }

      if (!settings.routing.title) return;
      const prefs = await readSessionTitlePrefs(ctx.dataDir).catch(() => ({}));
      const sessions = [...candidateMap.values()];
      for (const item of sessions) {
        if (disposed) break;
        const threadId = item?.threadId;
        if (!threadId || autoTitledIds.has(threadId)) continue;

        const pref = prefs[threadId];
        const policy = resolveSessionTitlePolicy(settings, pref);
        // 仅当该会话有效模式为 auto-first 且尚未通过自定义 AI 生成过时自动补全
        if (policy.effectiveMode !== "auto-first" || policy.generatedOnce) continue;

        const isNewSinceBoot = !knownAtBootIds.has(threadId);
        if (!isNewSinceBoot && !needsAutoTitle(item.title, item.preview)) {
          autoTitledIds.add(threadId);
          continue;
        }
        // 只对已完成首轮或已进入 idle/waiting 的会话补全，避免首条消息尚未落盘
        if (item.state === "running") continue;

        const context = await bridge.readSessionContext(threadId).catch(() => null);
        if (!context || !context.excerpt) continue;
        if (!isNewSinceBoot && !needsAutoTitle(context.title, item.preview || context.excerpt)) {
          autoTitledIds.add(threadId);
          continue;
        }

        autoTitledIds.add(threadId);
        const generated = await runDirectGeneration({
          task: "title",
          input: context.excerpt,
          settings,
        }).catch(() => null);

        const cleanTitle = sanitizeGeneratedTitle(generated?.text || "");
        if (!cleanTitle) continue;

        // 写回前再次核实用户未在生成途中手动改名
        const latest = await bridge.readSessionContext(threadId).catch(() => null);
        if (!latest || latest.title !== context.title) continue;

        const nativeSnapshot =
          !pref?.nativeTitle && context.title && context.title !== pref?.aiTitle
            ? context.title
            : "";

        await bridge.renameSession(threadId, cleanTitle).catch(() => undefined);
        await updateSessionTitlePref(ctx.dataDir, threadId, {
          generatedOnce: true,
          hidden: settings.hideAfterFirstTitle,
          ...(nativeSnapshot ? { nativeTitle: nativeSnapshot } : {}),
          aiTitle: cleanTitle,
        }).catch(() => undefined);
      }
      if (autoTitledIds.size > 500) {
        autoTitledIds.clear();
      }
    } finally {
      autoTitleRunning = false;
    }
  }

  autoTitleTimer = setInterval(() => {
    void runAutoTitleSweep();
  }, AUTO_TITLE_INTERVAL_MS);
  autoTitleTimer.unref?.();

  // ---------------- RPC 处理器注册 ----------------

  ctx.handle("ping", () =>
    cleanJson({
      ok: true,
      extensionId: ctx.extensionId,
      pid: process.pid,
      dataDir: ctx.dataDir,
    }),
  );

  ctx.handle("state.load", async (params) => {
    const forceRefresh = Boolean(params?.refreshCodexHost);
    const [settings, providers, codexHost, sessionPrefs] = await Promise.all([
      readMergedSettings(),
      listPublicProviders(ctx.dataDir),
      refreshCodexHostState(forceRefresh),
      readSessionTitlePrefs(ctx.dataDir).catch(() => ({})),
    ]);
    return cleanJson({
      settings,
      providers,
      codexHost: {
        ...codexHost,
        enabled: settings.codexHostEnabled,
      },
      sessionPrefs,
      activeSession: activeWebSession,
    });
  });

  ctx.handle("sessionPrefs.list", async () => {
    const [settings, sessions] = await Promise.all([
      readMergedSettings(),
      readSessionTitlePrefs(ctx.dataDir).catch(() => ({})),
    ]);
    return cleanJson({
      settings,
      sessions,
    });
  });

  ctx.handle("sessionPrefs.set", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    const result = await updateSessionTitlePref(ctx.dataDir, threadId, {
      ...(typeof params?.mode === "string" ? { mode: params.mode } : {}),
      ...(typeof params?.generatedOnce === "boolean" ? { generatedOnce: params.generatedOnce } : {}),
      ...(typeof params?.hidden === "boolean" ? { hidden: params.hidden } : {}),
      ...(typeof params?.nativeTitle === "string" ? { nativeTitle: params.nativeTitle } : {}),
      ...(typeof params?.aiTitle === "string" ? { aiTitle: params.aiTitle } : {}),
    });
    if (params?.mode === "ai" || params?.generatedOnce === false) {
      autoTitledIds.delete(threadId);
    }

    // 切换单会话 AI / 原生模式时，若存在已记录的对应标题快照则立即真实还原，让切换立竿见影
    let appliedTitle = "";
    let appliedSource = "";
    if (params?.applyTitle === true && threadId) {
      if (params?.mode === "native" && result.pref.nativeTitle) {
        const renamed = await bridge.renameSession(threadId, result.pref.nativeTitle).catch(() => null);
        if (renamed?.name) {
          appliedTitle = renamed.name;
          appliedSource = "native";
        }
      } else if (params?.mode === "ai" && result.pref.aiTitle) {
        const renamed = await bridge.renameSession(threadId, result.pref.aiTitle).catch(() => null);
        if (renamed?.name) {
          appliedTitle = renamed.name;
          appliedSource = "ai";
        }
      }
    }

    return cleanJson({
      threadId,
      pref: result.pref,
      sessions: result.sessions,
      ...(appliedTitle ? { appliedTitle, appliedSource } : {}),
    });
  });

  ctx.handle("session.generateTitleNow", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    const locale = typeof params?.locale === "string" ? params.locale : "zh-CN";
    const fallbackText = typeof params?.fallbackText === "string" ? params.fallbackText.trim() : "";
    if (!threadId) {
      throw createCodedError("INVALID_ARGUMENT", "缺少会话 ID。");
    }
    const [settings, allPrefs, context] = await Promise.all([
      readMergedSettings(),
      readSessionTitlePrefs(ctx.dataDir).catch(() => ({})),
      bridge.readSessionContext(threadId).catch(() => null),
    ]);
    const existingPref = allPrefs[threadId];
    const input = context?.excerpt || fallbackText || context?.title || "";
    if (!input) {
      throw createCodedError("INVALID_ARGUMENT", "当前会话暂无可用于生成标题的对话内容。");
    }
    const generated = await runDirectGeneration({
      task: "title",
      input,
      settings,
      locale,
    });
    const cleanTitle = sanitizeGeneratedTitle(generated?.text || "");
    if (!cleanTitle) {
      throw createCodedError("GENERATION_EMPTY", "模型未返回有效会话标题。");
    }
    const nativeSnapshot =
      !existingPref?.nativeTitle && context?.title && context.title !== existingPref?.aiTitle
        ? context.title
        : "";
    await bridge.renameSession(threadId, cleanTitle);
    const updated = await updateSessionTitlePref(ctx.dataDir, threadId, {
      mode: "ai",
      generatedOnce: true,
      hidden: settings.hideAfterFirstTitle,
      ...(nativeSnapshot ? { nativeTitle: nativeSnapshot } : {}),
      aiTitle: cleanTitle,
    });
    return cleanJson({
      threadId,
      title: cleanTitle,
      source: "ai",
      modelLabel: generated?.modelLabel || "",
      pref: updated.pref,
      sessions: updated.sessions,
    });
  });

  ctx.handle("session.generateNativeTitleNow", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    const fallbackText = typeof params?.fallbackText === "string" ? params.fallbackText.trim() : "";
    if (!threadId) {
      throw createCodedError("INVALID_ARGUMENT", "缺少会话 ID。");
    }
    const context = await bridge.readSessionContext(threadId).catch(() => null);
    const prompt = context?.firstUserMessage || fallbackText || context?.excerpt || context?.title || "";
    if (!prompt) {
      throw createCodedError("INVALID_ARGUMENT", "当前会话暂无可用于原生生成标题的对话内容。");
    }
    const nativeRes =
      typeof bridge.generateNativeTitle === "function"
        ? await bridge.generateNativeTitle({ prompt, cwd: context?.cwd || "" })
        : {
            title: Array.from(prompt.replace(/\s+/gu, " ").trim()).slice(0, 60).join(""),
            source: "native-fallback",
          };
    const cleanTitle = sanitizeGeneratedTitle(nativeRes?.title || "") || String(nativeRes?.title || "").trim().slice(0, 80);
    if (!cleanTitle) {
      throw createCodedError("GENERATION_EMPTY", "原生标题生成未返回有效标题。");
    }
    await bridge.renameSession(threadId, cleanTitle);
    const updated = await updateSessionTitlePref(ctx.dataDir, threadId, {
      mode: "native",
      hidden: true,
      nativeTitle: cleanTitle,
    });
    return cleanJson({
      threadId,
      title: cleanTitle,
      source: nativeRes?.source || "native",
      pref: updated.pref,
      sessions: updated.sessions,
    });
  });

  ctx.handle("settings.save", async (params) => {
    const existing = await readMergedSettings();
    const patch = params && typeof params === "object" && !Array.isArray(params) ? params : {};
    const merged = normalizeSettings({
      ...existing,
      ...patch,
      ...(patch.routing && typeof patch.routing === "object"
        ? {
            routing: {
              ...(existing?.routing && typeof existing.routing === "object" ? existing.routing : {}),
              ...patch.routing,
            },
          }
        : {}),
    });
    const saved = await writeMergedSettings(merged, existing);
    return cleanJson({ settings: saved });
  });

  ctx.handle("provider.save", async (params) => {
    const payload = params && typeof params === "object" ? params : {};
    const { provider, secretRecord } = await upsertProvider(ctx.dataDir, payload);

    if (payload.testConnection === false) {
      return cleanJson({ provider, tested: false, models: provider.models, error: "" });
    }

    try {
      const models = await fetchProviderModels(secretRecord, { timeoutMs: 8000, fetchImpl });
      const updated = await updateProviderProbe(ctx.dataDir, provider.id, {
        ok: true,
        models,
        error: "",
      });
      return cleanJson({ provider: updated, tested: true, ok: true, models, error: "" });
    } catch (error) {
      const msg = maskSecrets(error?.message || String(error), secretRecord.apiKey ? [secretRecord.apiKey] : []);
      // 如果用户填写了手动模型 ID，仍允许保存并在步骤 2 中选用
      const hasManual = secretRecord.manualModels.length > 0;
      const updated = await updateProviderProbe(ctx.dataDir, provider.id, {
        ok: hasManual,
        models: [],
        error: hasManual ? "" : msg,
      });
      return cleanJson({
        provider: updated,
        tested: true,
        ok: hasManual,
        models: hasManual ? secretRecord.manualModels : [],
        warning: hasManual ? msg : "",
        error: hasManual ? "" : msg,
      });
    }
  });

  ctx.handle("provider.test", async (params) => {
    const providerId = typeof params?.id === "string" ? params.id.trim() : "";
    const record = await getProviderWithSecret(ctx.dataDir, providerId);
    if (!record) {
      throw createCodedError("NOT_FOUND", "未找到指定文本生成器。");
    }
    try {
      const models = await fetchProviderModels(record, { timeoutMs: 8000, fetchImpl });
      const updated = await updateProviderProbe(ctx.dataDir, providerId, {
        ok: true,
        models,
        error: "",
      });
      return cleanJson({ ok: true, provider: updated, models, error: "" });
    } catch (error) {
      const msg = maskSecrets(error?.message || String(error), record.apiKey ? [record.apiKey] : []);
      const updated = await updateProviderProbe(ctx.dataDir, providerId, {
        ok: false,
        models: [],
        error: msg,
      });
      return cleanJson({ ok: false, provider: updated, models: [], error: msg });
    }
  });

  ctx.handle("provider.toggle", async (params) => {
    const providerId = typeof params?.id === "string" ? params.id.trim() : "";
    const enabled = Boolean(params?.enabled);
    if (providerId === CODEXHOST_PROVIDER_ID) {
      const existing = await readMergedSettings();
      await writeMergedSettings({ ...existing, codexHostEnabled: enabled }, existing);
      return cleanJson({ id: CODEXHOST_PROVIDER_ID, enabled });
    }
    const provider = await toggleProviderEnabled(ctx.dataDir, providerId, enabled);
    return cleanJson({ provider });
  });

  ctx.handle("provider.delete", async (params) => {
    const providerId = typeof params?.id === "string" ? params.id.trim() : "";
    const deleted = await deleteProvider(ctx.dataDir, providerId);
    if (deleted) {
      // 保留设置中其他槽位，清理引用已删除提供方的路由指向
      const existing = await readMergedSettings();
      const routing = { ...existing.routing };
      let changed = false;
      for (const slot of ["title", "vcs", "voice"]) {
        if (routing[slot]?.providerId === providerId) {
          routing[slot] = null;
          changed = true;
        }
      }
      if (changed) {
        await writeMergedSettings({ ...existing, routing }, existing);
      }
    }
    return cleanJson({ deleted });
  });

  ctx.handle("codexhost.refresh", async () => {
    const codexHost = await refreshCodexHostState(true);
    const settings = await readMergedSettings();
    return cleanJson({
      codexHost: {
        ...codexHost,
        enabled: settings.codexHostEnabled,
      },
    });
  });

  ctx.handle("context.reportSession", async (params) => {
    if (!params || typeof params !== "object") {
      activeWebSession = null;
    } else {
      activeWebSession = {
        id: typeof params.id === "string" ? params.id : "",
        title: typeof params.title === "string" ? params.title : "",
        cwd: typeof params.cwd === "string" ? params.cwd : "",
        updatedAt: Date.now(),
      };
    }
    return cleanJson({ ok: true });
  });

  ctx.handle("sessions.list", async () => {
    const result = await bridge.listSessionsAndWorkspaces(ctx);
    return cleanJson({
      ...result,
      activeSession: activeWebSession,
    });
  });

  ctx.handle("session.context", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    const context = await bridge.readSessionContext(threadId);
    return cleanJson(context);
  });

  ctx.handle("session.rename", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    const title = sanitizeGeneratedTitle(params?.title);
    const [allPrefs, context] = await Promise.all([
      readSessionTitlePrefs(ctx.dataDir).catch(() => ({})),
      bridge.readSessionContext(threadId).catch(() => null),
    ]);
    const existingPref = allPrefs[threadId];
    const nativeSnapshot =
      !existingPref?.nativeTitle && context?.title && context.title !== existingPref?.aiTitle
        ? context.title
        : "";
    const renamed = await bridge.renameSession(threadId, title);
    if (params?.markGenerated !== false) {
      const settings = await readMergedSettings();
      await updateSessionTitlePref(ctx.dataDir, threadId, {
        generatedOnce: true,
        hidden: settings.hideAfterFirstTitle,
        ...(nativeSnapshot ? { nativeTitle: nativeSnapshot } : {}),
        aiTitle: title,
      }).catch(() => undefined);
    }
    return cleanJson(renamed);
  });

  ctx.handle("git.inspect", async (params) => {
    const repoPath = typeof params?.repoPath === "string" ? params.repoPath.trim() : "";
    const scope =
      params?.scope === "staged" || params?.scope === "unstaged" ? params.scope : "auto";
    const baseBranch = typeof params?.baseBranch === "string" ? params.baseBranch.trim() : "";
    const summary = await inspectGitRepository(repoPath, { scope, baseBranch });
    return cleanJson(summary);
  });

  ctx.handle("generate.start", async (params) => {
    pruneJobs();
    const payload = params && typeof params === "object" ? params : {};
    const task = GENERATION_TASKS.includes(payload.task) ? payload.task : "custom";
    const locale = typeof payload.locale === "string" ? payload.locale : "zh-CN";
    const settings = await readMergedSettings();
    const target = await resolveExecutionTarget(settings, task, payload.targetOverride || null);

    let input = typeof payload.input === "string" ? payload.input : "";
    let gitSummary = null;

    if (task === "title" && !input.trim() && typeof payload.threadId === "string" && payload.threadId.trim()) {
      const context = await bridge.readSessionContext(payload.threadId.trim());
      input = context.excerpt || context.title || "";
    }

    if ((task === "commit" || task === "pr" || task === "branch") && typeof payload.repoPath === "string" && payload.repoPath.trim()) {
      gitSummary = await inspectGitRepository(payload.repoPath.trim(), {
        scope: payload.gitScope || "auto",
        baseBranch: payload.baseBranch || "",
      }).catch(() => null);
    }

    const { systemPrompt, userPrompt } = buildGenerationPrompts({
      task,
      input,
      extraContext: typeof payload.extraContext === "string" ? payload.extraContext : "",
      gitSummary,
      settings: {
        ...settings,
        ...(typeof payload.commitStyle === "string" ? { commitStyle: payload.commitStyle } : {}),
        ...(typeof payload.titleInstructionsOverride === "string"
          ? { titleInstructions: payload.titleInstructionsOverride }
          : {}),
      },
      locale,
    });

    const jobId = randomUUID();
    const controller = new AbortController();
    const startedAt = Date.now();
    const job = {
      id: jobId,
      task,
      status: "streaming",
      text: "",
      error: "",
      modelLabel: target.modelLabel,
      providerName: target.providerName,
      startedAt,
      updatedAt: startedAt,
      controller,
    };
    jobs.set(jobId, job);

    const timeoutMs = (settings.timeoutSeconds || 45) * 1000;
    const secrets = target.kind === "custom" && target.provider.apiKey ? [target.provider.apiKey] : [];

    void (async () => {
      try {
        const onDelta = (chunk) => {
          if (!chunk || job.status !== "streaming") return;
          job.text += chunk;
          job.updatedAt = Date.now();
        };

        let finalText = "";
        if (target.kind === "codexhost") {
          finalText = await bridge.runCodexHostGeneration({
            modelId: target.modelId,
            task,
            systemPrompt,
            userPrompt,
            safeCwd: ctx.dataDir,
            reasoningEffort: settings.reasoningEffort,
            timeoutMs,
            signal: controller.signal,
            onDelta,
          });
        } else {
          finalText = await streamCustomProviderCompletion({
            provider: target.provider,
            modelId: target.modelId,
            systemPrompt,
            userPrompt,
            reasoningEffort: settings.reasoningEffort,
            temperature: settings.temperature,
            maxTokens: settings.maxTokens,
            timeoutMs,
            signal: controller.signal,
            onDelta,
            fetchImpl,
          });
        }

        if (job.status !== "streaming") return;
        const resolvedText = job.text || finalText || "";
        job.text = task === "title" ? sanitizeGeneratedTitle(resolvedText) || resolvedText.trim() : resolvedText;
        job.status = "done";
        job.updatedAt = Date.now();
      } catch (error) {
        if (controller.signal.aborted || job.status === "cancelled") {
          job.status = "cancelled";
          job.updatedAt = Date.now();
          return;
        }
        job.status = "error";
        job.error = maskSecrets(error?.message || String(error), secrets).slice(0, 400);
        job.updatedAt = Date.now();
      }
    })();

    return cleanJson({
      jobId,
      modelLabel: job.modelLabel,
      providerName: job.providerName,
    });
  });

  ctx.handle("generate.poll", (params) => {
    const jobId = typeof params?.jobId === "string" ? params.jobId.trim() : "";
    const cursor =
      typeof params?.cursor === "number" && Number.isFinite(params.cursor) && params.cursor >= 0
        ? Math.trunc(params.cursor)
        : 0;
    const job = jobs.get(jobId);
    if (!job) {
      throw createCodedError("NOT_FOUND", "生成任务不存在或已过期。");
    }
    const delta = job.text.slice(cursor);
    return cleanJson({
      jobId: job.id,
      status: job.status,
      delta,
      nextCursor: job.text.length,
      error: job.error || "",
      modelLabel: job.modelLabel,
      providerName: job.providerName,
      elapsedMs: Math.max(0, job.updatedAt - job.startedAt),
    });
  });

  ctx.handle("generate.cancel", (params) => {
    const jobId = typeof params?.jobId === "string" ? params.jobId.trim() : "";
    const job = jobs.get(jobId);
    if (!job) return cleanJson({ cancelled: false });
    if (job.status === "streaming") {
      job.status = "cancelled";
      job.updatedAt = Date.now();
      job.controller.abort();
    }
    return cleanJson({ cancelled: true });
  });

  return () => {
    disposed = true;
    if (autoTitleTimer) {
      clearInterval(autoTitleTimer);
      autoTitleTimer = null;
    }
    for (const job of jobs.values()) {
      try {
        job.controller.abort();
      } catch {
        // 忽略中止异常
      }
    }
    jobs.clear();
  };
}
