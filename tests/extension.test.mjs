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
import { inspectGitRepository } from "../backend/git.mjs";
import { buildGenerationPrompts, sanitizeGeneratedTitle } from "../backend/prompts.mjs";
import { decodeCodexHostModelId, encodeCodexHostModelId, encodeHarnessRoute } from "../backend/codexhost-bridge.mjs";
import { invokeBackend, sanitizeJsonValue } from "../shared/client.mjs";
import { computeStreamDisplay } from "../shared/stream-buffer.mjs";
import {
  CODEXHOST_AUTO_TITLE_MODEL_ID,
  CODEXHOST_PROVIDER_ID,
  evaluateTargetAvailability,
  formatEndpointSubtitle,
  normalizeSettings,
  providerMonogram,
  resolveSessionTitlePolicy,
} from "../shared/contract.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");

test("manifest.json 符合 CodexHost manifestVersion: 2 基本契约", async () => {
  const raw = JSON.parse(await readFile(path.join(ROOT, "manifest.json"), "utf8"));
  assert.equal(raw.manifestVersion, 2);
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
