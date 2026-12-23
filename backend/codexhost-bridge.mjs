/**
 * CodexHost 客户端通道桥接模块
 * 通过共享 Host 认证客户端通道（$CODEXHOST_DATA_DIR/client-hosts）发现并复用：
 * 1. 当前 CodexHost 已接入的原生 Codex 与外部 Harness 模型（codexhost/harness/inspect）
 * 2. 原生轻量标题生成（codexhost/thread/title/generate）与临时只读会话生成（ephemeral: true，结束后自动删除）
 * 3. 会话列表读取、首条消息读取与一键重命名（thread/name/set）
 */

import { constants } from "node:fs";
import { open, readdir } from "node:fs/promises";
import path from "node:path";
import {
  CODEXHOST_AUTO_TITLE_MODEL_ID,
  createCodedError,
} from "../shared/contract.mjs";

const HARNESS_PLUGIN_ROUTE_PREFIX = "codexhost/plugin-v1@";
const DEFAULT_RPC_TIMEOUT_MS = 20_000;
const EPHEMERAL_POLL_MS = 320;
const CLEANUP_TIMEOUT_MS = 4_000;
const NON_BODY_PHASES = new Set(["commentary", "reasoning", "thinking", "thought", "status", "plan"]);

function normalizeEpochMs(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  return num > 1e12 ? num : num * 1000;
}

function isSubagentThreadObject(thread) {
  if (!thread || typeof thread !== "object") return false;
  if (typeof thread.parentThreadId === "string" && thread.parentThreadId.trim().length > 0) {
    return true;
  }
  if (typeof thread.threadSource === "string") {
    const normalized = thread.threadSource.trim().toLowerCase();
    if (
      normalized.startsWith("subagent") ||
      normalized === "guardian_review" ||
      normalized === "guardian" ||
      normalized === "memory_consolidation"
    ) {
      return true;
    }
  }
  if (
    typeof thread.source === "string" &&
    thread.source.trim().toLowerCase().startsWith("subagent")
  ) {
    return true;
  }
  if (
    thread.source &&
    typeof thread.source === "object" &&
    (thread.source.subAgent != null || thread.source.subagent != null)
  ) {
    return true;
  }
  return false;
}

function isNonBodyItemPhase(phase) {
  if (typeof phase !== "string") return false;
  const clean = phase.trim().toLowerCase();
  return clean.length > 0 && NON_BODY_PHASES.has(clean);
}

function createBridgeAbortError(message = "Request aborted") {
  const err = createCodedError("ABORTED", message);
  err.name = "AbortError";
  return err;
}

async function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    throw createBridgeAbortError("Request aborted");
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(createBridgeAbortError("Request aborted"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

async function safeBounded(operation, timeoutMs = CLEANUP_TIMEOUT_MS) {
  let timer;
  try {
    const opPromise = Promise.resolve().then(operation);
    opPromise.catch(() => undefined);
    return await Promise.race([
      opPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 编码外部 Harness 的插件路由模型标识（与 shared-contracts/harness-route.ts 保持一致）
 */
export function encodeHarnessRoute({ harnessId, model, thinkingOptionId }) {
  const payloadObj = {
    harnessId,
    ...(model ? { model } : {}),
    ...(thinkingOptionId ? { thinkingOptionId } : {}),
  };
  const bytes = new TextEncoder().encode(JSON.stringify(payloadObj));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${HARNESS_PLUGIN_ROUTE_PREFIX}${hex}`;
}

/**
 * 将 CodexHost 模型标识（harnessId::modelId[::serviceTier]）编码与解码
 */
export function encodeCodexHostModelId(harnessId, ref) {
  if (!ref || typeof ref.id !== "string") return "";
  return ref.serviceTier
    ? `${harnessId}::${ref.id}::${ref.serviceTier}`
    : `${harnessId}::${ref.id}`;
}

export function decodeCodexHostModelId(encoded) {
  if (typeof encoded !== "string" || !encoded.trim()) return null;
  if (encoded === CODEXHOST_AUTO_TITLE_MODEL_ID) {
    return { kind: "native-title", harnessId: "codex", ref: null };
  }
  const parts = encoded.split("::");
  if (parts.length < 2) return null;
  const harnessId = parts[0].trim();
  const id = parts[1].trim();
  const serviceTier = parts[2]?.trim() || undefined;
  if (!harnessId || !id) return null;
  return {
    kind: "harness-model",
    harnessId,
    ref: serviceTier ? { id, serviceTier } : { id },
  };
}

/**
 * 安全发现本地运行的 CodexHost 认证客户端通道描述文件
 */
export async function discoverHostDescriptor(clientHostsDir) {
  const entries = await readdir(clientHostsDir).catch(() => []);
  const candidates = [];
  for (const name of entries) {
    if (!/^host-\d+(?:-[0-9a-f-]+)?\.json$/iu.test(name)) continue;
    try {
      const handle = await open(
        path.join(clientHostsDir, name),
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
      );
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > 8192) continue;
        const parsed = JSON.parse(await handle.readFile("utf8"));
        if (
          !parsed ||
          typeof parsed !== "object" ||
          typeof parsed.pid !== "number" ||
          typeof parsed.port !== "number" ||
          typeof parsed.token !== "string"
        ) {
          continue;
        }
        process.kill(parsed.pid, 0);
        candidates.push(parsed);
      } finally {
        await handle.close();
      }
    } catch {
      // 忽略过期或不可读描述文件
    }
  }
  candidates.sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0));
  return candidates[0] ?? null;
}

/**
 * 创建本地 CodexHost 客户端通道客户端
 */
export function createCodexHostBridge(codexHostDataDir, fetchImpl = globalThis.fetch) {
  const clientHostsDir = path.join(codexHostDataDir, "client-hosts");

  async function request(method, params = {}, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, signal } = {}) {
    const descriptor = await discoverHostDescriptor(clientHostsDir);
    if (!descriptor) {
      throw createCodedError("HOST_OFFLINE", "未检测到本地 CodexHost 客户端通道。");
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetchImpl(`http://127.0.0.1:${descriptor.port}/v1/rpc`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${descriptor.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ method, params }),
      signal: reqSignal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.error) {
      throw createCodedError(
        "HOST_RPC_ERROR",
        payload?.error?.message || `CodexHost RPC 失败 (${response.status})`,
      );
    }
    return payload?.result;
  }

  async function readSnapshot(threadId, { timeoutMs = DEFAULT_RPC_TIMEOUT_MS, signal } = {}) {
    const descriptor = await discoverHostDescriptor(clientHostsDir);
    if (!descriptor) {
      throw createCodedError("HOST_OFFLINE", "未检测到本地 CodexHost 客户端通道。");
    }
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const reqSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    const response = await fetchImpl(`http://127.0.0.1:${descriptor.port}/v1/snapshot`, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${descriptor.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ threadId }),
      signal: reqSignal,
    });
    const payload = await response.json().catch(() => null);
    if (!response.ok || payload?.error) {
      throw createCodedError(
        "HOST_RPC_ERROR",
        payload?.error?.message || `读取会话快照失败 (${response.status})`,
      );
    }
    return payload?.result ?? payload;
  }

  async function isConnected() {
    return (await discoverHostDescriptor(clientHostsDir)) !== null;
  }

  /**
   * 探测当前 CodexHost 已接入的所有 Harness 与可选模型
   */
  async function inspectModels(ctx) {
    const online = await isConnected();
    if (!online) {
      return { connected: false, harnesses: [], models: [] };
    }

    const pluginList = await request("codexhost/harness/plugins/list", {}).catch(() => null);
    const harnessEntries = [{ id: "codex", name: "Codex" }];

    const rawPlugins = Array.isArray(pluginList?.plugins)
      ? pluginList.plugins
      : Array.isArray(pluginList?.harnesses)
        ? pluginList.harnesses
        : Array.isArray(pluginList)
          ? pluginList
          : [];

    for (const item of rawPlugins) {
      const id = typeof item?.id === "string" ? item.id.trim() : "";
      if (!id || id === "codex") continue;
      if (item.enabled === false) continue;
      const presented = await ctx?.harnesses?.describe?.(id).catch(() => null);
      harnessEntries.push({
        id,
        name: presented?.name || item.name || id,
      });
    }

    const harnesses = [];
    const models = [
      {
        id: CODEXHOST_AUTO_TITLE_MODEL_ID,
        label: "CodexHost 内置轻量标题模型",
        harnessId: "codex",
        harnessName: "Codex",
        kind: "native-title",
      },
    ];

    const inspectedList = await Promise.all(
      harnessEntries.map(async (entry) => {
        try {
          const info = await request("codexhost/harness/inspect", { harnessId: entry.id }, { timeoutMs: 8000 });
          return { entry, info };
        } catch {
          return { entry, info: null };
        }
      }),
    );

    for (const { entry, info } of inspectedList) {
      const catalogModels = Array.isArray(info?.catalog?.models)
        ? info.catalog.models
        : Array.isArray(info?.models)
          ? info.models
          : [];
      const thinkingOptions = Array.isArray(info?.catalog?.thinkingOptions)
        ? info.catalog.thinkingOptions.map((o) => o?.id).filter(Boolean)
        : [];
      const parsedModels = [];

      for (const m of catalogModels) {
        const ref = m?.ref && typeof m.ref.id === "string" ? m.ref : typeof m?.id === "string" ? { id: m.id } : null;
        if (!ref) continue;
        const encoded = encodeCodexHostModelId(entry.id, ref);
        const label = typeof m.label === "string" && m.label.trim() ? m.label.trim() : ref.id;
        const modelItem = {
          id: encoded,
          label: `${entry.name} · ${label}`,
          shortLabel: label,
          harnessId: entry.id,
          harnessName: entry.name,
          kind: "harness-model",
          thinkingOptions: Array.isArray(m.supportedThinkingOptionIds)
            ? m.supportedThinkingOptionIds
            : thinkingOptions,
        };
        parsedModels.push(modelItem);
        models.push(modelItem);
      }

      if (parsedModels.length > 0) {
        harnesses.push({
          id: entry.id,
          name: entry.name,
          modelCount: parsedModels.length,
        });
      }
    }

    return {
      connected: true,
      harnesses,
      models,
    };
  }

  /**
   * 合并活动摘要与会话目录，返回最近会话与工作区路径列表
   */
  async function listSessionsAndWorkspaces(ctx) {
    const [activity, catalog, workspace] = await Promise.all([
      ctx?.activity?.read?.().catch(() => null),
      request("codexhost/thread/catalog/read", { includeArchived: false }).catch(() => null),
      request("codexhost/workspace/read", { nativeProjects: true }).catch(() => null),
    ]);

    const sessionMap = new Map();
    const activitySessions = Array.isArray(activity?.sessions) ? activity.sessions : [];
    for (const item of activitySessions) {
      if (!item?.threadId) continue;
      sessionMap.set(item.threadId, {
        threadId: item.threadId,
        title: item.title || "",
        preview: "",
        cwd: "",
        project: item.project || "",
        harnessName: item.harness?.name || "",
        state: item.state || "idle",
        updatedAt: item.updatedAt || 0,
      });
    }

    const catalogThreads = Array.isArray(catalog?.threads) ? catalog.threads : [];
    const archivedSet = new Set(Array.isArray(catalog?.archivedThreadIds) ? catalog.archivedThreadIds : []);
    for (const thread of catalogThreads) {
      if (!thread?.id || archivedSet.has(thread.id)) continue;
      const existing = sessionMap.get(thread.id);
      const rawTitle = (typeof thread.name === "string" && thread.name.trim())
        || (typeof thread.title === "string" && thread.title.trim())
        || existing?.title
        || "";
      const preview = typeof thread.preview === "string" ? thread.preview.trim().slice(0, 240) : "";
      const updatedRaw = Number(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt ?? 0);
      const updatedAt = Number.isFinite(updatedRaw) && updatedRaw > 0
        ? (updatedRaw > 1e12 ? updatedRaw : updatedRaw * 1000)
        : existing?.updatedAt || 0;

      sessionMap.set(thread.id, {
        threadId: thread.id,
        title: rawTitle,
        preview,
        cwd: typeof thread.cwd === "string" ? thread.cwd : existing?.cwd || "",
        project: existing?.project || (thread.cwd ? path.basename(thread.cwd) : ""),
        harnessName: existing?.harnessName || (thread.modelProvider === "codexhost" ? "Harness" : "Codex"),
        state: existing?.state || "idle",
        updatedAt,
      });
    }

    const sessions = [...sessionMap.values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, 40);

    const workspacePaths = new Set();
    const projects = Array.isArray(workspace?.projects) ? workspace.projects : [];
    for (const project of projects) {
      const roots = Array.isArray(project?.rootPaths) ? project.rootPaths : [];
      for (const root of roots) {
        if (typeof root === "string" && root.trim()) workspacePaths.add(root.trim());
      }
    }
    for (const session of sessions) {
      if (session.cwd) workspacePaths.add(session.cwd);
    }

    return {
      sessions,
      workspaces: [...workspacePaths].slice(0, 30),
    };
  }

  /**
   * 全量读取本地 CodexHost 会话目录（不截断 40 条），供自动标题启动盘点做 fail-safe 保护
   */
  async function readCatalogThreads({ timeoutMs = 12_000, signal } = {}) {
    try {
      const catalog = await request(
        "codexhost/thread/catalog/read",
        { includeArchived: false },
        { timeoutMs, signal },
      );
      if (!catalog || typeof catalog !== "object" || !Array.isArray(catalog.threads)) {
        return { ok: false, threads: [] };
      }
      const archivedSet = new Set(
        Array.isArray(catalog.archivedThreadIds) ? catalog.archivedThreadIds : [],
      );
      const threads = [];
      for (const thread of catalog.threads) {
        if (!thread || typeof thread !== "object" || typeof thread.id !== "string" || !thread.id.trim()) {
          continue;
        }
        const threadId = thread.id.trim();
        if (archivedSet.has(threadId)) continue;
        const title =
          (typeof thread.name === "string" && thread.name.trim()) ||
          (typeof thread.title === "string" && thread.title.trim()) ||
          "";
        const preview = typeof thread.preview === "string" ? thread.preview.trim().slice(0, 240) : "";
        const createdAt = normalizeEpochMs(thread.createdAt);
        const updatedAt = normalizeEpochMs(thread.recencyAt ?? thread.updatedAt ?? thread.createdAt);
        threads.push({
          threadId,
          title,
          preview,
          ...(createdAt !== undefined ? { createdAt } : {}),
          ...(updatedAt !== undefined ? { updatedAt } : {}),
        });
      }
      return { ok: true, threads };
    } catch {
      return { ok: false, threads: [] };
    }
  }

  /**
   * 订阅本地 CodexHost 客户端通道 /v1/events NDJSON 事件流（断连自动指数退避重连）
   */
  function subscribeEvents(onEvent, { signal } = {}) {
    let closed = false;
    let activeController = null;
    let reconnectTimer = null;
    let backoffMs = 1500;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      try {
        activeController?.abort();
      } catch {
        // 忽略中止异常
      }
      activeController = null;
    };

    if (signal) {
      if (signal.aborted) {
        closed = true;
        return cleanup;
      }
      signal.addEventListener("abort", cleanup, { once: true });
    }

    const scheduleReconnect = () => {
      if (closed) return;
      const delay = backoffMs;
      backoffMs = Math.min(15_000, Math.round(backoffMs * 1.6));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void connectLoop();
      }, delay);
      reconnectTimer.unref?.();
    };

    const connectLoop = async () => {
      if (closed) return;
      const descriptor = await discoverHostDescriptor(clientHostsDir).catch(() => null);
      if (closed) return;
      if (!descriptor) {
        scheduleReconnect();
        return;
      }

      const controller = new AbortController();
      activeController = controller;
      try {
        const res = await fetchImpl(`http://127.0.0.1:${descriptor.port}/v1/events`, {
          method: "GET",
          redirect: "error",
          headers: {
            authorization: `Bearer ${descriptor.token}`,
            accept: "application/x-ndjson, application/json",
          },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          scheduleReconnect();
          return;
        }
        backoffMs = 1500;
        const reader = res.body.getReader();
        const decoder = new TextDecoder("utf-8");
        let buffer = "";
        try {
          while (!closed) {
            const { value, done } = await reader.read();
            if (done || closed) break;
            buffer += decoder.decode(value, { stream: true });
            let nlIdx = buffer.indexOf("\n");
            while (nlIdx !== -1) {
              const line = buffer.slice(0, nlIdx).trim();
              buffer = buffer.slice(nlIdx + 1);
              if (line) {
                try {
                  const parsed = JSON.parse(line);
                  if (parsed && typeof parsed === "object") {
                    onEvent(parsed);
                  }
                } catch {
                  // 忽略非法行
                }
              }
              nlIdx = buffer.indexOf("\n");
            }
          }
        } finally {
          await reader.cancel().catch(() => undefined);
          reader.releaseLock();
        }
      } catch {
        // 通道断开或宿主重启时自动重连
      } finally {
        if (activeController === controller) activeController = null;
        if (!closed) scheduleReconnect();
      }
    };

    void connectLoop();
    return cleanup;
  }

  /**
   * 提取指定会话的首条用户消息、现有标题与首轮/子智能体元信息，用于高质量且 fail-safe 的标题生成
   */
  async function readSessionContext(threadId) {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    if (!id) throw createCodedError("INVALID_ARGUMENT", "缺少会话 ID。");

    const [readOutcome, turnsOutcome] = await Promise.allSettled([
      request("thread/read", { threadId: id, includeTurns: false }),
      request("thread/turns/list", {
        threadId: id,
        limit: 4,
        sortDirection: "asc",
        itemsView: "full",
      }),
    ]);

    const readRes = readOutcome.status === "fulfilled" ? readOutcome.value : null;
    const turnsRes = turnsOutcome.status === "fulfilled" ? turnsOutcome.value : null;
    const thread = readRes?.thread && typeof readRes.thread === "object" ? readRes.thread : null;
    const threadReadOk = Boolean(thread);
    const turnsReadOk = Boolean(
      turnsRes && (Array.isArray(turnsRes.data) || Array.isArray(turnsRes.turns)),
    );

    const title =
      (typeof thread?.name === "string" && thread.name.trim()) ||
      (typeof thread?.title === "string" && thread.title.trim()) ||
      "";
    const cwd = typeof thread?.cwd === "string" ? thread.cwd : "";
    const preview = typeof thread?.preview === "string" ? thread.preview.trim() : "";
    const titleSource =
      typeof thread?.titleSource === "string" && thread.titleSource.trim()
        ? thread.titleSource.trim()
        : typeof thread?.nameSource === "string" && thread.nameSource.trim()
          ? thread.nameSource.trim()
          : undefined;
    const isSubagent = isSubagentThreadObject(thread);
    const ephemeral = thread?.ephemeral === true;

    const turns = Array.isArray(turnsRes?.data)
      ? turnsRes.data
      : Array.isArray(turnsRes?.turns)
        ? turnsRes.turns
        : [];
    const hasMoreTurns = Boolean(
      turnsRes?.nextCursor || turnsRes?.hasMore === true || turns.length >= 4,
    );

    const snippets = [];
    let firstUserMessage = "";
    let completedAssistantTurns = 0;
    for (const turn of turns) {
      const items = Array.isArray(turn?.items) ? turn.items : [];
      let turnHasAssistant = false;
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        if (item.type === "userMessage") {
          const text = extractMessageText(item);
          if (text) {
            if (!firstUserMessage) firstUserMessage = text.slice(0, 1200);
            if (snippets.length < 3) snippets.push(`User: ${text.slice(0, 1200)}`);
          }
        } else if (item.type === "agentMessage" && !isNonBodyItemPhase(item.phase)) {
          const text = extractMessageText(item);
          if (text) {
            turnHasAssistant = true;
            if (snippets.length < 3) snippets.push(`Assistant: ${text.slice(0, 600)}`);
          }
        }
      }
      if (turnHasAssistant && turn?.status === "completed") {
        completedAssistantTurns += 1;
      }
    }

    const excerpt = snippets.length > 0 ? snippets.join("\n\n") : preview;
    return {
      threadId: id,
      title,
      cwd,
      preview,
      firstUserMessage: firstUserMessage || cleanUserExcerpt(preview).slice(0, 1200),
      excerpt: excerpt.slice(0, 3200),
      ...(titleSource ? { titleSource } : {}),
      ...(isSubagent ? { isSubagent: true } : {}),
      ...(ephemeral ? { ephemeral: true } : {}),
      threadReadOk,
      turnsReadOk,
      turnCount: turns.length,
      completedAssistantTurns,
      hasMoreTurns,
    };
  }

  /**
   * 通过官方 RPC 重命名指定会话
   */
  async function renameSession(threadId, name) {
    const id = typeof threadId === "string" ? threadId.trim() : "";
    const cleanName = String(name ?? "").replace(/\s+/gu, " ").trim().slice(0, 100);
    if (!id || !cleanName) {
      throw createCodedError("INVALID_ARGUMENT", "会话 ID 与新标题不能为空。");
    }
    await request("thread/name/set", { threadId: id, name: cleanName });
    return { threadId: id, name: cleanName };
  }

  /**
   * 复用当前 CodexHost 模型执行一次无残留的轻量文本生成
   */
  async function runCodexHostGeneration({
    modelId,
    task,
    systemPrompt,
    userPrompt,
    safeCwd,
    reasoningEffort,
    timeoutMs = 45_000,
    signal,
    onDelta,
  }) {
    const decoded = decodeCodexHostModelId(modelId);
    if (!decoded) {
      throw createCodedError("INVALID_ARGUMENT", `无效的 CodexHost 模型标识：${modelId}`);
    }

    // 路径 1：官方原生轻量标题生成（无需临时线程管理）
    if (decoded.kind === "native-title") {
      if (task !== "title") {
        throw createCodedError(
          "UNSUPPORTED_TASK",
          "「CodexHost 内置轻量标题模型」仅用于会话标题生成；提交信息、PR、分支或语音整理请选择具体的 CodexHost 模型或自定义 API 模型。",
        );
      }
      const promptPayload = systemPrompt
        ? `${userPrompt}\n\n[Additional title instructions]: ${systemPrompt}`
        : userPrompt;
      const generated = await request(
        "codexhost/thread/title/generate",
        { prompt: promptPayload.slice(0, 2000), cwd: safeCwd || null },
        { timeoutMs, signal },
      );
      const text = typeof generated === "string" ? generated.trim() : "";
      if (!text) {
        throw createCodedError("GENERATION_EMPTY", "CodexHost 内置轻量标题生成未返回有效标题，请改选具体模型或自定义 API。");
      }
      onDelta?.(text);
      return text;
    }

    // 路径 2：使用指定 CodexHost 模型开启一次性 ephemeral 只读会话，带启动阶段取消与迟到清理护栏
    if (signal?.aborted) {
      throw createBridgeAbortError("Request aborted");
    }
    const isOfficial = decoded.harnessId === "codex";
    const baseInstructions = [
      (systemPrompt || "").trim() || "You are a concise text generation assistant.",
      "CRITICAL: Do not call any tools, do not inspect or modify files, and do not run shell commands. Output plain text only.",
    ].join("\n\n");
    const startParams = isOfficial
      ? {
          cwd: safeCwd,
          model: decoded.ref,
          ephemeral: true,
          approvalPolicy: "never",
          permissions: ":read-only",
          runtimeWorkspaceRoots: [],
          baseInstructions,
          developerInstructions: "",
          dynamicTools: [],
          config: {
            "features.apps": false,
            "features.hooks": false,
            "features.plugins": false,
            "features.shell_tool": false,
            "features.multi_agent": false,
            "features.multi_agent_v2": false,
            web_search: "disabled",
            ...(reasoningEffort && reasoningEffort !== "off"
              ? { model_reasoning_effort: reasoningEffort }
              : {}),
          },
        }
      : {
          cwd: safeCwd,
          ephemeral: true,
          model: encodeHarnessRoute({
            harnessId: decoded.harnessId,
            model: decoded.ref,
          }),
        };

    const cleanupEphemeralThread = async (targetThreadId, targetTurnId = "") => {
      if (!targetThreadId) return;
      if (targetTurnId) {
        await safeBounded(
          () => request("turn/interrupt", { threadId: targetThreadId, turnId: targetTurnId }, { timeoutMs: CLEANUP_TIMEOUT_MS }),
          CLEANUP_TIMEOUT_MS,
        );
      }
      await safeBounded(
        () => request("thread/delete", { threadId: targetThreadId }, { timeoutMs: CLEANUP_TIMEOUT_MS }),
        CLEANUP_TIMEOUT_MS,
      );
    };

    const threadStartPromise = request("thread/start", startParams, { timeoutMs: 20_000, signal });
    threadStartPromise.catch(() => undefined);

    let threadId = "";
    try {
      const started = await raceWithAbort(threadStartPromise, signal);
      threadId = typeof started?.thread?.id === "string" ? started.thread.id : "";
      if (!threadId) {
        throw createCodedError("HOST_RPC_ERROR", "无法启动 CodexHost 临时生成会话。");
      }
    } catch (error) {
      // 若在 thread/start 返回前已取消或超时，仍为迟到的临时线程补做有界清理
      void threadStartPromise
        .then(async (lateStarted) => {
          const lateId = typeof lateStarted?.thread?.id === "string" ? lateStarted.thread.id : "";
          if (lateId) await cleanupEphemeralThread(lateId);
        })
        .catch(() => undefined);
      throw error;
    }

    let turnId = "";
    let pendingTurnStart = null;
    const deadline = Date.now() + timeoutMs;
    try {
      if (signal?.aborted) {
        throw createBridgeAbortError("Request aborted");
      }
      const promptText = isOfficial
        ? userPrompt
        : `${systemPrompt ? `${systemPrompt}\n\n` : ""}Do not run any tools or edit any files. Respond with text only.\n\n${userPrompt}`;

      pendingTurnStart = request(
        "turn/start",
        {
          threadId,
          input: [{ type: "text", text: promptText }],
        },
        { timeoutMs: 20_000, signal },
      );
      pendingTurnStart.catch(() => undefined);

      const turnStarted = await raceWithAbort(pendingTurnStart, signal);
      pendingTurnStart = null;
      turnId = typeof turnStarted?.turn?.id === "string" ? turnStarted.turn.id : "";

      let emittedLen = 0;
      let latestText = "";

      while (Date.now() < deadline) {
        if (signal?.aborted) {
          throw createBridgeAbortError("Request aborted");
        }
        await raceWithAbort(
          new Promise((resolve) => {
            const timer = setTimeout(resolve, EPHEMERAL_POLL_MS);
            timer.unref?.();
          }),
          signal,
        );
        const snap = await readSnapshot(threadId, { timeoutMs: 12_000, signal }).catch(() => null);
        if (!snap) continue;

        const turns = Array.isArray(snap?.turnsPage?.data) ? snap.turnsPage.data : [];
        const targetTurn = turnId
          ? turns.find((t) => t?.id === turnId) || turns[0]
          : turns[0];

        if (targetTurn) {
          const text = extractLatestAgentText(targetTurn);
          if (text.length > emittedLen) {
            onDelta?.(text.slice(emittedLen));
            emittedLen = text.length;
          }
          latestText = text;

          const status = targetTurn.status;
          const finished =
            status === "completed" ||
            status === "failed" ||
            status === "interrupted" ||
            status === "cancelled" ||
            (snap.activeTurnId === null && emittedLen > 0);
          if (finished) {
            if (status === "failed" && !latestText) {
              throw createCodedError("PROVIDER_ERROR", "CodexHost 模型生成失败。");
            }
            if ((status === "interrupted" || status === "cancelled") && signal?.aborted) {
              throw createBridgeAbortError("Request aborted");
            }
            return latestText;
          }
        }
      }

      if (latestText) return latestText;
      throw createCodedError("TIMEOUT", "CodexHost 模型生成超时。");
    } finally {
      if (pendingTurnStart && !turnId) {
        // 若在 turn/start 返回前取消，为迟到返回的 turnId 补发有界中断与线程清理
        const lateTurnPromise = pendingTurnStart;
        void lateTurnPromise
          .then(async (lateRes) => {
            const lateTurnId = typeof lateRes?.turn?.id === "string" ? lateRes.turn.id : "";
            await cleanupEphemeralThread(threadId, lateTurnId);
          })
          .catch(() => undefined);
      }
      await cleanupEphemeralThread(threadId, turnId);
    }
  }

  /**
   * 调用 CodexHost 原生标题生成（codexhost/thread/title/generate），不可用时按原生首句截断兜底
   * 绝不走自定义 API 或用户自定义标题提示词
   */
  async function generateNativeTitle({ prompt, cwd = "", timeoutMs = 20_000, signal } = {}) {
    const cleanPrompt = cleanUserExcerpt(prompt).slice(0, 2000);
    if (!cleanPrompt) {
      throw createCodedError("INVALID_ARGUMENT", "当前会话暂无可用于原生生成标题的首句内容。");
    }
    let generated = null;
    try {
      const res = await request(
        "codexhost/thread/title/generate",
        { prompt: cleanPrompt, cwd: cwd || null },
        { timeoutMs, signal },
      );
      if (typeof res === "string" && res.trim()) {
        generated = res.trim().slice(0, 100);
      }
    } catch {
      generated = null;
    }
    if (generated) {
      return { title: generated, source: "native-generated" };
    }
    const chars = Array.from(cleanPrompt.replace(/\s+/gu, " ").trim());
    const fallback = chars.length > 60 ? `${chars.slice(0, 60).join("")}…` : chars.join("");
    return { title: fallback, source: "native-fallback" };
  }

  return {
    request,
    readSnapshot,
    isConnected,
    inspectModels,
    listSessionsAndWorkspaces,
    readCatalogThreads,
    subscribeEvents,
    readSessionContext,
    renameSession,
    generateNativeTitle,
    runCodexHostGeneration,
  };
}

function cleanUserExcerpt(raw) {
  let text = String(raw ?? "").trim();
  if (!text) return "";
  // 剥离 CodexHost 系统注入块与冗长附件路径列表，提取用户真实请求正文
  text = text.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gu, "").trim();
  const reqMarker = /(?:^|\n)##\s*My request:\s*\n/u.exec(text);
  if (reqMarker) {
    text = text.slice(reqMarker.index + reqMarker[0].length).trim();
  }
  return text.replace(/\n{3,}/gu, "\n\n").trim();
}

function extractMessageText(item) {
  let raw = "";
  if (typeof item.text === "string" && item.text.trim()) {
    raw = item.text.trim();
  } else {
    const content = Array.isArray(item.content) ? item.content : Array.isArray(item.input) ? item.input : [];
    raw = content
      .map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();
  }
  return item.type === "userMessage" ? cleanUserExcerpt(raw) : raw;
}

function extractLatestAgentText(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  const parts = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "agentMessage" && !isNonBodyItemPhase(item.phase)) {
      const t = extractMessageText(item);
      if (t) parts.push(t);
    }
  }
  return parts.join("\n\n");
}
