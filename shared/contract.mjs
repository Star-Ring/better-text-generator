/**
 * 更好的文本生成（better-text-generator）共享契约与数据规范化模块
 * 同时被 backend、page、widget 与 web 入口安全导入（纯 ESM，无 Node 专属依赖）
 */

export const EXTENSION_ID = "better-text-generator";
export const CODEXHOST_PROVIDER_ID = "codexhost";
export const CODEXHOST_AUTO_TITLE_MODEL_ID = "auto-title";

export const PROVIDER_PROTOCOLS = Object.freeze(["openai-chat", "anthropic", "gemini"]);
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
 * 规范化单个会话的标题控制偏好（含 AI 标题、原生原标题与人工锁定标题快照）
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
    manualTitle: typeof src.manualTitle === "string" ? src.manualTitle.trim().slice(0, 120) : "",
    updatedAt:
      typeof src.updatedAt === "number" && Number.isFinite(src.updatedAt)
        ? src.updatedAt
        : 0,
  };
}

/**
 * 解析 HTTP(S) URL 的规范化 Origin（协议、域名与生效端口），用于检测凭据复用安全边界
 */
export function parseNormalizedOrigin(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) return null;
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  return {
    protocol: parsed.protocol,
    hostname: parsed.hostname.toLowerCase(),
    port,
  };
}

/**
 * 判断两个基础 URL 的 Origin（协议、主机或端口）是否发生变化
 */
export function hasUrlOriginChanged(oldUrl, newUrl) {
  const prev = parseNormalizedOrigin(oldUrl);
  const next = parseNormalizedOrigin(newUrl);
  if (!prev || !next) return false;
  return (
    prev.protocol !== next.protocol ||
    prev.hostname !== next.hostname ||
    prev.port !== next.port
  );
}

const AUTO_REPLACEABLE_TITLE_SOURCES = new Set([
  "prompt-fallback",
  "native-auto",
  "auto-generated",
]);

/**
 * 判断标题来源是否属于可由自动标题安全替换的自动/兜底来源
 */
export function isAutoReplaceableTitleSource(source) {
  const clean = typeof source === "string" ? source.trim() : "";
  return Boolean(clean && AUTO_REPLACEABLE_TITLE_SOURCES.has(clean));
}

function firstPromptFallbackTitle(prompt) {
  const normalized = String(prompt ?? "").replace(/\s+/gu, " ").trim();
  if (!normalized) return "";
  const chars = Array.from(normalized);
  return chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : chars.join("");
}

/**
 * 判断某个会话标题是否仍属于“未命名、新建默认名或首句硬截断兜底标题”
 */
export function needsAutoTitle(title, preview = "") {
  const t = typeof title === "string" ? title.trim() : "";
  if (!t) return true;
  if (/^(?:untitled|new\s+chat|new\s+session|新建对话|新会话|未命名)/iu.test(t)) return true;
  // CodexHost 首句兜底标题常见特征：长度接近 60 且以省略号结尾，或直接等同于首句预览前缀
  if (t.length >= 48 && (t.endsWith("…") || t.endsWith("..."))) return true;
  const p = typeof preview === "string" ? preview.replace(/\s+/gu, " ").trim() : "";
  if (p && t.length >= 24 && p.startsWith(t.replace(/[….]$/u, ""))) return true;
  return false;
}

/**
 * 判断首轮会话当前标题是否仍为空、默认占位、首句兜底或自动生成的原生标题（可安全由 auto-first 替换）
 * 任何明确标记为手动或无法识别为默认/兜底的自定义标题均返回 false，防止误覆盖
 */
export function isTitleDefaultOrFallback(title, options = {}) {
  const source = typeof options?.titleSource === "string" ? options.titleSource.trim() : "";
  if (source === "user" || source === "manual") return false;
  if (isAutoReplaceableTitleSource(source)) return true;
  const cleanTitle = typeof title === "string" ? title.trim() : "";
  const candidates = [options?.firstUserMessage, options?.preview].filter(
    (item) => typeof item === "string" && item.trim().length > 0,
  );
  if (!cleanTitle) return true;
  if (candidates.some((item) => needsAutoTitle(cleanTitle, item))) return true;
  if (needsAutoTitle(cleanTitle)) return true;
  for (const item of candidates) {
    const normalized = item.replace(/\s+/gu, " ").trim();
    if (!normalized) continue;
    const fallback = firstPromptFallbackTitle(normalized);
    if (cleanTitle === normalized || (fallback && cleanTitle === fallback)) {
      return true;
    }
  }
  return false;
}

/**
 * 推导会话当前标题的真实来源，用于侧栏视觉区分（AI 生成 / 人工设置 / 原生或历史）与防误覆盖
 * - "manual": 确认由用户人工设置（锁定保护，隐藏行内一键覆盖按钮）
 * - "ai": 确认由更好的文本生成器 AI 生成且当前标题未偏离
 * - "native": 原生自动生成、首句兜底或显式切回原生标题
 * - "unknown": 历史未记录来源的旧会话
 */
export function resolveSessionTitleOrigin(pref, options = {}) {
  const p = normalizeSessionPref(pref);
  const source = typeof options?.titleSource === "string" ? options.titleSource.trim() : "";
  const title = typeof options?.currentTitle === "string" ? options.currentTitle.trim() : "";

  const matchesManual = Boolean(p.manualTitle && (!title || title === p.manualTitle));
  const matchesAi = Boolean(p.aiTitle && (!title || title === p.aiTitle));
  const matchesNative = Boolean(p.nativeTitle && (!title || title === p.nativeTitle));

  if (matchesManual) return "manual";

  if (source === "ai-generated") {
    if (p.aiTitle && title && title !== p.aiTitle) return "manual";
    return "ai";
  }

  // 兼容旧版本写回 AI 标题后保留下来的已有 AI 会话
  if (p.generatedOnce && matchesAi && p.mode !== "native") {
    return "ai";
  }

  if (source === "user" || source === "manual") {
    return "manual";
  }

  // 曾由 AI 命名，但当前标题已改写为既非 aiTitle 也非 nativeTitle，即视为用户手动改名
  if (p.generatedOnce && p.aiTitle && title && !matchesAi && !matchesNative) {
    return "manual";
  }

  if (
    source === "native-auto" ||
    source === "auto-generated" ||
    source === "prompt-fallback" ||
    (p.mode === "native" && (matchesNative || !p.aiTitle))
  ) {
    return "native";
  }

  if (p.generatedOnce && !p.aiTitle && p.mode !== "native") {
    return "ai";
  }

  return "unknown";
}

/**
 * 结合全局设置、单会话覆盖记录、当前标题来源与模型可用性，计算生效策略、行内按键与只读来源徽标
 * - 启用 hideAfterFirstTitle 时仅在确认已 AI 生成或显式隐藏后隐藏行内按钮，原生标题不再提前隐藏
 * - 人工锁定标题（titleOrigin === "manual"）始终隐藏行内一键覆盖按钮并展示琥珀色只读徽标
 */
export function resolveSessionTitlePolicy(settings, pref, options = {}) {
  const s = normalizeSettings(settings);
  const p = normalizeSessionPref(pref);
  const targetAvailable = options?.targetAvailable !== false;
  const titleOrigin = resolveSessionTitleOrigin(p, {
    titleSource: options?.titleSource,
    currentTitle: options?.currentTitle,
  });

  let effectiveMode = s.titleGenerationMode;
  if (p.mode === "native") effectiveMode = "native";
  else if (p.mode === "ai") effectiveMode = s.titleGenerationMode === "auto-first" ? "auto-first" : "manual";

  const aiEnabled = effectiveMode !== "native";
  const isManualProtected = titleOrigin === "manual";
  const hiddenByFirstGen =
    s.hideAfterFirstTitle && (titleOrigin === "ai" || p.generatedOnce || p.hidden);
  const showRowButton = Boolean(
    s.showInlineControls && aiEnabled && targetAvailable && !isManualProtected && !hiddenByFirstGen,
  );
  const rowBadge = !s.showInlineControls
    ? null
    : isManualProtected
      ? "manual"
      : titleOrigin === "ai" && !showRowButton
        ? "ai"
        : null;

  return {
    effectiveMode,
    aiEnabled,
    targetAvailable,
    titleOrigin,
    isManualProtected,
    rowBadge,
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
 * 校验模型指向与目标任务槽位的兼容性（内置轻量标题模型仅限 title 槽位）
 */
export function isTargetCompatibleWithSlot(target, slot) {
  if (!target) return { compatible: true, reason: "" };
  if (
    target.providerId === CODEXHOST_PROVIDER_ID &&
    target.modelId === CODEXHOST_AUTO_TITLE_MODEL_ID &&
    slot &&
    slot !== "title"
  ) {
    return {
      compatible: false,
      reason:
        "「CodexHost 内置轻量标题模型」仅支持会话标题槽位；提交信息、PR、分支名与语音整理请选择具体模型或自定义 API。",
    };
  }
  return { compatible: true, reason: "" };
}

/**
 * 检查指定模型指向在当前已启用提供方与 CodexHost 模型中是否可用（可选带入槽位做兼容性校验）
 */
export function evaluateTargetAvailability(target, providers, codexHostState, slot = "") {
  if (!target) {
    return { available: false, reason: "unset", incompatibleReason: "", providerName: "", label: "" };
  }
  const compat = isTargetCompatibleWithSlot(target, slot);
  if (target.providerId === CODEXHOST_PROVIDER_ID) {
    const models = Array.isArray(codexHostState?.models) ? codexHostState.models : [];
    const found = models.find((m) => m.id === target.modelId);
    const enabled = codexHostState?.enabled !== false;
    const connected = Boolean(codexHostState?.connected);
    const baseAvailable = Boolean(enabled && connected && found);
    return {
      available: Boolean(baseAvailable && compat.compatible),
      reason: !compat.compatible
        ? "incompatible"
        : !enabled
          ? "disabled"
          : !connected
            ? "offline"
            : found
              ? "ok"
              : "missing",
      incompatibleReason: compat.compatible ? "" : compat.reason,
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
      incompatibleReason: "",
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
  const available = Boolean(
    compat.compatible && provider.enabled && provider.lastStatus !== "error" && exists,
  );
  return {
    available,
    reason: !compat.compatible
      ? "incompatible"
      : !provider.enabled
        ? "disabled"
        : provider.lastStatus === "error"
          ? "error"
          : exists
            ? "ok"
            : "missing",
    incompatibleReason: compat.compatible ? "" : compat.reason,
    providerName: provider.name || formatEndpointSubtitle(provider.baseUrl),
    label: target.displayLabel || target.modelId,
    shortBadge: providerMonogram(provider.name, provider.baseUrl),
  };
}

/**
 * 汇总全部任务槽位（title / vcs / voice）的显式指向、继承指向与兼容性状态
 */
export function evaluateSlotStatuses(settings, providers, codexHostState) {
  const s = normalizeSettings(settings);
  const chState = {
    ...(codexHostState || {}),
    enabled: s.codexHostEnabled,
  };
  const out = {};
  for (const slot of TASK_SLOTS) {
    const explicitTarget = s.routing[slot] || null;
    const effectiveTarget = resolveEffectiveTarget(s.routing, slot);
    const status = evaluateTargetAvailability(effectiveTarget, providers, chState, slot);
    out[slot] = {
      slot,
      explicitTarget,
      effectiveTarget,
      ready: status.available,
      available: status.available,
      reason: status.reason,
      ...(status.incompatibleReason ? { incompatibleReason: status.incompatibleReason } : {}),
    };
  }
  return out;
}

/**
 * 构造带错误码的统一 Error 对象
 */
export function createCodedError(code, message) {
  const error = new Error(String(message || code));
  error.code = String(code || "INTERNAL_ERROR");
  return error;
}
