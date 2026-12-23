/**
 * 提供方配置与本机 API 密钥安全持久化模块
 * - providers.json：保存不含明文密钥的提供方配置与已拉取模型缓存
 * - provider-credentials.json：仅保存 providerId -> apiKey 映射，文件权限强制 0600，绝不回传前端
 */

import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CODEXHOST_PROVIDER_ID,
  PROVIDER_PROTOCOLS,
  createCodedError,
  formatEndpointSubtitle,
  hasUrlOriginChanged,
  normalizeSessionPref,
} from "../shared/contract.mjs";

const PROVIDERS_FILE = "providers.json";
const CREDENTIALS_FILE = "provider-credentials.json";
const EXTENDED_CONFIG_FILE = "generator-config.json";
const SESSION_PREFS_FILE = "session-title-prefs.json";
const MAX_PROVIDERS = 32;
const MAX_SESSION_PREFS = 500;

/**
 * 读取扩展自定义结构化配置（routing、codexHostEnabled、titleInstructions 等，
 * 与受 settingsSchema 严格白名单约束的 settings.json 分离存储）
 */
export async function readExtendedConfig(dataDir) {
  const raw = await readJsonSafe(path.join(dataDir, EXTENDED_CONFIG_FILE), null);
  return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
}

/**
 * 原子写入扩展自定义结构化配置
 */
export async function writeExtendedConfig(dataDir, values) {
  const payload = values && typeof values === "object" && !Array.isArray(values) ? values : {};
  await writePrivateJsonAtomic(path.join(dataDir, EXTENDED_CONFIG_FILE), payload);
  return payload;
}

/**
 * 生成安全掩码提示（例如 sk-•••1234）
 */
export function keyHint(secret) {
  const s = typeof secret === "string" ? secret.trim() : "";
  if (!s) return "";
  if (s.length <= 6) return "••••";
  if (s.length <= 10) return `•••${s.slice(-3)}`;
  const prefix = s.startsWith("sk-ant-")
    ? "sk-ant-"
    : s.startsWith("sk-")
      ? "sk-"
      : "";
  return `${prefix}•••${s.slice(-4)}`;
}

/**
 * 脱敏错误信息中的潜在凭据字符串
 */
export function maskSecrets(text, extraSecrets = []) {
  let out = String(text ?? "");
  for (const secret of extraSecrets) {
    if (typeof secret === "string" && secret.trim().length >= 6) {
      out = out.split(secret.trim()).join("***");
    }
  }
  out = out
    .replace(/\b(?:sk-ant-|sk-|chc_|ghp_|gho_|AIza)[A-Za-z0-9._-]{8,}\b/gu, "***")
    .replace(/(authorization\s*[:=]\s*bearer\s+)[^\s,;]+/giu, "$1***")
    .replace(/(x-api-key\s*[:=]\s*)[^\s,;]+/giu, "$1***")
    .replace(/(x-goog-api-key\s*[:=]\s*)[^\s,;]+/giu, "$1***");
  return out;
}

/**
 * 校验并规范化基础 URL（仅允许 http/https，禁止内嵌用户名密码）
 */
export function validateBaseUrl(rawUrl) {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    throw createCodedError("INVALID_ARGUMENT", "基础 URL 不能为空 / Base URL is required.");
  }
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw createCodedError("INVALID_ARGUMENT", "请输入有效的 HTTP(S) URL / Invalid HTTP(S) URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw createCodedError("INVALID_ARGUMENT", "仅支持 http:// 或 https:// 协议。");
  }
  if (parsed.username || parsed.password) {
    throw createCodedError("INVALID_ARGUMENT", "基础 URL 不得内嵌账号密码凭据。");
  }
  return parsed.toString().replace(/\/+$/u, "");
}

/**
 * 解析逗号/换行分隔的手动模型 ID 列表
 */
export function parseManualModels(input) {
  const list = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\n,;]+/u)
      : [];
  const cleaned = list
    .map((item) => String(item ?? "").trim())
    .filter((id) => id.length > 0 && id.length <= 256);
  return [...new Set(cleaned)].slice(0, 128);
}

const writeLocks = new Map();

/**
 * 按目录与分组串行化读改写，避免并发偏好更新或提供方保存互相覆盖
 */
function withStoreLock(lockKey, task) {
  const prev = writeLocks.get(lockKey) || Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const tail = next.finally(() => {
    if (writeLocks.get(lockKey) === tail) {
      writeLocks.delete(lockKey);
    }
  });
  writeLocks.set(lockKey, tail);
  return next;
}

async function readJsonSafe(filePath, fallback) {
  try {
    const raw = await readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writePrivateJsonAtomic(filePath, value) {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700).catch(() => undefined);
  const temp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await chmod(temp, 0o600).catch(() => undefined);
  await rename(temp, filePath);
  await chmod(filePath, 0o600).catch(() => undefined);
}

async function readRawProviders(dataDir) {
  const data = await readJsonSafe(path.join(dataDir, PROVIDERS_FILE), null);
  const items = Array.isArray(data?.providers) ? data.providers : [];
  return items
    .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id.trim())
    .map((item) => ({
      id: item.id.trim(),
      name: typeof item.name === "string" ? item.name.trim().slice(0, 80) : "",
      protocol: PROVIDER_PROTOCOLS.includes(item.protocol) ? item.protocol : "openai-chat",
      baseUrl: typeof item.baseUrl === "string" ? item.baseUrl.trim().replace(/\/+$/u, "") : "",
      enabled: item.enabled !== false,
      models: Array.isArray(item.models)
        ? [...new Set(item.models.map((m) => String(m || "").trim()).filter(Boolean))].slice(0, 512)
        : [],
      manualModels: parseManualModels(item.manualModels),
      lastTestedAt:
        typeof item.lastTestedAt === "number" && Number.isFinite(item.lastTestedAt)
          ? item.lastTestedAt
          : null,
      lastStatus:
        item.lastStatus === "connected" || item.lastStatus === "error"
          ? item.lastStatus
          : "untested",
      lastError: typeof item.lastError === "string" ? item.lastError.slice(0, 320) : "",
    }));
}

async function readRawCredentials(dataDir) {
  const data = await readJsonSafe(path.join(dataDir, CREDENTIALS_FILE), null);
  const keys = data?.keys && typeof data.keys === "object" && !Array.isArray(data.keys) ? data.keys : {};
  const result = {};
  for (const [id, val] of Object.entries(keys)) {
    if (typeof val === "string" && val.trim()) {
      result[id] = val.trim();
    }
  }
  return result;
}

async function writeProvidersAndCredentials(dataDir, providers, creds) {
  await writePrivateJsonAtomic(path.join(dataDir, PROVIDERS_FILE), {
    version: 1,
    providers,
  });
  const credsPath = path.join(dataDir, CREDENTIALS_FILE);
  if (Object.keys(creds).length > 0) {
    await writePrivateJsonAtomic(credsPath, { version: 1, keys: creds });
  } else {
    await rm(credsPath, { force: true }).catch(() => undefined);
  }
}

/**
 * 转换为可安全下发到前端的公开提供方对象（不含明文 API Key）
 */
export function toPublicProvider(provider, apiKey = "") {
  const effectiveName = provider.name || formatEndpointSubtitle(provider.baseUrl) || "API";
  return {
    id: provider.id,
    name: effectiveName,
    protocol: provider.protocol,
    baseUrl: provider.baseUrl,
    enabled: provider.enabled !== false,
    hasApiKey: Boolean(apiKey),
    keyHint: keyHint(apiKey),
    models: provider.models || [],
    manualModels: provider.manualModels || [],
    lastTestedAt: provider.lastTestedAt ?? null,
    lastStatus: provider.lastStatus || "untested",
    lastError: provider.lastError || "",
  };
}

/**
 * 读取全部公开提供方列表
 */
export async function listPublicProviders(dataDir) {
  const [providers, creds] = await Promise.all([
    readRawProviders(dataDir),
    readRawCredentials(dataDir),
  ]);
  return providers.map((p) => toPublicProvider(p, creds[p.id] || ""));
}

/**
 * 读取单个包含后端专用明文密钥的提供方配置
 */
export async function getProviderWithSecret(dataDir, providerId) {
  const [providers, creds] = await Promise.all([
    readRawProviders(dataDir),
    readRawCredentials(dataDir),
  ]);
  const found = providers.find((p) => p.id === providerId);
  if (!found) return null;
  return {
    ...found,
    name: found.name || formatEndpointSubtitle(found.baseUrl) || "API",
    apiKey: creds[found.id] || "",
  };
}

/**
 * 新增或更新一个提供方配置与可选 API 密钥
 * - 当编辑已有提供方且端点 Origin（协议、主机或端口）变化、未提供新密钥且未显式确认复用时，自动清除旧密钥防止泄漏
 */
export async function upsertProvider(dataDir, input = {}) {
  return withStoreLock(`${dataDir}:providers`, async () => {
    const [providers, creds] = await Promise.all([
      readRawProviders(dataDir),
      readRawCredentials(dataDir),
    ]);

    const requestedId = typeof input.id === "string" ? input.id.trim() : "";
    if (requestedId === CODEXHOST_PROVIDER_ID) {
      throw createCodedError("INVALID_ARGUMENT", "不能覆盖内置 CodexHost 提供方 ID。");
    }

    const baseUrl = validateBaseUrl(input.baseUrl);
    const protocol = PROVIDER_PROTOCOLS.includes(input.protocol) ? input.protocol : "openai-chat";
    const rawName = typeof input.name === "string" ? input.name.trim().slice(0, 80) : "";
    const name = rawName || formatEndpointSubtitle(baseUrl) || "Custom API";
    const manualModels = parseManualModels(input.manualModels);

    const existingIndex = requestedId ? providers.findIndex((p) => p.id === requestedId) : -1;
    if (existingIndex === -1 && providers.length >= MAX_PROVIDERS) {
      throw createCodedError("LIMIT_EXCEEDED", `最多支持配置 ${MAX_PROVIDERS} 个文本生成器。`);
    }

    const id =
      existingIndex >= 0
        ? providers[existingIndex].id
        : `prov_${randomBytes(6).toString("hex")}`;

    const existing = existingIndex >= 0 ? providers[existingIndex] : null;
    const endpointChanged = Boolean(
      existing && (existing.baseUrl !== baseUrl || existing.protocol !== protocol),
    );
    const originChanged = Boolean(existing && hasUrlOriginChanged(existing.baseUrl, baseUrl));
    const existingKey = existing ? creds[id] || "" : "";

    const record = {
      id,
      name,
      protocol,
      baseUrl,
      enabled: typeof input.enabled === "boolean" ? input.enabled : existing ? existing.enabled : true,
      models: endpointChanged ? [] : existing?.models || [],
      manualModels,
      lastTestedAt: endpointChanged ? null : existing?.lastTestedAt ?? null,
      lastStatus: endpointChanged ? "untested" : existing?.lastStatus || "untested",
      lastError: endpointChanged ? "" : existing?.lastError || "",
    };

    if (existingIndex >= 0) {
      providers[existingIndex] = record;
    } else {
      providers.push(record);
    }

    let apiKeyClearedDueToOriginChange = false;
    if (input.clearKey === true) {
      delete creds[id];
    } else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      creds[id] = input.apiKey.trim();
    } else if (existing && existingKey && originChanged && input.confirmReuseApiKey !== true) {
      // 协议、主机或端口变化且未提供新密钥或显式复用确认时，立即解绑旧凭据防止泄漏给新主机
      delete creds[id];
      apiKeyClearedDueToOriginChange = true;
    }

    await writeProvidersAndCredentials(dataDir, providers, creds);
    return {
      provider: toPublicProvider(record, creds[id] || ""),
      secretRecord: { ...record, apiKey: creds[id] || "" },
      apiKeyClearedDueToOriginChange,
    };
  });
}

/**
 * 写入提供方连通性测试与 /models 拉取结果
 */
export async function updateProviderProbe(dataDir, providerId, { ok, models, error }) {
  return withStoreLock(`${dataDir}:providers`, async () => {
    const [providers, creds] = await Promise.all([
      readRawProviders(dataDir),
      readRawCredentials(dataDir),
    ]);
    const index = providers.findIndex((p) => p.id === providerId);
    if (index === -1) {
      throw createCodedError("NOT_FOUND", "未找到指定文本生成器。");
    }
    const current = providers[index];
    const next = {
      ...current,
      models: ok && Array.isArray(models) ? models.slice(0, 512) : current.models,
      lastTestedAt: Date.now(),
      lastStatus: ok ? "connected" : "error",
      lastError: ok ? "" : maskSecrets(String(error || "连接失败"), creds[providerId] ? [creds[providerId]] : []).slice(0, 320),
    };
    providers[index] = next;
    await writeProvidersAndCredentials(dataDir, providers, creds);
    return toPublicProvider(next, creds[providerId] || "");
  });
}

/**
 * 启用或停用指定提供方
 */
export async function toggleProviderEnabled(dataDir, providerId, enabled) {
  return withStoreLock(`${dataDir}:providers`, async () => {
    const [providers, creds] = await Promise.all([
      readRawProviders(dataDir),
      readRawCredentials(dataDir),
    ]);
    const index = providers.findIndex((p) => p.id === providerId);
    if (index === -1) {
      throw createCodedError("NOT_FOUND", "未找到指定文本生成器。");
    }
    providers[index] = {
      ...providers[index],
      enabled: Boolean(enabled),
    };
    await writeProvidersAndCredentials(dataDir, providers, creds);
    return toPublicProvider(providers[index], creds[providerId] || "");
  });
}

/**
 * 删除提供方及其对应的本机凭据
 */
export async function deleteProvider(dataDir, providerId) {
  return withStoreLock(`${dataDir}:providers`, async () => {
    const [providers, creds] = await Promise.all([
      readRawProviders(dataDir),
      readRawCredentials(dataDir),
    ]);
    const filtered = providers.filter((p) => p.id !== providerId);
    if (filtered.length === providers.length) {
      return false;
    }
    delete creds[providerId];
    await writeProvidersAndCredentials(dataDir, filtered, creds);
    return true;
  });
}

/**
 * 读取全部单会话标题偏好（threadId -> { mode, generatedOnce, hidden, updatedAt }）
 */
export async function readSessionTitlePrefs(dataDir) {
  const raw = await readJsonSafe(path.join(dataDir, SESSION_PREFS_FILE), null);
  const src = raw?.sessions && typeof raw.sessions === "object" && !Array.isArray(raw.sessions)
    ? raw.sessions
    : {};
  const result = {};
  for (const [id, entry] of Object.entries(src)) {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId) continue;
    result[cleanId] = normalizeSessionPref(entry);
  }
  return result;
}

/**
 * 局部更新单个会话的标题偏好并原子落盘（超出上限时按更新时间裁剪最旧条目）
 */
export async function updateSessionTitlePref(dataDir, threadId, patch = {}) {
  const id = typeof threadId === "string" ? threadId.trim() : "";
  if (!id) {
    throw createCodedError("INVALID_ARGUMENT", "缺少会话 ID。");
  }
  return withStoreLock(`${dataDir}:session-prefs`, async () => {
    const all = await readSessionTitlePrefs(dataDir);
    const current = all[id] || normalizeSessionPref({});
    const next = normalizeSessionPref({
      ...current,
      ...(typeof patch.mode === "string" ? { mode: patch.mode } : {}),
      ...(typeof patch.generatedOnce === "boolean" ? { generatedOnce: patch.generatedOnce } : {}),
      ...(typeof patch.hidden === "boolean" ? { hidden: patch.hidden } : {}),
      ...(typeof patch.nativeTitle === "string" ? { nativeTitle: patch.nativeTitle } : {}),
      ...(typeof patch.aiTitle === "string" ? { aiTitle: patch.aiTitle } : {}),
      ...(typeof patch.manualTitle === "string" ? { manualTitle: patch.manualTitle } : {}),
      updatedAt: Date.now(),
    });
    all[id] = next;

    const entries = Object.entries(all);
    if (entries.length > MAX_SESSION_PREFS) {
      entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
      const trimmed = Object.fromEntries(entries.slice(0, MAX_SESSION_PREFS));
      await writePrivateJsonAtomic(path.join(dataDir, SESSION_PREFS_FILE), {
        version: 1,
        sessions: trimmed,
      });
      return { pref: next, sessions: trimmed };
    }

    await writePrivateJsonAtomic(path.join(dataDir, SESSION_PREFS_FILE), {
      version: 1,
      sessions: all,
    });
    return { pref: next, sessions: all };
  });
}
