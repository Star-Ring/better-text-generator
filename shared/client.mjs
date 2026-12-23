/**
 * 前端共享后端调用与流式轮询客户端（page、widget、web 共用）
 * 统一对所有 RPC params 执行严格 JSON 清洗，彻底杜绝 undefined / NaN / Infinity 触发宿主 jsonValueSchema 报错
 */

import { createCodedError } from "./contract.mjs";
import { computeStreamDisplay } from "./stream-buffer.mjs";

const POLL_INTERVAL_MS = 110;

/**
 * 递归清洗任意对象为严格符合 CodexHost jsonValueSchema 的 JSON 值
 * - 对象内值为 undefined / function / symbol 的属性将被省略
 * - 数组内 undefined / 非有限数转为 null
 */
export function sanitizeJsonValue(value) {
  if (value === null) return null;
  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    return null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (typeof value === "object") {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (val === undefined || typeof val === "function" || typeof val === "symbol") {
        continue;
      }
      out[key] = sanitizeJsonValue(val);
    }
    return out;
  }
  return String(value);
}

/**
 * 解包后端内联业务错误，避免宿主 RPC 将异常消息脱敏为通用 "Extension backend could not complete the call"
 */
export function unwrapBackendResult(result) {
  if (result && typeof result === "object" && result.__btgError === true) {
    throw createCodedError(
      typeof result.code === "string" && result.code ? result.code : "BACKEND_ERROR",
      typeof result.message === "string" && result.message
        ? result.message
        : "Extension backend call failed",
    );
  }
  return result;
}

/**
 * 统一安全的后端调用入口，确保 params 永远是严格合法的 JSON 对象/值并透传可读业务错误
 */
export async function invokeBackend(api, method, params) {
  const safeParams = params === undefined ? {} : sanitizeJsonValue(params);
  const result = await api.backend.invoke(method, safeParams);
  return unwrapBackendResult(result);
}

/**
 * 休眠指定毫秒数并响应 AbortSignal
 */
function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 启动并轮询一次流式文本生成任务，按指定 streamMode 实时回调可见文本
 */
export async function runStreamingJob(api, params, { streamMode = "paragraph", onUpdate, signal } = {}) {
  const started = await invokeBackend(api, "generate.start", params);
  const jobId = started?.jobId;
  if (!jobId) {
    throw new Error("Backend did not return a generation jobId");
  }

  let aborted = false;
  const cancelRemote = () => {
    if (aborted) return;
    aborted = true;
    void invokeBackend(api, "generate.cancel", { jobId }).catch(() => undefined);
  };

  if (signal) {
    if (signal.aborted) {
      cancelRemote();
      throw new DOMException("Generation cancelled", "AbortError");
    }
    signal.addEventListener("abort", cancelRemote, { once: true });
  }

  try {
    let accumulated = "";
    let cursor = 0;

    while (true) {
      if (signal?.aborted) {
        cancelRemote();
        throw new DOMException("Generation cancelled", "AbortError");
      }
      const snap = await invokeBackend(api, "generate.poll", { jobId, cursor });
      if (!snap || typeof snap !== "object") {
        throw new Error("Invalid poll snapshot from backend");
      }

      if (typeof snap.delta === "string" && snap.delta.length > 0) {
        accumulated += snap.delta;
        cursor = typeof snap.nextCursor === "number" ? snap.nextCursor : accumulated.length;
      } else if (typeof snap.text === "string" && snap.text.length >= accumulated.length) {
        accumulated = snap.text;
        cursor = accumulated.length;
      }

      const done = snap.status === "done";
      const display = computeStreamDisplay(accumulated, done, streamMode);

      onUpdate?.({
        status: snap.status,
        rawText: accumulated,
        visibleText: display.visibleText,
        bufferedChars: display.bufferedChars,
        inCodeBlock: display.inCodeBlock,
        modelLabel: snap.modelLabel || "",
        providerName: snap.providerName || "",
        elapsedMs: snap.elapsedMs || 0,
      });

      if (done) {
        return {
          text: accumulated.trim(),
          rawText: accumulated,
          modelLabel: snap.modelLabel || "",
          providerName: snap.providerName || "",
          elapsedMs: snap.elapsedMs || 0,
        };
      }

      if (snap.status === "error") {
        throw new Error(snap.error || "Text generation failed");
      }

      if (snap.status === "cancelled") {
        throw new DOMException("Generation cancelled", "AbortError");
      }

      await sleep(POLL_INTERVAL_MS, signal);
    }
  } finally {
    signal?.removeEventListener("abort", cancelRemote);
  }
}

/**
 * 复制文本到剪贴板（兼容 Shadow DOM 与非安全上下文回退）
 */
export async function copyToClipboard(text, doc = document) {
  const value = String(text ?? "");
  if (!value) return false;
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // 回退到临时 textarea 复制
  }
  try {
    const area = doc.createElement("textarea");
    area.value = value;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    doc.body.appendChild(area);
    area.select();
    const ok = doc.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

/**
 * 简单 HTML 转义，防止文本插值造成 XSS
 */
export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
