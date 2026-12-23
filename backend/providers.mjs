/**
 * 自定义 HTTP API 提供方调用模块
 * 支持 OpenAI 兼容协议（/models + /chat/completions SSE 流式）、
 * Anthropic 协议（/v1/models + /v1/messages SSE 流式）与
 * Gemini 原生协议（/v1beta/models + :streamGenerateContent SSE 流式）
 * 内置 SSE 完整性与截断检测、推理/思考内容块过滤及 AbortSignal 即时取消
 */

import { createCodedError } from "../shared/contract.mjs";
import { maskSecrets } from "./store.mjs";

function combineSignal(signal, timeoutMs) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function createAbortError(message = "Request aborted", cause) {
  const err = createCodedError("ABORTED", message);
  err.name = "AbortError";
  if (cause !== undefined) err.cause = cause;
  return err;
}

export function isAbortError(error, signal) {
  if (signal?.aborted) return true;
  if (!error || typeof error !== "object") return false;
  return error.code === "ABORTED" || error.name === "AbortError";
}

function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseJson(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function parseSseJson(payload, protocolLabel) {
  try {
    return JSON.parse(payload);
  } catch {
    throw createCodedError(
      "PROVIDER_ERROR",
      `${protocolLabel} stream ended with a malformed or truncated JSON frame.`,
    );
  }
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

/**
 * 从 SSE 或 JSON 错误负载中提取脱敏后的错误信息
 */
function extractSseErrorMessage(parsed, rawText, secrets) {
  if (isRecord(parsed)) {
    const err = parsed.error;
    if (typeof err === "string" && err.trim()) {
      return maskSecrets(err.trim(), secrets).slice(0, 320);
    }
    if (isRecord(err)) {
      const candidate = err.message ?? err.detail ?? err.status ?? err.type;
      if (typeof candidate === "string" && candidate.trim()) {
        return maskSecrets(candidate.trim(), secrets).slice(0, 320);
      }
    }
    const top = parsed.message ?? parsed.detail;
    if (typeof top === "string" && top.trim()) {
      return maskSecrets(top.trim(), secrets).slice(0, 320);
    }
  }
  return extractHttpError(rawText, secrets);
}

function isCompleteStandaloneSsePayload(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed === "[DONE]") return true;
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return tryParseJson(trimmed) !== undefined;
  }
  return false;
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

function mapGeminiThinkingBudget(level) {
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
 * 从 OpenAI 兼容 / Anthropic / Gemini 提供方拉取可用模型列表
 */
export async function fetchProviderModels(
  provider,
  { timeoutMs = 8000, signal, fetchImpl = globalThis.fetch } = {},
) {
  const base = String(provider?.baseUrl || "").trim().replace(/\/+$/u, "");
  if (!base) {
    throw createCodedError("INVALID_ARGUMENT", "基础 URL 不能为空。");
  }
  const protocol =
    provider?.protocol === "anthropic"
      ? "anthropic"
      : provider?.protocol === "gemini"
        ? "gemini"
        : "openai-chat";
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
  } else if (protocol === "gemini") {
    endpoint = base.endsWith("/models")
      ? base
      : /\/v1(?:beta)?$/u.test(base)
        ? `${base}/models`
        : `${base}/v1beta/models`;
    if (apiKey) headers["x-goog-api-key"] = apiKey;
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
    if (isAbortError(error, signal)) {
      if (signal?.aborted) throw createAbortError("Request aborted", error);
      throw createCodedError("TIMEOUT", `连接 ${endpoint} 超时`);
    }
    if (error?.name === "TimeoutError") {
      throw createCodedError("TIMEOUT", `连接 ${endpoint} 超时`);
    }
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
    .map((item) => {
      if (typeof item === "string") return item;
      const raw = String(item?.id || item?.model || item?.name || "").trim();
      return protocol === "gemini" ? raw.replace(/^models\//u, "") : raw;
    })
    .map((id) => String(id).trim())
    .filter(Boolean);

  return [...new Set(ids)].sort((a, b) => a.localeCompare(b));
}

/**
 * 逐帧解析 SSE 响应流（保留 event 名称、检测尾部截断），并响应 AbortSignal 立即取消底层 Reader
 */
async function readSseStream(response, onFrame, signal, callerSignal, secrets) {
  let currentEvent = "";
  let dataLines = [];

  const flushFrame = () => {
    if (dataLines.length === 0) {
      const bareEvent = currentEvent.trim().toLowerCase();
      currentEvent = "";
      if (bareEvent === "error" || bareEvent === "message_stop") {
        onFrame({ event: bareEvent, data: "" });
      }
      return;
    }
    const frame = {
      event: currentEvent,
      data: dataLines.join("\n"),
    };
    currentEvent = "";
    dataLines = [];
    onFrame(frame);
  };

  const feedLine = (rawLine, isEofTail) => {
    const line = rawLine.replace(/\r$/u, "");
    if (line === "") {
      flushFrame();
      return;
    }
    if (line.startsWith(":")) {
      return;
    }
    if (line.startsWith("event:")) {
      if (dataLines.length > 0) flushFrame();
      currentEvent = line.slice(6).trim();
      return;
    }
    if (line.startsWith("data:")) {
      const value = line.startsWith("data: ") ? line.slice(6) : line.slice(5);
      if (
        dataLines.length > 0 &&
        (value.trim() === "[DONE]" || isCompleteStandaloneSsePayload(dataLines.join("\n")))
      ) {
        flushFrame();
      }
      dataLines.push(value);
      return;
    }
    if (line.startsWith("id:") || line.startsWith("retry:")) {
      return;
    }
    if (isEofTail) {
      throw createCodedError(
        "PROVIDER_ERROR",
        "Streaming response ended with a truncated SSE frame.",
      );
    }
  };

  const throwIfAborted = () => {
    if (!signal?.aborted) return;
    throw callerSignal?.aborted
      ? createAbortError("Request aborted")
      : createCodedError("TIMEOUT", "Streaming response timed out.");
  };

  if (!response.body) {
    let full;
    try {
      full = await response.text();
    } catch (error) {
      if (callerSignal?.aborted) throw createAbortError("Request aborted", error);
      if (signal?.aborted) throw createCodedError("TIMEOUT", "Streaming response timed out.");
      throw createCodedError(
        "NETWORK_ERROR",
        `Streaming response failed: ${maskSecrets(error?.message || String(error), secrets)}`,
      );
    }
    throwIfAborted();
    const lines = full.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      throwIfAborted();
      const line = lines[i];
      const isTail = i === lines.length - 1 && !full.endsWith("\n") && line.trim().length > 0;
      feedLine(line, isTail);
    }
    flushFrame();
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  const onAbort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throwIfAborted();
      }
      const { value, done } = await reader.read();
      if (signal?.aborted) {
        await reader.cancel().catch(() => undefined);
        throwIfAborted();
      }
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let nlIndex = buffer.indexOf("\n");
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        feedLine(line, false);
        nlIndex = buffer.indexOf("\n");
      }
    }
    throwIfAborted();
    buffer += decoder.decode();
    if (buffer.length > 0) {
      let nlIndex = buffer.indexOf("\n");
      while (nlIndex !== -1) {
        const line = buffer.slice(0, nlIndex);
        buffer = buffer.slice(nlIndex + 1);
        feedLine(line, false);
        nlIndex = buffer.indexOf("\n");
      }
      if (buffer.replace(/\r$/u, "").length > 0) {
        feedLine(buffer, true);
      }
    }
    flushFrame();
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    if (callerSignal?.aborted) throw createAbortError("Request aborted", error);
    if (signal?.aborted) throw createCodedError("TIMEOUT", "Streaming response timed out.");
    if (error?.code) throw error;
    throw createCodedError(
      "NETWORK_ERROR",
      `Streaming response failed: ${maskSecrets(error?.message || String(error), secrets)}`,
    );
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

function extractOpenAiContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => {
        if (!part || typeof part !== "object" || typeof part.text !== "string") return false;
        if (typeof part.type === "string" && /^(?:thinking|reasoning|thought)$/iu.test(part.type)) {
          return false;
        }
        return true;
      })
      .map((part) => part.text)
      .join("");
  }
  return "";
}

/**
 * 调用 OpenAI 兼容接口（优先真实 SSE 流式，带终态校验、404 大小写规范回退与 reasoning_effort 回退）
 */
async function streamOpenAiChat({
  provider,
  modelId,
  systemPrompt,
  userPrompt,
  reasoningEffort,
  temperature,
  maxTokens,
  timeoutMs = 45_000,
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

  const sendRequest = async (includeEffort, streamFlag, modelOverride = modelId) => {
    const effort = includeEffort ? mapOpenAiEffort(reasoningEffort) : "";
    const body = {
      model: modelOverride,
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
    if (
      mapOpenAiEffort(reasoningEffort) &&
      /reasoning|effort|temperature|unknown|unrecognized|unsupported/iu.test(errText)
    ) {
      response = await sendRequest(false, true);
    } else if (/stream/iu.test(errText)) {
      response = await sendRequest(false, false);
    } else {
      throw createCodedError("PROVIDER_ERROR", `HTTP ${response.status}: ${extractHttpError(errText, secrets)}`);
    }
  }

  // 兼容大小写敏感的 OpenAI 兼容路由：404 时尝试按 /models 规范大小写重试
  if (!response.ok && response.status === 404) {
    const errText = await response.text();
    const available = await fetchProviderModels(provider, {
      timeoutMs: Math.min(4000, timeoutMs),
      signal: reqSignal,
      fetchImpl,
    }).catch(() => []);
    const canonical = available.find(
      (id) => id.toLowerCase() === modelId.toLowerCase() && id !== modelId,
    );
    if (canonical) {
      response = await sendRequest(true, true, canonical);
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
    let completed = false;
    await readSseStream(
      response,
      (frame) => {
        const eventName = frame.event.trim().toLowerCase();
        const trimmed = frame.data.trim();
        if (eventName === "error") {
          throw createCodedError(
            "PROVIDER_ERROR",
            extractSseErrorMessage(tryParseJson(trimmed), trimmed, secrets),
          );
        }
        if (!trimmed) return;
        if (trimmed === "[DONE]") {
          completed = true;
          return;
        }
        const parsed = parseSseJson(trimmed, "OpenAI-compatible");
        if (isRecord(parsed) && (parsed.error != null || parsed.type === "error")) {
          throw createCodedError(
            "PROVIDER_ERROR",
            extractSseErrorMessage(parsed, trimmed, secrets),
          );
        }
        if (!isRecord(parsed) || !Array.isArray(parsed.choices)) return;
        const firstChoice = parsed.choices[0];
        if (isRecord(firstChoice)) {
          const delta = isRecord(firstChoice.delta)
            ? extractOpenAiContent(firstChoice.delta.content)
            : "";
          if (delta) {
            full += delta;
            onDelta?.(delta);
          }
        }
        for (const choice of parsed.choices) {
          if (!isRecord(choice)) continue;
          if (typeof choice.finish_reason === "string" && choice.finish_reason.trim()) {
            const finishReason = choice.finish_reason.trim();
            if (finishReason.toLowerCase() === "error") {
              throw createCodedError(
                "PROVIDER_ERROR",
                "OpenAI-compatible stream finished with an error.",
              );
            }
            completed = true;
          }
        }
      },
      reqSignal,
      signal,
      secrets,
    );
    if (!completed) {
      throw createCodedError(
        "PROVIDER_ERROR",
        "OpenAI-compatible stream ended prematurely without a completion marker.",
      );
    }
    return full;
  }

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw createCodedError("PROVIDER_ERROR", "提供方返回的不是合法 JSON 响应。");
  }
  if (isRecord(data) && (data.error != null || data.type === "error")) {
    throw createCodedError("PROVIDER_ERROR", extractSseErrorMessage(data, rawText, secrets));
  }
  const firstChoice = Array.isArray(data?.choices) ? data.choices[0] : null;
  if (
    isRecord(firstChoice) &&
    typeof firstChoice.finish_reason === "string" &&
    firstChoice.finish_reason.trim().toLowerCase() === "error"
  ) {
    throw createCodedError("PROVIDER_ERROR", "OpenAI-compatible provider finished with an error.");
  }
  const text = extractOpenAiContent(firstChoice?.message?.content);
  if (text) onDelta?.(text);
  return text;
}

/**
 * 调用 Anthropic Messages 接口（支持真实 SSE 流式与终态校验）
 */
async function streamAnthropic({
  provider,
  modelId,
  systemPrompt,
  userPrompt,
  reasoningEffort,
  temperature,
  maxTokens,
  timeoutMs = 45_000,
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
  if (
    !response.ok &&
    (response.status === 400 || response.status === 422) &&
    mapAnthropicBudget(reasoningEffort) > 0
  ) {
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
    let completed = false;
    let sawTerminalStopReason = false;
    await readSseStream(
      response,
      (frame) => {
        const eventName = frame.event.trim().toLowerCase();
        const trimmed = frame.data.trim();
        if (eventName === "error") {
          throw createCodedError(
            "PROVIDER_ERROR",
            extractSseErrorMessage(tryParseJson(trimmed), trimmed, secrets),
          );
        }
        if (eventName === "message_stop") {
          completed = true;
          if (!trimmed) return;
        }
        if (!trimmed) return;
        const parsed = parseSseJson(trimmed, "Anthropic");
        if (!isRecord(parsed)) return;
        if (parsed.type === "error" || parsed.error != null) {
          throw createCodedError(
            "PROVIDER_ERROR",
            extractSseErrorMessage(parsed, trimmed, secrets),
          );
        }
        if (parsed.type === "message_stop") {
          completed = true;
          return;
        }
        if (
          parsed.type === "message_delta" &&
          isRecord(parsed.delta) &&
          typeof parsed.delta.stop_reason === "string" &&
          parsed.delta.stop_reason.trim().length > 0
        ) {
          sawTerminalStopReason = true;
          return;
        }
        if (
          parsed.type === "content_block_delta" &&
          isRecord(parsed.delta) &&
          parsed.delta.type === "text_delta" &&
          typeof parsed.delta.text === "string"
        ) {
          full += parsed.delta.text;
          onDelta?.(parsed.delta.text);
        }
      },
      reqSignal,
      signal,
      secrets,
    );
    if (!completed && !sawTerminalStopReason) {
      throw createCodedError(
        "PROVIDER_ERROR",
        "Anthropic stream ended prematurely without a completion marker.",
      );
    }
    return full;
  }

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw createCodedError("PROVIDER_ERROR", "Anthropic 提供方返回的不是合法 JSON 响应。");
  }
  if (isRecord(data) && (data.type === "error" || data.error != null)) {
    throw createCodedError("PROVIDER_ERROR", extractSseErrorMessage(data, rawText, secrets));
  }
  const blocks = Array.isArray(data?.content) ? data.content : [];
  const text = blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");
  if (text) onDelta?.(text);
  return text;
}

function extractGeminiCandidateText(payload) {
  if (!payload || typeof payload !== "object") return "";
  const candidates = payload.candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return "";
  const parts = Array.isArray(candidates[0]?.content?.parts) ? candidates[0].content.parts : [];
  return parts
    .filter((part) => part && typeof part === "object" && typeof part.text === "string" && part.thought !== true)
    .map((part) => part.text)
    .join("");
}

/**
 * 调用 Gemini 原生 GenerateContent 接口（支持真实 SSE 流式、思考块过滤与 finishReason 校验）
 */
async function streamGemini({
  provider,
  modelId,
  systemPrompt,
  userPrompt,
  reasoningEffort,
  temperature,
  maxTokens,
  timeoutMs = 45_000,
  signal,
  onDelta,
  fetchImpl = globalThis.fetch,
}) {
  const base = provider.baseUrl.replace(/\/+$/u, "");
  const cleanModel = modelId.replace(/^models\//u, "");
  const root = /\/v1(?:beta)?$/u.test(base) ? base : `${base}/v1beta`;
  const endpoint = `${root}/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`;
  const headers = {
    "content-type": "application/json",
    accept: "text/event-stream, application/json",
  };
  if (provider.apiKey) headers["x-goog-api-key"] = provider.apiKey;
  const secrets = provider.apiKey ? [provider.apiKey] : [];
  const reqSignal = combineSignal(signal, timeoutMs);

  const sendRequest = async (includeThinking) => {
    const budget = includeThinking ? mapGeminiThinkingBudget(reasoningEffort) : 0;
    const body = {
      ...(systemPrompt ? { systemInstruction: { parts: [{ text: systemPrompt }] } } : {}),
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        ...(typeof temperature === "number" ? { temperature } : {}),
        ...(typeof maxTokens === "number" && maxTokens > 0 ? { maxOutputTokens: maxTokens } : {}),
        ...(budget > 0 ? { thinkingConfig: { thinkingBudget: budget } } : {}),
      },
    };
    return fetchImpl(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: reqSignal,
    });
  };

  let response = await sendRequest(true);
  if (
    !response.ok &&
    (response.status === 400 || response.status === 422) &&
    mapGeminiThinkingBudget(reasoningEffort) > 0
  ) {
    const errText = await response.text();
    if (/thinking|budget|unknown|unsupported/iu.test(errText)) {
      response = await sendRequest(false);
    } else {
      throw createCodedError("PROVIDER_ERROR", `HTTP ${response.status}: ${extractHttpError(errText, secrets)}`);
    }
  }

  if (!response.ok) {
    const errText = await response.text();
    throw createCodedError("PROVIDER_ERROR", `HTTP ${response.status}: ${extractHttpError(errText, secrets)}`);
  }

  const inspectGeminiChunk = (parsed, rawPayload, emitChunk) => {
    let chunkCompleted = false;
    const entries = Array.isArray(parsed) ? parsed : [parsed];
    for (const entry of entries) {
      if (!isRecord(entry)) continue;
      if (entry.error != null) {
        throw createCodedError(
          "PROVIDER_ERROR",
          extractSseErrorMessage(entry, rawPayload, secrets),
        );
      }
      if (
        isRecord(entry.promptFeedback) &&
        typeof entry.promptFeedback.blockReason === "string" &&
        entry.promptFeedback.blockReason.trim() &&
        entry.promptFeedback.blockReason.trim() !== "BLOCK_REASON_UNSPECIFIED"
      ) {
        throw createCodedError(
          "PROVIDER_ERROR",
          `Gemini blocked the request (${entry.promptFeedback.blockReason.trim()}).`,
        );
      }
      const delta = extractGeminiCandidateText(entry);
      if (delta) emitChunk(delta);
      const firstCandidate = Array.isArray(entry.candidates) ? entry.candidates[0] : null;
      if (
        isRecord(firstCandidate) &&
        typeof firstCandidate.finishReason === "string" &&
        firstCandidate.finishReason.trim()
      ) {
        const finishReason = firstCandidate.finishReason.trim();
        if (finishReason === "STOP" || finishReason === "MAX_TOKENS") {
          chunkCompleted = true;
        } else if (finishReason !== "FINISH_REASON_UNSPECIFIED") {
          throw createCodedError(
            "PROVIDER_ERROR",
            `Gemini stream terminated abnormally (${finishReason}).`,
          );
        }
      }
    }
    return chunkCompleted;
  };

  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (contentType.includes("text/event-stream")) {
    let full = "";
    let completed = false;
    await readSseStream(
      response,
      (frame) => {
        const eventName = frame.event.trim().toLowerCase();
        const trimmed = frame.data.trim();
        if (eventName === "error") {
          throw createCodedError(
            "PROVIDER_ERROR",
            extractSseErrorMessage(tryParseJson(trimmed), trimmed, secrets),
          );
        }
        if (!trimmed) return;
        const parsed = parseSseJson(trimmed, "Gemini");
        if (
          inspectGeminiChunk(parsed, trimmed, (delta) => {
            full += delta;
            onDelta?.(delta);
          })
        ) {
          completed = true;
        }
      },
      reqSignal,
      signal,
      secrets,
    );
    if (!completed) {
      throw createCodedError(
        "PROVIDER_ERROR",
        "Gemini stream ended prematurely without a finishReason.",
      );
    }
    return full;
  }

  const rawText = await response.text();
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw createCodedError("PROVIDER_ERROR", "Gemini 提供方返回的不是合法 JSON 响应。");
  }
  let text = "";
  inspectGeminiChunk(data, rawText, (delta) => {
    text += delta;
  });
  if (text) onDelta?.(text);
  return text;
}

/**
 * 统一自定义 API 流式生成入口（支持 OpenAI 兼容、Anthropic 与 Gemini）
 */
export async function streamCustomProviderCompletion(options) {
  if (options.signal?.aborted) {
    throw createAbortError("Request aborted");
  }
  try {
    if (options.provider?.protocol === "anthropic") {
      return await streamAnthropic(options);
    }
    if (options.provider?.protocol === "gemini") {
      return await streamGemini(options);
    }
    return await streamOpenAiChat(options);
  } catch (error) {
    if (isAbortError(error, options.signal)) {
      if (options.signal?.aborted) throw createAbortError("Request aborted", error);
      throw createCodedError("TIMEOUT", "Custom API text generation timed out.");
    }
    if (error?.name === "TimeoutError") {
      throw createCodedError("TIMEOUT", "Custom API text generation timed out.");
    }
    throw error;
  }
}
