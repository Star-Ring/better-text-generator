#!/usr/bin/env node
/**
 * 打包脚本：校验 manifest.json 与资产体积上限，生成根级含 manifest.json 的标准 .zip 发行包
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const MANIFEST_PATH = path.join(ROOT, "manifest.json");

const LIMITS = {
  icon: 128 * 1024,
  screenshot: 512 * 1024,
  screenshotsTotal: 2 * 1024 * 1024,
  backendEntry: 2 * 1024 * 1024,
  zip: 64 * 1024 * 1024,
};

const INCLUDE_PATHS = [
  "manifest.json",
  "README.md",
  "assets/icon.png",
  "shared",
  "backend",
  "page",
  "widget",
  "desktop",
  "web",
];

async function fileSize(relPath) {
  const info = await stat(path.join(ROOT, relPath));
  return info.size;
}

async function main() {
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, "utf8"));
  if (manifest.manifestVersion !== 2) {
    throw new Error("manifestVersion 必须为 2");
  }

  // 校验图标与截图体积上限
  if (manifest.icon) {
    const size = await fileSize(manifest.icon);
    if (size > LIMITS.icon) {
      throw new Error(`图标体积超限：${manifest.icon} (${size} > ${LIMITS.icon})`);
    }
  }

  let totalShotBytes = 0;
  const screenshotPaths = Array.isArray(manifest.screenshots) ? manifest.screenshots : [];
  for (const shot of screenshotPaths) {
    const size = await fileSize(shot);
    if (size > LIMITS.screenshot) {
      throw new Error(`截图体积超限：${shot} (${size} > ${LIMITS.screenshot})`);
    }
    totalShotBytes += size;
    if (!INCLUDE_PATHS.includes(shot)) INCLUDE_PATHS.push(shot);
  }
  if (totalShotBytes > LIMITS.screenshotsTotal) {
    throw new Error(`截图总体积超限：${totalShotBytes} > ${LIMITS.screenshotsTotal}`);
  }

  if (manifest.backend?.entry) {
    const size = await fileSize(manifest.backend.entry);
    if (size > LIMITS.backendEntry) {
      throw new Error(`后端入口体积超限：${size} > ${LIMITS.backendEntry}`);
    }
  }

  const outDir = path.resolve(ROOT, "..");
  const zipName = `${manifest.id}-${manifest.version}.zip`;
  const zipPath = path.join(outDir, zipName);
  await rm(zipPath, { force: true });

  execFileSync("zip", ["-rq", zipPath, ...INCLUDE_PATHS, "-x", "*.DS_Store", "*/.DS_Store"], {
    cwd: ROOT,
    stdio: "inherit",
  });

  const zipBytes = await readFile(zipPath);
  if (zipBytes.length > LIMITS.zip) {
    throw new Error(`ZIP 体积超限：${zipBytes.length} > ${LIMITS.zip}`);
  }
  const sha256 = createHash("sha256").update(zipBytes).digest("hex");
  const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });

  console.log(`\n✅ 打包完成：${zipPath}`);
  console.log(`   大小：${(zipBytes.length / 1024).toFixed(1)} KiB`);
  console.log(`   SHA-256：${sha256}\n`);
  console.log(listing);
}

main().catch((error) => {
  console.error("❌ 打包失败:", error?.message || error);
  process.exit(1);
});
