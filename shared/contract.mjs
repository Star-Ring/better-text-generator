/**
 * 更好的文本生成（better-text-generator）共享契约与数据规范化模块
 * 同时被 backend、page、widget 与 web 入口安全导入（纯 ESM，无 Node 专属依赖）
 */

export const EXTENSION_ID = "better-text-generator";
export const CODEXHOST_PROVIDER_ID = "codexhost";
export const CODEXHOST_AUTO_TITLE_MODEL_ID = "auto-title";

export const PROVIDER_PROTOCOLS = Object.freeze(["openai-chat", "anthropic"]);
export const REASONING_EFFORTS = Object.freeze(["off", "minimal", "low", "medium", "high", "max"]);
export const STREAM_MODES = Object.freeze(["paragraph", "token", "complete"]);
export const COMMIT_STYLES = Object.freeze(["conventional", "zh-concise", "en-concise"]);
export const TITLE_GENERATION_MODES = Object.freeze(["auto-first", "manual", "native"]);
export const SESSION_TITLE_OVERRIDES = Object.freeze(["inherit", "ai", "native"]);
export const TASK_SLOTS = Object.freeze(["title", "vcs", "voice"]);
export const GENERATION_TASKS = Object.freeze([
  "title",
  "commit",
  "pr",
  "branch",
  "voice",
  "custom",
]);

export const MAX_TITLE_INSTRUCTIONS_LEN = 4000;
export const MAX_PROMPT_INPUT_LEN = 32000;
export const DEFAULT_TIMEOUT_SECONDS = 45;

export const DEFAULT_SETTINGS = Object.freeze({
  codexHostEnabled: true,
  routing: Object.freeze({
    title: null,
    vcs: null,
    voice: null,
  }),
  reasoningEffort: "off",
  titleInstructions: "",
  streamMode: "paragraph",
  /** 全局标题生成模式总开关：auto-first（新会话自动生成 + 支持手动生成，默认）| manual（仅手动 AI 按键）| native（使用原生） */
  titleGenerationMode: "auto-first",
  /** 兼容旧版字段，与 titleGenerationMode === "auto-first" 保持联动 */
  autoTitleEnabled: true,
  /** 是否在会话行前、输入框工具栏及 Git 提交框显示快捷功能按键（可一键隐藏） */
  showInlineControls: true,
  /** 某会话首次 AI 生成标题完成后，自动隐藏该会话行前按键（仍可在「更多」菜单中重新生成） */
  hideAfterFirstTitle: true,
  /** 是否在聊天输入框工具栏停靠极简 ✦ 快捷按键（对齐提示词增强风格） */
  showComposerButton: true,
  temperature: 0.3,
  maxTokens: 1024,
  timeoutSeconds: DEFAULT_TIMEOUT_SECONDS,
  commitStyle: "conventional",
  /** 是否显示可拖动、默认贴边半隐藏的悬浮挂件 */
  showWidget: true,
  /** 悬浮挂件空闲时是否默认贴边半隐藏（类似番茄钟耳标） */
  widgetAutoTuck: true,
  /** 是否启用实验性「生成工作台（Beta）」标签页（默认关闭，需在设置中手动开启） */
  workbenchEnabled: false,
  shortcutEnabled: true,
});

/**
 * 规范化单个任务槽位的模型指向（提供方 ID + 模型 ID）
 */
export function normalizeModelTarget(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const providerId = typeof raw.providerId === "string" ? raw.providerId.trim() : "";
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : "";
  if (!providerId || !modelId) return null;
  const displayLabel =
    typeof raw.displayLabel === "string" && raw.displayLabel.trim()
      ? raw.displayLabel.trim().slice(0, 128)
      : "";
  return {
    providerId: providerId.slice(0, 128),
    modelId: modelId.slice(0, 256),
    ...(displayLabel ? { displayLabel } : {}),
  };
}

/**
 * 规范化跨端持久化设置（剔除非法字段，保证默认值完整）
 */
export function normalizeSettings(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const rawRouting =
    src.routing && typeof src.routing === "object" && !Array.isArray(src.routing)
      ? src.routing
      : {};

  const reasoningEffort = REASONING_EFFORTS.includes(src.reasoningEffort)
    ? src.reasoningEffort
    : DEFAULT_SETTINGS.reasoningEffort;

  const streamMode = STREAM_MODES.includes(src.streamMode)
    ? src.streamMode
    : DEFAULT_SETTINGS.streamMode;

  const commitStyle = COMMIT_STYLES.includes(src.commitStyle)
    ? src.commitStyle
    : DEFAULT_SETTINGS.commitStyle;

  let titleGenerationMode = TITLE_GENERATION_MODES.includes(src.titleGenerationMode)
    ? src.titleGenerationMode
    : src.autoTitleEnabled === true
      ? "auto-first"
      : DEFAULT_SETTINGS.titleGenerationMode;

  // 若旧版 settingsSchema 开关显式写入了 autoTitleEnabled，则与 titleGenerationMode 保持同步
  if (typeof src.autoTitleEnabled === "boolean" && !TITLE_GENERATION_MODES.includes(src.titleGenerationMode)) {
    titleGenerationMode = src.autoTitleEnabled ? "auto-first" : "manual";
  }

  const rawTemp = Number(src.temperature);
  const temperature = Number.isFinite(rawTemp)
    ? Math.round(Math.max(0, Math.min(1.5, rawTemp)) * 100) / 100
    : DEFAULT_SETTINGS.temperature;

  const rawMaxTokens = Number(src.maxTokens);
  const maxTokens = Number.isFinite(rawMaxTokens)
    ? Math.max(64, Math.min(8192, Math.round(rawMaxTokens)))
    : DEFAULT_SETTINGS.maxTokens;

  const rawTimeout = Number(src.timeoutSeconds);
  const timeoutSeconds = Number.isFinite(rawTimeout)
    ? Math.max(10, Math.min(180, Math.round(rawTimeout)))
    : DEFAULT_SETTINGS.timeoutSeconds;

  const titleInstructions =
    typeof src.titleInstructions === "string"
      ? src.titleInstructions.slice(0, MAX_TITLE_INSTRUCTIONS_LEN)
      : DEFAULT_SETTINGS.titleInstructions;

  return {
    codexHostEnabled:
      typeof src.codexHostEnabled === "boolean"
        ? src.codexHostEnabled
        : DEFAULT_SETTINGS.codexHostEnabled,
    routing: {
      title: normalizeModelTarget(rawRouting.title),
      vcs: normalizeModelTarget(rawRouting.vcs),
      voice: normalizeModelTarget(rawRouting.voice),
    },
    reasoningEffort,
    titleInstructions,
    streamMode,
    titleGenerationMode,
    autoTitleEnabled: titleGenerationMode === "auto-first",
    showInlineControls:
      typeof src.showInlineControls === "boolean"
        ? src.showInlineControls
        : DEFAULT_SETTINGS.showInlineControls,
    hideAfterFirstTitle:
      typeof src.hideAfterFirstTitle === "boolean"
        ? src.hideAfterFirstTitle
        : DEFAULT_SETTINGS.hideAfterFirstTitle,
    showComposerButton:
      typeof src.showComposerButton === "boolean"
        ? src.showComposerButton
        : DEFAULT_SETTINGS.showComposerButton,
    temperature,
    maxTokens,
    timeoutSeconds,
    commitStyle,
    showWidget:
      typeof src.showWidget === "boolean" ? src.showWidget : DEFAULT_SETTINGS.showWidget,
    widgetAutoTuck:
      typeof src.widgetAutoTuck === "boolean"
        ? src.widgetAutoTuck
        : DEFAULT_SETTINGS.widgetAutoTuck,
    workbenchEnabled:
      typeof src.workbenchEnabled === "boolean"
        ? src.workbenchEnabled
        : DEFAULT_SETTINGS.workbenchEnabled,
    shortcutEnabled:
      typeof src.shortcutEnabled === "boolean"
        ? src.shortcutEnabled
        : DEFAULT_SETTINGS.shortcutEnabled,
  };
}

/**
 * 规范化单个会话的标题控制偏好（含 AI 标题与原生原标题快照，便于一键互切）
 */
export function normalizeSessionPref(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const mode = SESSION_TITLE_OVERRIDES.includes(src.mode) ? src.mode : "inherit";
  return {
    mode,
    generatedOnce: Boolean(src.generatedOnce),
    hidden: Boolean(src.hidden),
    nativeTitle: typeof src.nativeTitle === "string" ? src.nativeTitle.trim().slice(0, 120) : "",
    aiTitle: typeof src.aiTitle === "string" ? src.aiTitle.trim().slice(0, 120) : "",
    updatedAt:
      typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt)
        ? src.updatedAt
        : 0,
  };
}

/**
 * 结合全局设置与单会话覆盖记录，计算该会话生效的标题策略与行前按键可见性
 */
export function resolveSessionTitlePolicy(settings, pref) {
  const s = normalizeSettings(settings);
  const p = normalizeSessionPref(pref);

  let effectiveMode = s.titleGenerationMode;
  if (p.mode === "native") effectiveMode = "native";
  else if (p.mode === "ai") effectiveMode = s.titleGenerationMode === "auto-first" ? "auto-first" : "manual";

  const aiEnabled = effectiveMode !== "native";
  const hiddenByFirstGen = s.hideAfterFirstTitle && (p.generatedOnce || p.hidden);
  const showRowButton = Boolean(s.showInlineControls && aiEnabled && !hiddenByFirstGen);

  return {
    effectiveMode,
    aiEnabled,
    generatedOnce: p.generatedOnce,
    hidden: p.hidden,
    overrideMode: p.mode,
    showRowButton,
  };
}

/**
 * 判断两个模型指向是否等价
 */
export function sameModelTarget(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.providerId === b.providerId && a.modelId === b.modelId;
}

/**
 * 解析某个任务槽位最终生效的模型指向（语音整理为 null 时自动跟随文本生成模型）
 */
export function resolveEffectiveTarget(routing, slot) {
  if (!routing || typeof routing !== "object") return null;
  if (slot === "voice") {
    return routing.voice || routing.title || null;
  }
  if (slot === "vcs") {
    return routing.vcs || routing.title || null;
  }
  return routing.title || null;
}

/**
 * 将具体生成任务映射到 3 个配置槽位
 */
export function slotForTask(task) {
  if (task === "commit" || task === "pr" || task === "branch") return "vcs";
  if (task === "voice") return "voice";
  return "title";
}

/**
 * 提取用于卡片展示的紧凑端点副标题，例如 "localhost:11434/v1"
 */
export function formatEndpointSubtitle(baseUrl) {
  const raw = typeof baseUrl === "string" ? baseUrl.trim() : "";
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/u, "");
    return `${parsed.host}${pathname}`;
  } catch {
    return raw.replace(/^https?:\/\//iu, "").replace(/\/+$/u, "");
  }
}

/**
 * 为提供方生成简洁的 2 字徽标文字（如“本地模型” -> “本地”，"OpenAI" -> "OA"）
 */
export function providerMonogram(name, baseUrl = "") {
  const text = String(name || "").trim();
  if (text) {
    const chars = Array.from(text.replace(/\s+/gu, ""));
    if (/[\u4e00-\u9fff]/u.test(chars[0] || "")) {
      return chars.slice(0, 2).join("");
    }
    const words = text.split(/[\s._-]+/u).filter(Boolean);
    if (words.length >= 2) {
      return `${words[0][0]}${words[1][0]}`.toUpperCase();
    }
    return chars.slice(0, 2).join("").toUpperCase();
  }
  const host = formatEndpointSubtitle(baseUrl);
  return (host.slice(0, 2) || "AI").toUpperCase();
}

/**
 * 检查指定模型指向在当前已启用提供方与 CodexHost 模型中是否可用
 */
export function evaluateTargetAvailability(target, providers, codexHostState) {
  if (!target) {
    return { available: false, reason: "unset", providerName: "", label: "" };
  }
  if (target.providerId === CODEXHOST_PROVIDER_ID) {
    const models = Array.isArray(codexHostState?.models) ? codexHostState.models : [];
    const found = models.find((m) => m.id === target.modelId);
    const enabled = codexHostState?.enabled !== false;
    const connected = Boolean(codexHostState?.connected);
    return {
      available: Boolean(enabled && connected && found),
      reason: !enabled
        ? "disabled"
        : !connected
          ? "offline"
          : found
            ? "ok"
            : "missing",
      providerName: "CodexHost",
      label: found?.label || target.displayLabel || target.modelId,
      shortBadge: "CH",
    };
  }
  const provider = (providers || []).find((item) => item.id === target.providerId);
  if (!provider) {
    return {
      available: false,
      reason: "removed",
      providerName: "",
      label: target.displayLabel || target.modelId,
      shortBadge: "AI",
    };
  }
  const allModels = [
    ...(Array.isArray(provider.models) ? provider.models : []),
    ...(Array.isArray(provider.manualModels) ? provider.manualModels : []),
  ];
  const exists = allModels.length === 0 || allModels.includes(target.modelId);
  const available = Boolean(provider.enabled && provider.lastStatus !== "error" && exists);
  return {
    available,
    reason: !provider.enabled
      ? "disabled"
      : provider.lastStatus === "error"
        ? "error"
        : exists
          ? "ok"
          : "missing",
    providerName: provider.name || formatEndpointSubtitle(provider.baseUrl),
    label: target.displayLabel || target.modelId,
    shortBadge: providerMonogram(provider.name, provider.baseUrl),
  };
}

/**
 * 构造带错误码的统一 Error 对象
 */
export function createCodedError(code, message) {
  const error = new Error(String(message || code));
  error.code = String(code || "INTERNAL_ERROR");
  return error;
}
