#!/usr/bin/env node
/**
 * 本地开发安装与热更新脚本：
 * 1. 将干净的插件运行文件同步到 ./dist（自动剔除 .git / .DS_Store / tests / openspec）
 *    该目录也可直接粘贴到 CodexHost「导入插件 → 本地目录」中安装
 * 2. 默认自动通过本机 CodexHost 客户端通道调用 codexhost/extensions/install 完成安装/热重载
 *    （保留 ~/.codexhost/host-extension-data/better-text-generator 中的已有密钥与配置）
 *
 * 用法：
 *   node scripts/install-local.mjs              # 构建 ./dist 并安装/热更新到当前运行的 CodexHost
 *   node scripts/install-local.mjs --stage-only # 仅构建干净的 ./dist 目录，不触发安装
 */

import { cp, mkdir, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { discoverHostDescriptor } from "../backend/codexhost-bridge.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST_DIR = path.join(ROOT, "dist");
const MANIFEST_PATH = path.join(ROOT, "manifest.json");

const BASE_INCLUDE_PATHS = [
  "manifest.json",
  "README.md",
  "LICENSE",
  "assets/icon.png",
  "shared",
  "backend",
  "page",
  "widget",
  "desktop",
  "web",
];

/**
 * 过滤掉 CodexHost 本地目录导入不接受的隐藏/系统/开发文件
 */
function shouldCopyEntry(src) {
  const base = path.basename(src);
  if (base === ".DS_Store" || base === ".git" || base === "node_modules") return false;
  if (base.endsWith(".zip") || base.endsWith(".tmp")) return false;
  return true;
}

/**
 * 构建干净的本地安装目录 ./dist
 */
async function stageCleanDist() {
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8"));
  const includePaths = [...BASE_INCLUDE_PATHS];
  for (const shot of Array.isArray(manifest.screenshots) ? manifest.screenshots : []) {
    if (typeof shot === "string" && shot && !includePaths.includes(shot)) {
      includePaths.push(shot);
    }
  }

  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(DIST_DIR, { recursive: true });

  for (const rel of includePaths) {
    const src = path.join(ROOT, rel);
    const exists = await stat(src).catch(() => null);
    if (!exists) continue;
    const dest = path.join(DIST_DIR, rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await cp(src, dest, {
      recursive: true,
      filter: shouldCopyEntry,
      dereference: false,
    });
  }

  return manifest;
}

async function rpcCall(descriptor, method, params) {
  const res = await fetch(`http://127.0.0.1:${descriptor.port}/v1/rpc`, {
    method: "POST",
    redirect: "error",
    headers: {
      authorization: `Bearer ${descriptor.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ method, params }),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok || payload?.error) {
    throw new Error(payload?.error?.message || `RPC ${method} failed (HTTP ${res.status})`);
  }
  return payload?.result;
}

async function main() {
  const stageOnly = process.argv.includes("--stage-only");
  const manifest = await stageCleanDist();
  console.log(`✅ 已生成干净本地目录：${DIST_DIR}（${manifest.id}@${manifest.version}）`);

  if (stageOnly) return;

  const dataDir = process.env.CODEXHOST_DATA_DIR?.trim() || path.join(os.homedir(), ".codexhost");
  const clientHostsDir = path.join(dataDir, "client-hosts");
  const descriptor = await discoverHostDescriptor(clientHostsDir);
  if (!descriptor) {
    console.log(
      `⚠️ 未检测到运行中的本地 CodexHost 通道；可直接在「导入插件 → 本地目录」输入：\n   ${DIST_DIR}`,
    );
    return;
  }

  const listed = await rpcCall(descriptor, "codexhost/extensions/list", {}).catch(() => null);
  const existing = (listed?.extensions || []).find((item) => item?.id === manifest.id) || null;

  const installed = existing?.digest
    ? await rpcCall(descriptor, "codexhost/extensions/update", {
        id: manifest.id,
        expectedDigest: existing.digest,
        source: { type: "localDir", localDir: DIST_DIR },
      })
    : await rpcCall(descriptor, "codexhost/extensions/install", {
        source: { type: "localDir", localDir: DIST_DIR },
        starRepository: false,
      });

  const ping = await rpcCall(descriptor, "codexhost/extensions/backend/invoke", {
    id: manifest.id,
    method: "ping",
    params: {},
  }).catch(() => null);

  console.log(
    `✅ 已${installed?.replaced ? "热更新" : "安装"}到本地 CodexHost：${installed?.id}@${installed?.manifest?.version}（digest: ${String(installed?.digest || "").slice(0, 12)}）`,
  );
  if (ping?.result?.ok) {
    console.log(`✅ 后端已启动运行（pid: ${ping.result.pid}，数据目录已保留）`);
  }
  console.log(`ℹ️ 后续修改代码后重跑：node scripts/install-local.mjs`);
}

main().catch((error) => {
  console.error("❌ 本地安装失败:", error?.message || error);
  process.exit(1);
});
