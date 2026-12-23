/**
 * 文本生成器插件端到端单元测试与集成测试（使用 Node 内置 node:test，零外部依赖）
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";
import { activate, cleanJson } from "../backend/index.mjs";
import { AutoTitleWatcher } from "../backend/auto-title.mjs";
import { inspectGitRepository } from "../backend/git.mjs";
import { buildGenerationPrompts, sanitizeGeneratedTitle } from "../backend/prompts.mjs";
import { fetchProviderModels, streamCustomProviderCompletion } from "../backend/providers.mjs";
import {
  createCodexHostBridge,
  decodeCodexHostModelId,
  encodeCodexHostModelId,
  encodeHarnessRoute,
} from "../backend/codexhost-bridge.mjs";
import { readSessionTitlePrefs } from "../backend/store.mjs";
import { invokeBackend, sanitizeJsonValue, unwrapBackendResult } from "../shared/client.mjs";
import { computeStreamDisplay } from "../shared/stream-buffer.mjs";
import {
  CODEXHOST_AUTO_TITLE_MODEL_ID,
  CODEXHOST_PROVIDER_ID,
  evaluateSlotStatuses,
  evaluateTargetAvailability,
  formatEndpointSubtitle,
  hasUrlOriginChanged,
  isTargetCompatibleWithSlot,
  needsAutoTitle,
  normalizeSettings,
  providerMonogram,
  resolveSessionTitleOrigin,
  resolveSessionTitlePolicy,
} from "../shared/contract.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("manifest.json 符合 CodexHost manifestVersion: 2 基本契约", async () => {
  const raw = JSON.parse(await readFile(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(raw.manifestVersion, 2);
  assert.equal(raw.version, "1.1.0");
  assert.equal(raw.id, "better-text-generator");
  assert.equal(raw.name["zh-CN"], "更好的文本生成器");
  assert.equal(raw.name.en, "Better Text Generator");
  assert.match(raw.id, /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/u);
  assert.ok(raw.name.en && raw.name["zh-CN"]);
  assert.ok(raw.description.en && raw.description["zh-CN"]);
  assert.ok(raw.details.en && raw.details["zh-CN"]);
  assert.ok(Array.isArray(raw.categories) && raw.categories.length >= 1);
  assert.equal(raw.page.entry, "page/index.mjs");
  assert.equal(raw.widget.entry, "widget/index.mjs");
  assert.equal(raw.desktop.script, "desktop/index.js");
  assert.equal(raw.web.entry, "web/index.mjs");
  assert.equal(raw.backend.entry, "backend/index.mjs");
  assert.equal(raw.slots, undefined);
  const wbSchema = (raw.settingsSchema || []).find((f) => f.key === "workbenchEnabled");
  assert.ok(wbSchema, "settingsSchema should declare workbenchEnabled");
  assert.equal(wbSchema.default, false);

  // 校验 desktop/index.js 经典脚本无语法错误
  const desktopSrc = await readFile(path.join(ROOT, "desktop/index.js"), "utf8");
  new vm.Script(desktopSrc, { filename: "desktop/index.js" });
});

test("sanitizeJsonValue 与 invokeBackend 严格通过 jsonValueSchema 规则（杜绝 Invalid JSON value）", async () => {
  function assertStrictJson(value, trail = "params") {
    if (value === null || typeof value === "string" || typeof value === "boolean") return;
    if (typeof value === "number") {
      assert.ok(Number.isFinite(value), `${trail} must be finite`);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item, i) => assertStrictJson(item, `${trail}[${i}]`));
      return;
    }
    assert.equal(typeof value, "object", `${trail} must be JSON object`);
    for (const [k, v] of Object.entries(value)) {
      assert.notEqual(v, undefined, `${trail}.${k} must not be undefined`);
      assertStrictJson(v, `${trail}.${k}`);
    }
  }

  let captured = null;
  const mockApi = {
    backend: {
      async invoke(method, params) {
        assertStrictJson(params);
        captured = { method, params };
        return { ok: true };
      },
    },
  };

  await invokeBackend(mockApi, "provider.save", {
    id: undefined,
    baseUrl: "http://localhost:11434/v1",
    timeout: Number.NaN,
    nested: { a: undefined, b: "ok", arr: [1, undefined, Number.POSITIVE_INFINITY] },
  });
  assert.equal("id" in captured.params, false);
  assert.equal(captured.params.timeout, null);
  assert.deepEqual(captured.params.nested, { b: "ok", arr: [1, null, null] });
  assert.deepEqual(sanitizeJsonValue(undefined), null);
});

test("resolveSessionTitlePolicy 正确解析总开关、单会话覆盖与首次生成后自动隐藏", () => {
  const manualSettings = normalizeSettings({
    titleGenerationMode: "manual",
    showInlineControls: true,
    hideAfterFirstTitle: true,
  });
  // 默认未生成：显示行前按钮
  assert.equal(resolveSessionTitlePolicy(manualSettings, null).showRowButton, true);
  // 首次生成后：自动隐藏行前按钮，仍保持 AI 启用
  const afterFirst = resolveSessionTitlePolicy(manualSettings, { generatedOnce: true, hidden: true });
  assert.equal(afterFirst.showRowButton, false);
  assert.equal(afterFirst.aiEnabled, true);
  // 单会话切换原生：关闭 AI 并隐藏行前按钮
  const overriddenNative = resolveSessionTitlePolicy(manualSettings, { mode: "native" });
  assert.equal(overriddenNative.aiEnabled, false);
  assert.equal(overriddenNative.showRowButton, false);

  // 全局原生但单会话单独开启 AI：该会话显示行前按钮
  const globalNative = normalizeSettings({ titleGenerationMode: "native", showInlineControls: true });
  assert.equal(resolveSessionTitlePolicy(globalNative, null).showRowButton, false);
  assert.equal(resolveSessionTitlePolicy(globalNative, { mode: "ai" }).showRowButton, true);

  // 未配置或提供方异常（targetAvailable: false）时，绝不在行前常驻 ✦
  assert.equal(
    resolveSessionTitlePolicy(manualSettings, null, { targetAvailable: false, currentTitle: "新会话" }).showRowButton,
    false,
  );
  assert.equal(
    resolveSessionTitlePolicy(globalNative, { mode: "ai" }, { targetAvailable: false }).showRowButton,
    false,
  );

  // 启用 hideAfterFirstTitle 时，原生/未标记的已有标题不再被误当成已由 AI 生成，仍保留行内 ✦ 按钮
  assert.equal(needsAutoTitle("迁移插件与角色并排除风险文件"), false);
  assert.equal(needsAutoTitle("新会话"), true);
  assert.equal(
    needsAutoTitle(
      "这是一个特别特别特别长的首句自动截断兜底会话标题示例，用于模拟宿主未生成摘要时直接截取前六十个字符并以省略号结尾的情况…",
    ),
    true,
  );
  const nativeExistingPolicy = resolveSessionTitlePolicy(manualSettings, null, {
    targetAvailable: true,
    currentTitle: "迁移插件与角色并排除风险文件",
  });
  assert.equal(nativeExistingPolicy.showRowButton, true);
  assert.equal(nativeExistingPolicy.rowBadge, null);
  assert.equal(nativeExistingPolicy.titleOrigin, "unknown");

  // AI 生成后的会话：自动隐藏一键按钮并展示紫色 AI 来源徽标
  const aiGeneratedPolicy = resolveSessionTitlePolicy(
    manualSettings,
    { mode: "ai", generatedOnce: true, hidden: true, aiTitle: "修复重连异常" },
    { targetAvailable: true, currentTitle: "修复重连异常" },
  );
  assert.equal(aiGeneratedPolicy.showRowButton, false);
  assert.equal(aiGeneratedPolicy.titleOrigin, "ai");
  assert.equal(aiGeneratedPolicy.rowBadge, "ai");

  // 曾由 AI 命名，但用户手动改写标题：推导为 manual，锁定隐藏生成按钮并显示琥珀色 ✎ 徽标
  const manualAfterAiPolicy = resolveSessionTitlePolicy(
    manualSettings,
    { mode: "ai", generatedOnce: true, hidden: true, aiTitle: "修复重连异常", nativeTitle: "原首句" },
    { targetAvailable: true, currentTitle: "我手动改过的名字" },
  );
  assert.equal(manualAfterAiPolicy.titleOrigin, "manual");
  assert.equal(manualAfterAiPolicy.isManualProtected, true);
  assert.equal(manualAfterAiPolicy.showRowButton, false);
  assert.equal(manualAfterAiPolicy.rowBadge, "manual");

  // 显式 manualTitle 锁定：即便关闭 hideAfterFirstTitle 也禁止显示行内一键覆盖按钮，保留琥珀徽标
  const alwaysShow = normalizeSettings({
    titleGenerationMode: "auto-first",
    showInlineControls: true,
    hideAfterFirstTitle: false,
  });
  const lockedPolicy = resolveSessionTitlePolicy(
    alwaysShow,
    { manualTitle: "固定手工标题" },
    { targetAvailable: true, currentTitle: "固定手工标题" },
  );
  assert.equal(lockedPolicy.isManualProtected, true);
  assert.equal(lockedPolicy.showRowButton, false);
  assert.equal(lockedPolicy.rowBadge, "manual");

  // 关闭 showInlineControls 时同时隐藏按钮和来源徽标
  const hiddenInline = normalizeSettings({ showInlineControls: false });
  assert.equal(
    resolveSessionTitlePolicy(hiddenInline, { manualTitle: "固定手工标题" }, { currentTitle: "固定手工标题" })
      .rowBadge,
    null,
  );
  assert.equal(
    resolveSessionTitleOrigin({ manualTitle: "手工标题" }, { currentTitle: "手工标题" }),
    "manual",
  );
});

test("后端业务错误内联返回 __btgError 并被 invokeBackend 解包为可读错误（含 HTTP 401 自动置错）", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tg-err-test-"));
  const dataDir = path.join(tmpDir, "ext-data");
  let rejectWith401 = false;
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "gpt-6-luna" }] }));
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      if (rejectWith401) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "测试标题" } }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  const handlers = new Map();
  let storedSettings = {};
  const ctx = {
    extensionId: "better-text-generator",
    extensionDir: ROOT,
    dataDir,
    async readSettings() {
      return storedSettings;
    },
    async writeSettings(values) {
      storedSettings = structuredClone(values);
      return storedSettings;
    },
    handle(method, fn) {
      handlers.set(method, fn);
    },
  };
  const mockBridge = {
    async inspectModels() {
      return { connected: false, harnesses: [], models: [] };
    },
    async listSessionsAndWorkspaces() {
      return { sessions: [], workspaces: [] };
    },
    async readSessionContext(threadId) {
      return { threadId, title: "", cwd: "", firstUserMessage: "排查登录报错", excerpt: "User: 排查登录报错" };
    },
    async renameSession(threadId, name) {
      return { threadId, name };
    },
    async generateNativeTitle() {
      return { title: "原生标题", source: "native-generated" };
    },
    async runCodexHostGeneration() {
      return "标题";
    },
  };
  const mockApi = {
    backend: {
      async invoke(method, params) {
        return handlers.get(method)(params);
      },
    },
  };

  const dispose = await activate(ctx, { bridge: mockBridge });
  try {
    // 1. 未配置模型时，sessionPrefs.list 返回 titleTargetAvailable=false
    const initPrefs = await invokeBackend(mockApi, "sessionPrefs.list", {});
    assert.equal(initPrefs.titleTargetAvailable, false);

    // 2. 未配置模型直接点击生成：后端返回 __btgError 而不是抛未捕获异常，前端解包为可读中文错误
    const rawUnconfigured = await handlers.get("session.generateTitleNow")({
      threadId: "thr_x",
      fallbackText: "帮我排查登录问题",
    });
    assert.equal(rawUnconfigured.__btgError, true);
    assert.equal(rawUnconfigured.code, "NO_MODEL_CONFIGURED");
    assert.match(rawUnconfigured.message, /尚未为该任务配置模型/u);
    assert.throws(() => unwrapBackendResult(rawUnconfigured), /尚未为该任务配置模型/u);

    // 3. 保存无密钥提供方并路由给标题，随后上游返回 HTTP 401：自动标记提供方异常并将 titleTargetAvailable 置 false
    const saved = await invokeBackend(mockApi, "provider.save", {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      name: "本地中转",
      protocol: "openai-chat",
    });
    await invokeBackend(mockApi, "settings.save", {
      routing: { title: { providerId: saved.provider.id, modelId: "gpt-6-luna" } },
    });
    const readyPrefs = await invokeBackend(mockApi, "sessionPrefs.list", {});
    assert.equal(readyPrefs.titleTargetAvailable, true);

    rejectWith401 = true;
    await assert.rejects(
      () => invokeBackend(mockApi, "session.generateTitleNow", { threadId: "thr_x", fallbackText: "测试" }),
      (err) => err.code === "AUTH_ERROR" && /API 认证失败/u.test(err.message) && /尚未保存 API 密钥/u.test(err.message),
    );
    const after401 = await invokeBackend(mockApi, "sessionPrefs.list", {});
    assert.equal(after401.titleTargetAvailable, false);
    assert.equal(after401.titleTargetReason, "error");
  } finally {
    await dispose();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("stream-buffer 严格支持段落与围栏代码块完成后立即显示", () => {
  // 1. 段落尚未出现双换行时不刷出
  let r = computeStreamDisplay("第一段正在生成", false, "paragraph");
  assert.equal(r.visibleText, "");
  assert.equal(r.bufferedChars, "第一段正在生成".length);

  // 2. 第一段双换行闭合后立即刷出第一段，第二段继续缓冲
  r = computeStreamDisplay("第一段完成。\n\n第二段未完", false, "paragraph");
  assert.equal(r.visibleText, "第一段完成。\n\n");
  assert.equal(r.bufferedChars, "第二段未完".length);

  // 3. 围栏代码块未闭合时保持缓冲并标记 inCodeBlock
  const openCode = "说明：\n\n```js\nconsole.log(1);\n";
  r = computeStreamDisplay(openCode, false, "paragraph");
  assert.equal(r.visibleText, "说明：\n\n");
  assert.equal(r.inCodeBlock, true);

  // 4. 代码块闭合后立即整块刷出
  const closedCode = "说明：\n\n```js\nconsole.log(1);\n```\n后续";
  r = computeStreamDisplay(closedCode, false, "paragraph");
  assert.equal(r.visibleText, "说明：\n\n```js\nconsole.log(1);\n```\n");
  assert.equal(r.inCodeBlock, false);

  // 5. done=true 全部刷出
  r = computeStreamDisplay(closedCode, true, "paragraph");
  assert.equal(r.visibleText, closedCode);
  assert.equal(r.bufferedChars, 0);

  // 6. token 与 complete 模式
  assert.equal(computeStreamDisplay("abc", false, "token").visibleText, "abc");
  assert.equal(computeStreamDisplay("abc", false, "complete").visibleText, "");
  assert.equal(computeStreamDisplay("abc", true, "complete").visibleText, "abc");
});

test("shared helpers 正确格式化端点、徽标、CodexHost 路由与提示词", () => {
  assert.equal(formatEndpointSubtitle("http://localhost:11434/v1/"), "localhost:11434/v1");
  assert.equal(providerMonogram("本地模型", ""), "本地");
  assert.equal(providerMonogram("OpenAI Relay", ""), "OR");

  const encoded = encodeCodexHostModelId("codex", { id: "gpt-5.4-mini", serviceTier: "priority" });
  assert.deepEqual(decodeCodexHostModelId(encoded), {
    kind: "harness-model",
    harnessId: "codex",
    ref: { id: "gpt-5.4-mini", serviceTier: "priority" },
  });
  assert.ok(encodeHarnessRoute({ harnessId: "claude-code", model: { id: "sonnet" } }).startsWith("codexhost/plugin-v1@"));

  const built = buildGenerationPrompts({
    task: "title",
    input: "帮我排查为什么 websocket 断连后没有重连",
    settings: { titleInstructions: "必须以【排查】开头" },
  });
  assert.match(built.systemPrompt, /必须以【排查】开头/u);
  assert.equal(sanitizeGeneratedTitle('标题: "修复 WebSocket 重连异常"\n第二行'), "修复 WebSocket 重连异常");
});

test("backend 完整端到端流程：保存提供方、0600 凭据隔离、SSE 流式生成、CodexHost 模型与 Git 检查", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tg-ext-test-"));
  const repoDir = path.join(tmpDir, "sample-repo");
  const dataDir = path.join(tmpDir, "ext-data");

  // 初始化临时 Git 仓库
  execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  await writeFile(path.join(repoDir, "app.js"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "app.js"], { cwd: repoDir });
  execFileSync("git", ["commit", "-m", "chore: init"], { cwd: repoDir });
  await writeFile(path.join(repoDir, "app.js"), "export const v = 2;\nexport function add(a, b) { return a + b; }\n", "utf8");
  execFileSync("git", ["add", "app.js"], { cwd: repoDir });

  // 启动本地 Mock OpenAI 兼容 SSE 服务器
  let lastAuthHeader = "";
  let lastRequestBody = null;
  const server = http.createServer(async (req, res) => {
    lastAuthHeader = req.headers.authorization || "";
    if (req.method === "GET" && req.url === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          data: [{ id: "gpt-4o-mini" }, { id: "deepseek-chat" }, { id: "local-small" }],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      lastRequestBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));

      res.writeHead(200, { "content-type": "text/event-stream" });
      const pieces =
        lastRequestBody.messages?.[0]?.content?.includes("Git commit")
          ? ["feat(math): ", "add add() helper\n\n", "- bump version to 2"]
          : ["修复 ", "WebSocket 自动重连"];
      for (const piece of pieces) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  let storedSettings = {};
  const handlers = new Map();
  let renamedRecord = null;
  const mockBridge = {
    async inspectModels() {
      return {
        connected: true,
        harnesses: [{ id: "codex", name: "Codex", modelCount: 1 }],
        models: [
          { id: CODEXHOST_AUTO_TITLE_MODEL_ID, label: "CodexHost 内置轻量标题模型", harnessId: "codex", harnessName: "Codex", kind: "native-title" },
          { id: "codex::gpt-5.4-mini", label: "Codex · GPT-5.4 Mini", harnessId: "codex", harnessName: "Codex", kind: "harness-model" },
        ],
      };
    },
    async listSessionsAndWorkspaces() {
      return {
        sessions: [{ threadId: "thr_1", title: "", preview: "怎么排查 ws 断连", cwd: repoDir, state: "idle", updatedAt: Date.now() }],
        workspaces: [repoDir],
      };
    },
    async readSessionContext(threadId) {
      return {
        threadId,
        title: threadId === "thr_2" ? "原生首句标题" : "",
        cwd: repoDir,
        firstUserMessage: "怎么排查 ws 断连问题",
        excerpt: "User: 怎么排查 ws 断连问题",
      };
    },
    async renameSession(threadId, name) {
      renamedRecord = { threadId, name };
      return renamedRecord;
    },
    async generateNativeTitle() {
      return { title: "CodexHost 原生生成标题", source: "native-generated" };
    },
    async runCodexHostGeneration({ onDelta }) {
      const text = "排查 WebSocket 断连";
      onDelta?.(text);
      return text;
    },
  };

  const manifestRaw = JSON.parse(await readFile(path.join(ROOT, "manifest.json"), "utf8"));
  const allowedSettingKeys = new Set((manifestRaw.settingsSchema || []).map((f) => f.key));
  const ctx = {
    extensionId: "better-text-generator",
    extensionDir: ROOT,
    dataDir,
    async readSettings() {
      return storedSettings;
    },
    async writeSettings(values) {
      // 模拟 CodexHost 宿主 host-extension-settings.ts 严格白名单校验
      for (const k of Object.keys(values)) {
        assert.ok(allowedSettingKeys.has(k), `Unknown extension setting: ${k}`);
      }
      storedSettings = structuredClone(values);
      return storedSettings;
    },
    handle(method, fn) {
      handlers.set(method, fn);
    },
  };

  const dispose = await activate(ctx, { bridge: mockBridge });

  try {
    // 1. 保存本地自定义提供方并自动拉取 /models
    const saved = await handlers.get("provider.save")({
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-dummy-key-9876543210",
      name: "本地模型",
      protocol: "openai-chat",
    });
    assert.equal(saved.ok, true);
    assert.equal(saved.provider.name, "本地模型");
    assert.equal(saved.provider.hasApiKey, true);
    assert.equal(saved.provider.apiKey, undefined);
    assert.deepEqual(saved.models, ["deepseek-chat", "gpt-4o-mini", "local-small"]);
    assert.equal(lastAuthHeader, "Bearer test-dummy-key-9876543210");

    // 校验凭据文件权限为 0600 且未写入 settings.json
    const credStat = await stat(path.join(dataDir, "provider-credentials.json"));
    assert.equal(credStat.mode & 0o777, 0o600);
    assert.equal(JSON.stringify(storedSettings).includes("test-dummy-key"), false);

    // 2. 配置槽位路由、会话标题说明与流式模式
    const settingsRes = await handlers.get("settings.save")({
      routing: {
        title: { providerId: saved.provider.id, modelId: "gpt-4o-mini", displayLabel: "gpt-4o-mini" },
        vcs: { providerId: saved.provider.id, modelId: "deepseek-chat", displayLabel: "deepseek-chat" },
        voice: null,
      },
      titleInstructions: "尽量不超过 12 个字",
      streamMode: "paragraph",
    });
    assert.equal(settingsRes.settings.titleInstructions, "尽量不超过 12 个字");
    assert.equal(settingsRes.settings.routing.voice, null);

    // 3. 校验可用性评估
    const state = await handlers.get("state.load")({});
    const avail = evaluateTargetAvailability(state.settings.routing.title, state.providers, state.codexHost);
    assert.equal(avail.available, true);
    assert.equal(avail.shortBadge, "本地");

    // 4. 真实 SSE 流式生成会话标题并重命名
    const startedTitle = await handlers.get("generate.start")({
      task: "title",
      threadId: "thr_1",
      locale: "zh-CN",
    });
    let finalTitle = "";
    for (let i = 0; i < 40; i++) {
      const poll = await handlers.get("generate.poll")({ jobId: startedTitle.jobId, cursor: 0 });
      if (poll.status === "done") {
        finalTitle = poll.delta;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(finalTitle, "修复 WebSocket 自动重连");
    assert.match(lastRequestBody.messages[0].content, /尽量不超过 12 个字/u);

    await handlers.get("session.rename")({ threadId: "thr_1", title: finalTitle });
    assert.deepEqual(renamedRecord, { threadId: "thr_1", name: "修复 WebSocket 自动重连" });

    // 4b. 验证单会话偏好持久化、一键首次生成标题（快照原生标题）、切回原生自动还原原标题、切回 AI 自动恢复 AI 标题及原生生成接口
    const prefSet = await handlers.get("sessionPrefs.set")({ threadId: "thr_2", mode: "ai", hidden: false });
    assert.equal(prefSet.pref.mode, "ai");
    const genNow = await handlers.get("session.generateTitleNow")({ threadId: "thr_2", locale: "zh-CN" });
    assert.equal(genNow.title, "修复 WebSocket 自动重连");
    assert.equal(genNow.source, "ai");
    assert.equal(genNow.modelLabel, "gpt-4o-mini");
    assert.equal(genNow.pref.generatedOnce, true);
    assert.equal(genNow.pref.hidden, true);
    assert.equal(genNow.pref.nativeTitle, "原生首句标题");
    assert.equal(genNow.pref.aiTitle, "修复 WebSocket 自动重连");
    const prefList = await handlers.get("sessionPrefs.list")({});
    assert.equal(prefList.sessions.thr_2.generatedOnce, true);

    // 切换为原生（applyTitle: true）：立即还原原生原标题
    const toNative = await handlers.get("sessionPrefs.set")({
      threadId: "thr_2",
      mode: "native",
      hidden: true,
      applyTitle: true,
    });
    assert.equal(toNative.pref.mode, "native");
    assert.equal(toNative.appliedTitle, "原生首句标题");
    assert.deepEqual(renamedRecord, { threadId: "thr_2", name: "原生首句标题" });
    assert.equal(resolveSessionTitlePolicy(settingsRes.settings, toNative.pref).aiEnabled, false);

    // 在原生模式下调用「用原生方式生成标题」：走 CodexHost 原生标题生成（不走自定义 AI）
    const nativeGen = await handlers.get("session.generateNativeTitleNow")({ threadId: "thr_2" });
    assert.equal(nativeGen.title, "CodexHost 原生生成标题");
    assert.equal(nativeGen.pref.nativeTitle, "CodexHost 原生生成标题");
    assert.deepEqual(renamedRecord, { threadId: "thr_2", name: "CodexHost 原生生成标题" });

    // 切回 AI（applyTitle: true，重置 generatedOnce=false, hidden=false）：恢复行前按键并还原 AI 标题
    const backToAi = await handlers.get("sessionPrefs.set")({
      threadId: "thr_2",
      mode: "ai",
      generatedOnce: false,
      hidden: false,
      applyTitle: true,
    });
    assert.equal(backToAi.pref.mode, "ai");
    assert.equal(backToAi.pref.generatedOnce, false);
    assert.equal(backToAi.pref.hidden, false);
    assert.equal(backToAi.appliedTitle, "修复 WebSocket 自动重连");
    assert.deepEqual(renamedRecord, { threadId: "thr_2", name: "修复 WebSocket 自动重连" });
    const policyAfterReenable = resolveSessionTitlePolicy(settingsRes.settings, backToAi.pref);
    assert.equal(policyAfterReenable.aiEnabled, true);
    assert.equal(policyAfterReenable.showRowButton, true);

    // 验证旧版 settings.json 存在未声明字段（如 autoTitleEnabled）时，settings.save 会将其清理并持久化 9 个标准键
    storedSettings = { autoTitleEnabled: false, streamMode: "paragraph" };
    await handlers.get("settings.save")({ titleInstructions: "保持简洁" });
    assert.equal("autoTitleEnabled" in storedSettings, false);
    assert.equal(storedSettings.titleGenerationMode, "manual");
    await handlers.get("settings.save")({ titleGenerationMode: "auto-first" });
    assert.equal(storedSettings.titleGenerationMode, "auto-first");
    assert.equal(storedSettings.workbenchEnabled, false);
    const wbOn = await handlers.get("settings.save")({ workbenchEnabled: true });
    assert.equal(wbOn.settings.workbenchEnabled, true);
    assert.equal(storedSettings.workbenchEnabled, true);
    const wbOff = await handlers.get("settings.save")({ workbenchEnabled: false });
    assert.equal(wbOff.settings.workbenchEnabled, false);
    assert.equal(storedSettings.workbenchEnabled, false);

    // 5. Git 检查 + 提交信息流式生成
    const gitSummary = await inspectGitRepository(repoDir, { scope: "staged" });
    assert.equal(gitSummary.branch, "main");
    assert.equal(gitSummary.stagedCount, 1);
    assert.match(gitSummary.diff, /function add/u);

    const startedCommit = await handlers.get("generate.start")({
      task: "commit",
      repoPath: repoDir,
      gitScope: "staged",
    });
    let commitText = "";
    for (let i = 0; i < 40; i++) {
      const poll = await handlers.get("generate.poll")({ jobId: startedCommit.jobId, cursor: 0 });
      if (poll.status === "done") {
        commitText = poll.delta;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.match(commitText, /feat\(math\): add add\(\) helper/u);

    // 6. 切换到 CodexHost 当前模型执行生成
    await handlers.get("settings.save")({
      routing: {
        title: { providerId: CODEXHOST_PROVIDER_ID, modelId: CODEXHOST_AUTO_TITLE_MODEL_ID },
      },
    });
    const startedCh = await handlers.get("generate.start")({
      task: "title",
      input: "帮我排查 ws 断连",
    });
    let chTitle = "";
    for (let i = 0; i < 40; i++) {
      const poll = await handlers.get("generate.poll")({ jobId: startedCh.jobId, cursor: 0 });
      if (poll.status === "done") {
        chTitle = poll.delta;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(chTitle, "排查 WebSocket 断连");

    // 7. 删除提供方同时移除凭据文件
    await handlers.get("provider.delete")({ id: saved.provider.id });
    const afterDelete = await handlers.get("state.load")({});
    assert.equal(afterDelete.providers.length, 0);
    assert.equal(cleanJson({ a: 1, b: undefined, c: Number.NaN }).b, undefined);
    assert.equal(cleanJson({ a: 1, b: undefined, c: Number.NaN }).c, null);
  } finally {
    await dispose();
    await new Promise((resolve) => server.close(resolve));
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Origin 变更自动解绑旧 API Key，显式 confirmReuseApiKey 或同 Origin 路径修改保留凭据", async () => {
  assert.equal(hasUrlOriginChanged("https://api.a.com/v1", "https://api.a.com/v2"), false);
  assert.equal(hasUrlOriginChanged("https://api.a.com:443/v1", "https://api.a.com/v1"), false);
  assert.equal(hasUrlOriginChanged("https://api.a.com/v1", "https://api.b.com/v1"), true);
  assert.equal(hasUrlOriginChanged("http://127.0.0.1:11434/v1", "http://127.0.0.1:11435/v1"), true);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tg-origin-test-"));
  const dataDir = path.join(tmpDir, "ext-data");
  const handlers = new Map();
  let storedSettings = {};
  const ctx = {
    extensionId: "better-text-generator",
    extensionDir: ROOT,
    dataDir,
    async readSettings() {
      return storedSettings;
    },
    async writeSettings(values) {
      storedSettings = structuredClone(values);
      return storedSettings;
    },
    handle(method, fn) {
      handlers.set(method, fn);
    },
  };
  const noopBridge = {
    async inspectModels() {
      return { connected: false, harnesses: [], models: [] };
    },
    async listSessionsAndWorkspaces() {
      return { sessions: [], workspaces: [] };
    },
    async readCatalogThreads() {
      return { ok: true, threads: [] };
    },
    async readSessionContext(threadId) {
      return { threadId, title: "", excerpt: "", threadReadOk: true, turnsReadOk: true, turnCount: 0 };
    },
    async renameSession(threadId, name) {
      return { threadId, name };
    },
    async runCodexHostGeneration() {
      return "";
    },
  };

  const dispose = await activate(ctx, { bridge: noopBridge });
  try {
    const created = await handlers.get("provider.save")({
      baseUrl: "https://api.example-a.test/v1",
      protocol: "openai-chat",
      apiKey: "sk-secret-origin-123456",
      name: "OriginTest",
      testConnection: false,
    });
    assert.equal(created.provider.hasApiKey, true);
    assert.equal(created.apiKeyClearedDueToOriginChange, false);

    // 同 Origin 修改路径：保留旧密钥
    const sameOrigin = await handlers.get("provider.save")({
      id: created.provider.id,
      baseUrl: "https://api.example-a.test/v2",
      protocol: "openai-chat",
      name: "OriginTest",
      testConnection: false,
    });
    assert.equal(sameOrigin.provider.hasApiKey, true);
    assert.equal(sameOrigin.apiKeyClearedDueToOriginChange, false);

    // 跨 Origin 修改域名且未确认复用：自动解绑旧密钥
    const changedUnconfirmed = await handlers.get("provider.save")({
      id: created.provider.id,
      baseUrl: "https://evil.example-b.test/v1",
      protocol: "openai-chat",
      name: "OriginTest",
      testConnection: false,
    });
    assert.equal(changedUnconfirmed.provider.hasApiKey, false);
    assert.equal(changedUnconfirmed.apiKeyClearedDueToOriginChange, true);

    // 重新写入密钥后，跨 Origin 且显式 confirmReuseApiKey: true：允许复用
    await handlers.get("provider.save")({
      id: created.provider.id,
      baseUrl: "https://api.example-a.test/v1",
      protocol: "openai-chat",
      apiKey: "sk-secret-origin-654321",
      name: "OriginTest",
      testConnection: false,
    });
    const changedConfirmed = await handlers.get("provider.save")({
      id: created.provider.id,
      baseUrl: "https://api.trusted-c.test/v1",
      protocol: "openai-chat",
      confirmReuseApiKey: true,
      name: "OriginTest",
      testConnection: false,
    });
    assert.equal(changedConfirmed.provider.hasApiKey, true);
    assert.equal(changedConfirmed.apiKeyClearedDueToOriginChange, false);
  } finally {
    await dispose();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Gemini 原生协议、SSE 完整性截断校验与思考块过滤", async () => {
  let receivedGoogKey = "";
  let openAiMode = "ok-with-thinking";
  let geminiMode = "ok-with-thought";
  let anthropicMode = "premature";

  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1beta/models") {
      receivedGoogKey = req.headers["x-goog-api-key"] || "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          models: [{ name: "models/gemini-2.5-flash" }, { name: "models/gemini-2.5-pro" }],
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url?.startsWith("/v1beta/models/gemini-2.5-flash:streamGenerateContent")) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (geminiMode === "ok-with-thought") {
        res.write(
          `data: ${JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    { text: "内部思考内容不应输出", thought: true },
                    { text: "精炼的 " },
                  ],
                },
              },
            ],
          })}\n\n`,
        );
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: "Gemini 标题" }] }, finishReason: "STOP" }],
          })}\n\n`,
        );
      } else {
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { parts: [{ text: "半截输出" }] } }],
          })}\n\n`,
        );
      }
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/v1/chat/completions") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (openAiMode === "ok-with-thinking") {
        res.write(
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  content: [
                    { type: "reasoning", text: "隐藏推理过程" },
                    { type: "text", text: "最终正文" },
                  ],
                },
                finish_reason: "stop",
              },
            ],
          })}\n\n`,
        );
      } else if (openAiMode === "premature") {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "半截" } }] })}\n\n`);
      } else if (openAiMode === "truncated-json") {
        res.write('data: {"choices":[{"delta":{"content":"broken"}\n\n');
      }
      res.end();
      return;
    }
    if (req.method === "POST" && req.url === "/v1/messages") {
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (anthropicMode === "premature") {
        res.write(
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            delta: { type: "text_delta", text: "未完成" },
          })}\n\n`,
        );
      }
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    // 1. Gemini /v1beta/models 自动去除 models/ 前缀并传 x-goog-api-key
    const geminiProvider = {
      protocol: "gemini",
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "AIzaDummyGeminiKey123456",
    };
    const models = await fetchProviderModels(geminiProvider);
    assert.deepEqual(models, ["gemini-2.5-flash", "gemini-2.5-pro"]);
    assert.equal(receivedGoogKey, "AIzaDummyGeminiKey123456");

    // 2. Gemini SSE 过滤 thought: true 块并校验 finishReason
    const geminiText = await streamCustomProviderCompletion({
      provider: geminiProvider,
      modelId: "gemini-2.5-flash",
      systemPrompt: "sys",
      userPrompt: "user",
    });
    assert.equal(geminiText, "精炼的 Gemini 标题");

    geminiMode = "premature";
    await assert.rejects(
      () =>
        streamCustomProviderCompletion({
          provider: geminiProvider,
          modelId: "gemini-2.5-flash",
          systemPrompt: "sys",
          userPrompt: "user",
        }),
      (err) => err.code === "PROVIDER_ERROR" && /without a finishReason/u.test(err.message),
    );

    // 3. OpenAI 过滤 reasoning 块；缺少终态标记或截断 JSON 时拒绝成功
    const openaiProvider = { protocol: "openai-chat", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "" };
    const openaiText = await streamCustomProviderCompletion({
      provider: openaiProvider,
      modelId: "gpt-test",
      systemPrompt: "",
      userPrompt: "hi",
    });
    assert.equal(openaiText, "最终正文");

    openAiMode = "premature";
    await assert.rejects(
      () =>
        streamCustomProviderCompletion({
          provider: openaiProvider,
          modelId: "gpt-test",
          systemPrompt: "",
          userPrompt: "hi",
        }),
      (err) => err.code === "PROVIDER_ERROR" && /without a completion marker/u.test(err.message),
    );

    openAiMode = "truncated-json";
    await assert.rejects(
      () =>
        streamCustomProviderCompletion({
          provider: openaiProvider,
          modelId: "gpt-test",
          systemPrompt: "",
          userPrompt: "hi",
        }),
      (err) => err.code === "PROVIDER_ERROR" && /malformed or truncated JSON/u.test(err.message),
    );

    // 4. Anthropic 缺少 message_stop / stop_reason 时拒绝
    const anthropicProvider = { protocol: "anthropic", baseUrl: `http://127.0.0.1:${port}`, apiKey: "" };
    await assert.rejects(
      () =>
        streamCustomProviderCompletion({
          provider: anthropicProvider,
          modelId: "claude-test",
          systemPrompt: "",
          userPrompt: "hi",
        }),
      (err) => err.code === "PROVIDER_ERROR" && /without a completion marker/u.test(err.message),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("槽位兼容性校验：codexhost/auto-title 仅限 title 槽位，阻止误用于 vcs/voice", async () => {
  const autoTitleTarget = {
    providerId: CODEXHOST_PROVIDER_ID,
    modelId: CODEXHOST_AUTO_TITLE_MODEL_ID,
  };
  assert.equal(isTargetCompatibleWithSlot(autoTitleTarget, "title").compatible, true);
  assert.equal(isTargetCompatibleWithSlot(autoTitleTarget, "vcs").compatible, false);
  assert.equal(isTargetCompatibleWithSlot(autoTitleTarget, "voice").compatible, false);

  const settings = normalizeSettings({
    routing: { title: autoTitleTarget, vcs: null, voice: null },
  });
  const chState = {
    connected: true,
    enabled: true,
    models: [{ id: CODEXHOST_AUTO_TITLE_MODEL_ID, label: "内置轻量标题" }],
  };
  const slots = evaluateSlotStatuses(settings, [], chState);
  assert.equal(slots.title.ready, true);
  assert.equal(slots.vcs.ready, false);
  assert.equal(slots.vcs.reason, "incompatible");
  assert.equal(slots.voice.ready, false);
  assert.equal(slots.voice.reason, "incompatible");
});

test("AutoTitleWatcher 事件驱动、全量目录 fail-safe、首轮/子智能体门禁、改名失败不落盘与手动改名锁定", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tg-autotitle-test-"));
  const dataDir = path.join(tmpDir, "ext-data");

  // 构造 50 条启动既有已命名会话（超过旧版 40 条截断上限）
  const bootThreads = Array.from({ length: 50 }, (_, idx) => ({
    threadId: `old_${idx}`,
    title: `既有会话 ${idx}`,
    preview: "历史内容",
    createdAt: Date.now() - 60_000,
  }));

  let catalogOk = false;
  let shouldFailRename = true;
  const renameCalls = [];
  const contexts = new Map([
    [
      "old_49",
      {
        threadId: "old_49",
        title: "既有会话 49",
        preview: "历史内容",
        firstUserMessage: "历史内容",
        excerpt: "User: 历史内容",
        threadReadOk: true,
        turnsReadOk: true,
        turnCount: 1,
        completedAssistantTurns: 1,
        hasMoreTurns: false,
      },
    ],
    [
      "sub_1",
      {
        threadId: "sub_1",
        title: "",
        preview: "子任务",
        firstUserMessage: "子任务",
        excerpt: "User: 子任务",
        isSubagent: true,
        threadReadOk: true,
        turnsReadOk: true,
        turnCount: 1,
      },
    ],
    [
      "multi_1",
      {
        threadId: "multi_1",
        title: "",
        preview: "多轮历史",
        firstUserMessage: "多轮历史",
        excerpt: "User: 多轮历史",
        threadReadOk: true,
        turnsReadOk: true,
        turnCount: 2,
      },
    ],
    [
      "new_1",
      {
        threadId: "new_1",
        title: "新会话",
        preview: "帮我排查代理超时",
        firstUserMessage: "帮我排查代理超时",
        excerpt: "User: 帮我排查代理超时",
        threadReadOk: true,
        turnsReadOk: true,
        turnCount: 1,
        completedAssistantTurns: 1,
        hasMoreTurns: false,
      },
    ],
  ]);

  let eventHandler = null;
  const bridge = {
    async readCatalogThreads() {
      return catalogOk ? { ok: true, threads: bootThreads } : { ok: false, threads: [] };
    },
    subscribeEvents(cb) {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    },
    async readSessionContext(id) {
      return contexts.get(id) || null;
    },
  };

  const settings = normalizeSettings({
    titleGenerationMode: "auto-first",
    hideAfterFirstTitle: true,
    routing: { title: { providerId: "prov_1", modelId: "m1" } },
  });

  const watcher = new AutoTitleWatcher({
    dataDir,
    bridge,
    readSettings: async () => settings,
    computeTitleTargetStatus: async () => ({ available: true, reason: "ok" }),
    runDirectGeneration: async () => ({ text: "排查代理超时问题" }),
    renameSession: async (threadId, name) => {
      watcher.recordPluginRename(threadId, name);
      if (shouldFailRename) throw new Error("RPC rename rejected");
      renameCalls.push({ threadId, name });
      const cur = contexts.get(threadId);
      if (cur) contexts.set(threadId, { ...cur, title: name });
      return { threadId, name };
    },
    debounceMs: 10,
  });

  watcher.start();
  try {
    // 1. 启动目录盘点失败时 fail-safe，不触发任何改名
    assert.equal(await watcher.maybeAutoTitleThread("new_1"), false);
    assert.equal(renameCalls.length, 0);

    // 2. 目录恢复后重试盘点：第 50 条旧会话（old_49）被正确收入 knownAtBootIds，不被改名
    catalogOk = true;
    assert.equal(await watcher.maybeAutoTitleThread("old_49"), false);
    assert.equal(renameCalls.length, 0);

    // 3. 子智能体线程与多轮会话均被门禁跳过
    assert.equal(await watcher.maybeAutoTitleThread("sub_1"), false);
    assert.equal(await watcher.maybeAutoTitleThread("multi_1"), false);
    assert.equal(renameCalls.length, 0);

    // 4. 改名失败时，不得写入 generatedOnce / hidden，且允许后续重试
    assert.equal(await watcher.maybeAutoTitleThread("new_1"), false);
    const prefsAfterFail = await readSessionTitlePrefs(dataDir);
    assert.equal(prefsAfterFail.new_1, undefined);

    // 5. 通过 turn/completed 事件触发，改名成功后才落盘 generatedOnce/hidden/aiTitle/nativeTitle
    shouldFailRename = false;
    eventHandler({
      type: "changed",
      method: "turn/completed",
      threadId: "new_1",
      completedTurn: { id: "turn_1", status: "completed" },
    });
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(renameCalls, [{ threadId: "new_1", name: "排查代理超时问题" }]);
    const prefsAfterOk = await readSessionTitlePrefs(dataDir);
    assert.equal(prefsAfterOk.new_1.generatedOnce, true);
    assert.equal(prefsAfterOk.new_1.hidden, true);
    assert.equal(prefsAfterOk.new_1.aiTitle, "排查代理超时问题");
    assert.equal(prefsAfterOk.new_1.nativeTitle, "新会话");
    assert.equal(prefsAfterOk.new_1.manualTitle, "");

    // 6. 收到外部 thread/name/updated（用户将 AI 标题改为手工标题）：自动锁定 manualTitle
    contexts.set("new_1", { ...contexts.get("new_1"), title: "用户自定义标题" });
    eventHandler({
      type: "changed",
      method: "thread/name/updated",
      threadId: "new_1",
    });
    await new Promise((r) => setTimeout(r, 60));
    const prefsAfterManual = await readSessionTitlePrefs(dataDir);
    assert.equal(prefsAfterManual.new_1.manualTitle, "用户自定义标题");
  } finally {
    watcher.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("Git 检查支持 AbortSignal 取消，且 CodexHost 桥接在 thread/start 启动阶段取消时补做迟到清理", async () => {
  // 1. Git AbortSignal 取消
  const alreadyAborted = new AbortController();
  alreadyAborted.abort();
  await assert.rejects(
    () => inspectGitRepository(ROOT, { signal: alreadyAborted.signal }),
    (err) => err.code === "ABORTED",
  );

  // 2. CodexHost 桥接在 thread/start 返回前被取消：迟到创建的临时线程仍会被补发 thread/delete
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "tg-bridge-cancel-"));
  const clientHostsDir = path.join(tmpDir, "client-hosts");
  await writeFile(
    path.join(tmpDir, "placeholder"),
    "ok",
  ).catch(() => undefined);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(clientHostsDir, { recursive: true });
  await writeFile(
    path.join(clientHostsDir, "host-1.json"),
    JSON.stringify({ pid: process.pid, port: 19999, token: "tok_test", startedAt: Date.now() }),
    "utf8",
  );

  let deletedThreadId = "";
  const mockFetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === "thread/start") {
      // 模拟慢响应，在调用方取消后才返回 threadId
      await new Promise((r) => setTimeout(r, 40));
      return new Response(JSON.stringify({ result: { thread: { id: "ephem_late_1" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (body.method === "thread/delete") {
      deletedThreadId = body.params.threadId;
      return new Response(JSON.stringify({ result: { ok: true } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ result: {} }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const bridge = createCodexHostBridge(tmpDir, mockFetch);
    const ac = new AbortController();
    const runPromise = bridge.runCodexHostGeneration({
      modelId: "codex::gpt-5.4-mini",
      task: "title",
      systemPrompt: "sys",
      userPrompt: "user",
      safeCwd: tmpDir,
      signal: ac.signal,
    });
    setTimeout(() => ac.abort(), 10);
    await assert.rejects(() => runPromise, (err) => err.code === "ABORTED");
    // 等待迟到的 thread/start 触发后台清理
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(deletedThreadId, "ephem_late_1");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
