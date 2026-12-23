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
  evaluateSlotStatuses,
  evaluateTargetAvailability,
  isTargetCompatibleWithSlot,
  normalizeSettings,
  resolveEffectiveTarget,
  slotForTask,
} from "../shared/contract.mjs";
import { AutoTitleWatcher } from "./auto-title.mjs";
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
 * 判断错误是否属于上游 API 认证失败（401 / 403），便于及时刷新提供方状态并提示补充密钥
 */
function isProviderAuthError(error) {
  const msg = String(error?.message || "");
  return /\bHTTP\s+(?:401|403)\b/iu.test(msg);
}

export async function activate(ctx, options = {}) {
  const codexHostDataDir = options.codexHostDataDir ?? path.resolve(ctx.dataDir, "..", "..");
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const bridge = options.bridge ?? createCodexHostBridge(codexHostDataDir, fetchImpl);

  const jobs = new Map();
  let disposed = false;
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

    const compat = isTargetCompatibleWithSlot(chosen, slot);
    if (!compat.compatible) {
      throw createCodedError("INCOMPATIBLE_SLOT", compat.reason);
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
   * 计算当前“会话标题”槽位的可用性状态（用于前端决定是否展示行前 ✦ 以及巡检守卫）
   */
  async function computeTitleTargetStatus(settings, preloadedProviders = null, preloadedCodexHost = null) {
    const target = resolveEffectiveTarget(settings?.routing, "title");
    if (!target) {
      return { available: false, reason: "unset" };
    }
    const providers = preloadedProviders ?? (await listPublicProviders(ctx.dataDir).catch(() => []));
    const codexHost =
      target.providerId === CODEXHOST_PROVIDER_ID
        ? (preloadedCodexHost ?? (await refreshCodexHostState(false)))
        : (preloadedCodexHost ?? cachedCodexHost);
    return evaluateTargetAvailability(
      target,
      providers,
      {
        ...codexHost,
        enabled: settings.codexHostEnabled,
      },
      "title",
    );
  }

  /**
   * 统一注册后端 RPC 处理器：将业务异常脱敏为内联结构化错误返回，
   * 避免宿主 host-extension-requests 将后端错误统一替换为 "Extension backend could not complete the call"
   */
  function registerHandler(method, handler) {
    ctx.handle(method, async (params) => {
      try {
        return await handler(params);
      } catch (error) {
        const code = typeof error?.code === "string" && error.code ? error.code : "BACKEND_ERROR";
        const rawMessage = error instanceof Error ? error.message : String(error || "Unknown error");
        return cleanJson({
          __btgError: true,
          code,
          message: maskSecrets(rawMessage).slice(0, 320),
        });
      }
    });
  }

  /**
   * 当自定义提供方返回 401/403 时，将其状态同步标记为连接异常并返回可直接操作的错误提示
   */
  async function handleCustomProviderAuthError(target, error) {
    const secrets = target.provider?.apiKey ? [target.provider.apiKey] : [];
    const baseMsg = maskSecrets(error?.message || String(error), secrets);
    const friendlyMsg = target.provider?.apiKey
      ? `API 认证失败（${baseMsg}），请前往「更好的文本生成器」检查「${target.providerName}」的 API 密钥。`
      : `API 认证失败（${baseMsg}）：「${target.providerName}」尚未保存 API 密钥，请前往「更好的文本生成器」补充密钥后重试。`;
    await updateProviderProbe(ctx.dataDir, target.provider.id, {
      ok: false,
      models: [],
      error: friendlyMsg,
    }).catch(() => undefined);
    return createCodedError("AUTH_ERROR", friendlyMsg);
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
    let text;
    try {
      text =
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
    } catch (error) {
      if (target.kind === "custom" && isProviderAuthError(error)) {
        throw await handleCustomProviderAuthError(target, error);
      }
      throw error;
    }
    return {
      text,
      modelLabel: target.modelLabel,
      providerName: target.providerName,
    };
  }

  let autoTitleWatcher = null;

  async function renameSessionTracked(threadId, name) {
    autoTitleWatcher?.recordPluginRename(threadId, name);
    return bridge.renameSession(threadId, name);
  }

  autoTitleWatcher = new AutoTitleWatcher({
    dataDir: ctx.dataDir,
    bridge,
    readSettings: readMergedSettings,
    computeTitleTargetStatus,
    runDirectGeneration,
    renameSession: renameSessionTracked,
    debounceMs: options.autoTitleDebounceMs,
  });
  autoTitleWatcher.start();

  // ---------------- RPC 处理器注册 ----------------

  registerHandler("ping", () =>
    cleanJson({
      ok: true,
      extensionId: ctx.extensionId,
      pid: process.pid,
      dataDir: ctx.dataDir,
    }),
  );

  registerHandler("state.load", async (params) => {
    const forceRefresh = Boolean(params?.refreshCodexHost);
    const [settings, providers, codexHost, sessionPrefs] = await Promise.all([
      readMergedSettings(),
      listPublicProviders(ctx.dataDir),
      refreshCodexHostState(forceRefresh),
      readSessionTitlePrefs(ctx.dataDir).catch(() => ({})),
    ]);
    const slots = evaluateSlotStatuses(settings, providers, codexHost);
    const titleStatus = slots.title;
    return cleanJson({
      settings,
      providers,
      codexHost: {
        ...codexHost,
        enabled: settings.codexHostEnabled,
      },
      slots,
      sessionPrefs,
      titleTargetAvailable: titleStatus.available,
      titleTargetReason: titleStatus.reason,
      activeSession: activeWebSession,
    });
  });

  registerHandler("sessionPrefs.list", async () => {
    const [settings, sessions, providers] = await Promise.all([
      readMergedSettings(),
      readSessionTitlePrefs(ctx.dataDir).catch(() => ({})),
      listPublicProviders(ctx.dataDir).catch(() => []),
    ]);
    const titleStatus = await computeTitleTargetStatus(settings, providers);
    return cleanJson({
      settings,
      sessions,
      titleTargetAvailable: titleStatus.available,
      titleTargetReason: titleStatus.reason,
    });
  });

  registerHandler("sessionPrefs.markManual", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    const title = typeof params?.title === "string" ? params.title.trim().slice(0, 120) : "";
    if (!threadId || !title) {
      throw createCodedError("INVALID_ARGUMENT", "缺少会话 ID 或人工标题。");
    }
    autoTitleWatcher.markManual(threadId);
    const updated = await updateSessionTitlePref(ctx.dataDir, threadId, {
      manualTitle: title,
      hidden: true,
    });
    return cleanJson({
      threadId,
      pref: updated.pref,
      sessions: updated.sessions,
    });
  });

  registerHandler("sessionPrefs.set", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    let result = await updateSessionTitlePref(ctx.dataDir, threadId, {
      ...(typeof params?.mode === "string" ? { mode: params.mode } : {}),
      ...(typeof params?.generatedOnce === "boolean" ? { generatedOnce: params.generatedOnce } : {}),
      ...(typeof params?.hidden === "boolean" ? { hidden: params.hidden } : {}),
      ...(typeof params?.nativeTitle === "string" ? { nativeTitle: params.nativeTitle } : {}),
      ...(typeof params?.aiTitle === "string" ? { aiTitle: params.aiTitle } : {}),
      ...(typeof params?.manualTitle === "string" ? { manualTitle: params.manualTitle } : {}),
    });
    if (params?.mode === "ai" || params?.generatedOnce === false) {
      autoTitleWatcher.resetThread(threadId);
    }

    // 切换单会话 AI / 原生模式时，若存在已记录的对应标题快照则立即真实还原，让切换立竿见影
    let appliedTitle = "";
    let appliedSource = "";
    if (params?.applyTitle === true && threadId) {
      if (params?.mode === "native" && result.pref.nativeTitle) {
        const renamed = await renameSessionTracked(threadId, result.pref.nativeTitle).catch(() => null);
        if (renamed?.name) {
          appliedTitle = renamed.name;
          appliedSource = "native";
          result = await updateSessionTitlePref(ctx.dataDir, threadId, { manualTitle: "" });
        }
      } else if (params?.mode === "ai" && result.pref.aiTitle) {
        const renamed = await renameSessionTracked(threadId, result.pref.aiTitle).catch(() => null);
        if (renamed?.name) {
          appliedTitle = renamed.name;
          appliedSource = "ai";
          result = await updateSessionTitlePref(ctx.dataDir, threadId, { manualTitle: "" });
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

  registerHandler("session.generateTitleNow", async (params) => {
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
    await renameSessionTracked(threadId, cleanTitle);
    const updated = await updateSessionTitlePref(ctx.dataDir, threadId, {
      mode: "ai",
      generatedOnce: true,
      hidden: settings.hideAfterFirstTitle,
      ...(nativeSnapshot ? { nativeTitle: nativeSnapshot } : {}),
      aiTitle: cleanTitle,
      manualTitle: "",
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

  registerHandler("session.generateNativeTitleNow", async (params) => {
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
    await renameSessionTracked(threadId, cleanTitle);
    const updated = await updateSessionTitlePref(ctx.dataDir, threadId, {
      mode: "native",
      hidden: true,
      nativeTitle: cleanTitle,
      manualTitle: "",
    });
    return cleanJson({
      threadId,
      title: cleanTitle,
      source: nativeRes?.source || "native",
      pref: updated.pref,
      sessions: updated.sessions,
    });
  });

  registerHandler("settings.save", async (params) => {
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

  registerHandler("provider.save", async (params) => {
    const payload = params && typeof params === "object" ? params : {};
    const { provider, secretRecord, apiKeyClearedDueToOriginChange } = await upsertProvider(
      ctx.dataDir,
      payload,
    );

    if (payload.testConnection === false) {
      return cleanJson({
        provider,
        tested: false,
        models: provider.models,
        error: "",
        apiKeyClearedDueToOriginChange,
      });
    }

    try {
      const models = await fetchProviderModels(secretRecord, { timeoutMs: 8000, fetchImpl });
      const updated = await updateProviderProbe(ctx.dataDir, provider.id, {
        ok: true,
        models,
        error: "",
      });
      return cleanJson({
        provider: updated,
        tested: true,
        ok: true,
        models,
        error: "",
        apiKeyClearedDueToOriginChange,
      });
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
        apiKeyClearedDueToOriginChange,
      });
    }
  });

  registerHandler("provider.test", async (params) => {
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

  registerHandler("provider.toggle", async (params) => {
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

  registerHandler("provider.delete", async (params) => {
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

  registerHandler("codexhost.refresh", async () => {
    const codexHost = await refreshCodexHostState(true);
    const settings = await readMergedSettings();
    return cleanJson({
      codexHost: {
        ...codexHost,
        enabled: settings.codexHostEnabled,
      },
    });
  });

  registerHandler("context.reportSession", async (params) => {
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

  registerHandler("sessions.list", async () => {
    const result = await bridge.listSessionsAndWorkspaces(ctx);
    return cleanJson({
      ...result,
      activeSession: activeWebSession,
    });
  });

  registerHandler("session.context", async (params) => {
    const threadId = typeof params?.threadId === "string" ? params.threadId.trim() : "";
    const context = await bridge.readSessionContext(threadId);
    return cleanJson(context);
  });

  registerHandler("session.rename", async (params) => {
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
    const renamed = await renameSessionTracked(threadId, title);
    if (params?.markGenerated !== false) {
      const settings = await readMergedSettings();
      await updateSessionTitlePref(ctx.dataDir, threadId, {
        generatedOnce: true,
        hidden: settings.hideAfterFirstTitle,
        ...(nativeSnapshot ? { nativeTitle: nativeSnapshot } : {}),
        aiTitle: title,
        manualTitle: "",
      }).catch(() => undefined);
    }
    return cleanJson(renamed);
  });

  registerHandler("git.inspect", async (params) => {
    const repoPath = typeof params?.repoPath === "string" ? params.repoPath.trim() : "";
    const scope =
      params?.scope === "staged" || params?.scope === "unstaged" ? params.scope : "auto";
    const baseBranch = typeof params?.baseBranch === "string" ? params.baseBranch.trim() : "";
    const summary = await inspectGitRepository(repoPath, { scope, baseBranch });
    return cleanJson(summary);
  });

  registerHandler("generate.start", async (params) => {
    pruneJobs();
    const payload = params && typeof params === "object" ? params : {};
    const task = GENERATION_TASKS.includes(payload.task) ? payload.task : "custom";
    const locale = typeof payload.locale === "string" ? payload.locale : "zh-CN";
    const settings = await readMergedSettings();
    const target = await resolveExecutionTarget(settings, task, payload.targetOverride || null);

    const rawInput = typeof payload.input === "string" ? payload.input : "";
    const threadId = typeof payload.threadId === "string" ? payload.threadId.trim() : "";
    const repoPath = typeof payload.repoPath === "string" ? payload.repoPath.trim() : "";
    const extraContext = typeof payload.extraContext === "string" ? payload.extraContext : "";
    const gitScope = payload.gitScope || "auto";
    const baseBranch = payload.baseBranch || "";
    const promptSettings = {
      ...settings,
      ...(typeof payload.commitStyle === "string" ? { commitStyle: payload.commitStyle } : {}),
      ...(typeof payload.titleInstructionsOverride === "string"
        ? { titleInstructions: payload.titleInstructionsOverride }
        : {}),
    };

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
        let input = rawInput;
        let gitSummary = null;

        if (task === "title" && !input.trim() && threadId) {
          const context = await bridge.readSessionContext(threadId);
          input = context.excerpt || context.title || "";
        }

        if ((task === "commit" || task === "pr" || task === "branch") && repoPath) {
          gitSummary = await inspectGitRepository(repoPath, {
            scope: gitScope,
            baseBranch,
            signal: controller.signal,
          }).catch((err) => {
            if (controller.signal.aborted || err?.code === "ABORTED") throw err;
            return null;
          });
        }

        if (controller.signal.aborted || job.status !== "streaming") return;

        const { systemPrompt, userPrompt } = buildGenerationPrompts({
          task,
          input,
          extraContext,
          gitSummary,
          settings: promptSettings,
          locale,
        });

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
        if (target.kind === "custom" && isProviderAuthError(error)) {
          const authErr = await handleCustomProviderAuthError(target, error);
          job.error = authErr.message.slice(0, 400);
        } else {
          job.error = maskSecrets(error?.message || String(error), secrets).slice(0, 400);
        }
        job.updatedAt = Date.now();
      }
    })();

    return cleanJson({
      jobId,
      modelLabel: job.modelLabel,
      providerName: job.providerName,
    });
  });

  registerHandler("generate.poll", (params) => {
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

  registerHandler("generate.cancel", (params) => {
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
    autoTitleWatcher?.close();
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
