/**
 * 自定义 HTTP API 提供方调用模块
 * 支持 OpenAI 兼容协议（/models + /chat/completions SSE 流式）与 Anthropic 协议（/v1/models + /v1/messages SSE 流式）
 */

import { createCodedError } from "../shared/contract.mjs";
import { maskSecrets } from "./store.mjs";

function combineSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

/**
 * 从 HTTP 错误响应体中提取可读错误文案并脱敏
 */
export function extractHttpError(text, secrets = []) {
  const raw = String(text ?? "").trim();
  let message = raw;
  try {
    const parsed = JSON.parse(raw);
    const candidate = parsed?.error?.message || parsed?.message || parsed?.detail;
    if (typeof candidate === "string" && candidate.trim()) {
      message = candidate.trim();
    }
  } catch {
    // 保留原始响应文本
  }
  return maskSecrets(message || "Unknown upstream error", secrets).slice(0, 320);
}

function mapOpenAiEffort(level) {
  switch (level) {
    case "minimal":
    case "low":
      return "low";
    case "medium":
      return "medium";
    case "high":
    case "max":
      return "high";
    default:
      return "";
  }
}

function mapAnthropicBudget(level) {
  switch (level) {
    case "minimal":
    case "low":
      return 1024;
    case "medium":
      return 4096;
    case "high":
      return 8192;
    case "max":
      return 16384;
    default:
      return 0;
  }
}

/**
 * 从 OpenAI 兼容或 Anthropic 提供方拉取可用模型列表
 */
export async function fetchProviderModels(provider, { timeoutMs = 8000, signal, fetchImpl = globalThis.fetch } = {}) {
  const base = String(provider?.baseUrl || "").trim().replace(/\/+$/u, "");
  if (!base) {
    throw createCodedError("INVALID_ARGUMENT", "基础 URL 不能为空。");
  }
  const protocol = provider?.protocol === "anthropic" ? "anthropic" : "openai-chat";
  const apiKey = typeof provider?.apiKey === "string" ? provider.apiKey.trim() : "";
  const secrets = apiKey ? [apiKey] : [];

  let endpoint;
  const headers = { accept: "application/json" };
  if (protocol === "anthropic") {
    endpoint = base.endsWith("/models")
      ? base
      : base.endsWith("/v1")
        ? `${base}/models`
        : `${base}/v1/models`;
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey) headers["x-api-key"] = apiKey;
  } else {
    const cleaned = base.replace(/\/chat\/completions$/u, "");
    endpoint = cleaned.endsWith("/models") ? cleaned : `${cleaned}/models`;
    if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  }

  let res;
  try {
    res = await fetchImpl(endpoint, {
      method: "GET",
      headers,
      signal: combineSignal(signal, timeoutMs),
    });
  } catch (error) {
    throw createCodedError(
      "NETWORK_ERROR",
      `无法连接 ${endpoint}: ${maskSecrets(error?.message || String(error), secrets)}`,
    );
  }

  const text = await res.text();
  if (!res.ok) {
    throw createCodedError("PROVIDER_ERROR", `HTTP ${res.status}: ${extractHttpError(text, secrets)}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw createCodedError("PROVIDER_ERROR", "提供方 /models 返回的不是合法 JSON。");
  }

  const rows = Array.isArray(data?.data)
    ? data.data
    : Array.isArray(data?.models)
      ? data.models
      : Array.isArray(data)
        ? data
        : [];

  const ids = rows
    .map((item) => (typeof item === "string" ? item : item?.id || item?.model || item?.name || ""))
    .map((id) => String(id).trim())
    .filter(Boolean);

  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/**
 * 逐行解析 SSE 响应流，每次收到完整 data 事件即回调 onData(payload)
 */
async function readSseStream(response, onData, signal) {
  if (!response.body) {
    const full = await response.text();
    for (const line of full.split(/\r?\n/u)) {
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (data && data !== "[DONE]") onData(data);
      }
    }
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throw new Error("Aborted");
      }
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIndex;
      while ((nlIndex = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, nlIndex).replace(/\r$/u, "");
        buffer = buffer.slice(nlIndex + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        onData(payload);
      }
    }
    const tail = buffer.trim();
    if (tail.startsWith("data:")) {
      const payload = tail.slice(5).trim();
      if (payload && payload !== "[DONE]") onData(payload);
    }
  } finally {
    reader.releaseLock();
  }
}

function extractOpenAiContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  return "";
}

/**
 * 调用 OpenAI 兼容接口（优先真实 SSE 流式，自动兼容非流式 JSON 与 reasoning_effort 回退）
 */
async function streamOpenAiChat({
  provider,
  modelId,
  systemPrompt,
  userPrompt,
  reasoningEffort,
  temperature,
  maxTokens,
  timeoutMs,
  signal,
  onDelta,
  fetchImpl = globalThis.fetch,
}) {
  const base = provider.baseUrl.replace(/\/+$/u, "");
  const endpoint = base.endsWith("/chat/completions") ? base : `${base}/chat/completions`;
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
  };
  if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`;
  const secrets = provider.apiKey ? [provider.apiKey] : [];
  const reqSignal = combineSignal(signal, timeoutMs);

  const sendRequest = async (includeEffort, streamFlag) => {
    const effort = includeEffort ? mapOpenAiEffort(reasoningEffort) : "";
    const body = {
      model: modelId,
      stream: streamFlag,
      messages: [
        ...(systemPrompt ? [{ role: "system", content: systemPrompt }] : []),
        { role: "user", content: userPrompt },
      ],
      ...(typeof maxTokens === "number" && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
      ...(!effort && typeof temperature === "number" ? { temperature } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
    };
    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: reqSignal,
    });
  };

  let response = await sendRequest(true, true);
  if (!response.ok && (response.status === 400 || response.status === 422)) {
    const errText = await response.text();
    if (mapOpenAiEffort(reasoningEffort) && /reasoning|effort|temperature|unknown|unrecognized|unsupported/iu.test(errText)) {
      response = await sendRequest(false, true);
    } else if (/stream/iu.test(errText)) {
      response = await sendRequest(false, false);
    } else {
      throw createCodedError("PROVIDER_ERROR", `HTTP ${response.status}: ${extractHttpError(errText, secrets)}`);
    }
  }

  if (!response.ok) {
    const errText = await response.text();
    throw createCodedError("PROVIDER_ERROR", `HTTP ${response.status}: ${extractHttpError(errText, secrets)}`);
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    let full = "";
    await readSseStream(
      response,
      (payload) => {
        try {
          const chunk = JSON.parse(payload);
          const delta = extractOpenAiContent(chunk?.choices?.[0]?.delta?.content);
          if (delta) {
            full += delta;
            onDelta?.(delta);
          }
        } catch {
          // 忽略非 JSON 心跳事件
        }
      },
      reqSignal,
    );
    return full;
  }

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw createCodedError("PROVIDER_ERROR", "提供方返回的不是合法 JSON 响应。");
  }
  const text = extractOpenAiContent(data?.choices?.[0]?.message?.content);
  if (text) onDelta?.(text);
  return text;
}

/**
 * 调用 Anthropic Messages 接口（支持真实 SSE 流式）
 */
async function streamAnthropic({
  provider,
  modelId,
  systemPrompt,
  userPrompt,
  reasoningEffort,
  temperature,
  maxTokens,
  timeoutMs,
  signal,
  onDelta,
  fetchImpl = globalThis.fetch,
}) {
  const base = provider.baseUrl.replace(/\/+$/u, "");
  const endpoint = base.endsWith("/messages")
    ? base
    : base.endsWith("/v1")
      ? `${base}/messages`
      : `${base}/v1/messages`;
  const headers = {
    "content-type": "application/json",
    "anthropic-version": "2023-06-01",
    accept: "text/event-stream, application/json",
  };
  if (provider.apiKey) headers["x-api-key"] = provider.apiKey;
  const secrets = provider.apiKey ? [provider.apiKey] : [];
  const reqSignal = combineSignal(signal, timeoutMs);

  const sendRequest = async (includeThinking) => {
    const budget = includeThinking ? mapAnthropicBudget(reasoningEffort) : 0;
    const effectiveMaxTokens = Math.max(maxTokens || 1024, budget > 0 ? budget + 1024 : 512);
    const body = {
      model: modelId,
      stream: true,
      max_tokens: effectiveMaxTokens,
      ...(systemPrompt ? { system: systemPrompt } : {}),
      messages: [{ role: "user", content: userPrompt }],
      ...(budget > 0
        ? { thinking: { type: "enabled", budget_tokens: budget } }
        : typeof temperature === "number"
          ? { temperature }
          : {}),
    };
    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: reqSignal,
    });
  };

  let response = await sendRequest(true);
  if (!response.ok && (response.status === 400 || response.status === 422) && mapAnthropicBudget(reasoningEffort) > 0) {
    const errText = await response.text();
    if (/thinking|budget|unsupported|unknown/iu.test(errText)) {
      response = await sendRequest(false);
    } else {
      throw createCodedError("PROVIDER_ERROR", `HTTP ${response.status}: ${extractHttpError(errText, secrets)}`);
    }
  }

  if (!response.ok) {
    const errText = await response.text();
    throw createCodedError("PROVIDER_ERROR", `HTTP ${response.status}: ${extractHttpError(errText, secrets)}`);
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    let full = "";
    await readSseStream(
      response,
      (payload) => {
        try {
          const event = JSON.parse(payload);
          if (event?.type === "content_block_delta" && event?.delta?.type === "text_delta" && typeof event.delta.text === "string") {
            full += event.delta.text;
            onDelta?.(event.delta.text);
          }
        } catch {
          // 忽略非 JSON 事件
        }
      },
      reqSignal,
    );
    return full;
  }

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw createCodedError("PROVIDER_ERROR", "Anthropic 提供方返回的不是合法 JSON 响应。");
  }
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const text = blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
  if (text) onDelta?.(text);
  return text;
}

/**
 * 统一自定义 API 流式生成入口
 */
export async function streamCustomProviderCompletion(options) {
  if (options.provider?.protocol === "anthropic") {
    return streamAnthropic(options);
  }
  return streamOpenAiChat(options);
}
