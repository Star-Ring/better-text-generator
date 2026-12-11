/**
 * 本地 Git 仓库只读检查模块
 * 严格使用 execFile("git", args) 防止命令注入，仅执行只读查询命令
 */

import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { createCodedError } from "../shared/contract.mjs";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 10_000;
const MAX_DIFF_CHARS = 16_000;

async function runGit(cwd, args) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    return String(stdout ?? "");
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || "git command failed").trim();
    throw createCodedError("GIT_ERROR", stderr.slice(0, 320));
  }
}

function truncateText(text, maxChars = MAX_DIFF_CHARS) {
  const value = String(text ?? "");
  if (value.length <= maxChars) return { text: value, truncated: false };
  return {
    text: `${value.slice(0, maxChars)}\n\n... [diff truncated at ${maxChars} chars]`,
    truncated: true,
  };
}

/**
 * 读取本地 Git 仓库的分支、状态、最近提交与差异，用于提交信息、PR 描述与分支名生成
 */
export async function inspectGitRepository(repoPath, { scope = "auto", baseBranch = "" } = {}) {
  const trimmed = typeof repoPath === "string" ? repoPath.trim() : "";
  if (!trimmed) {
    throw createCodedError("INVALID_ARGUMENT", "请提供本地 Git 仓库路径。");
  }
  const resolved = path.resolve(trimmed);
  const info = await stat(resolved).catch(() => null);
  if (!info?.isDirectory()) {
    throw createCodedError("INVALID_ARGUMENT", `目录不存在：${resolved}`);
  }

  const topLevel = (await runGit(resolved, ["rev-parse", "--show-toplevel"])).trim();
  const branch = (await runGit(topLevel, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  const statusRaw = await runGit(topLevel, ["status", "--porcelain=v1"]);

  const stagedFiles = [];
  const unstagedFiles = [];
  for (const line of statusRaw.split(/\r?\n/u)) {
    if (line.length < 4) continue;
    const x = line[0];
    const y = line[1];
    const file = line.slice(3).trim();
    if (x !== " " && x !== "?") stagedFiles.push(`${x} ${file}`);
    if (y !== " ") unstagedFiles.push(`${y} ${file}`);
  }

  const recentCommitsRaw = await runGit(topLevel, [
    "log",
    "-n",
    "8",
    "--pretty=format:%h %s",
  ]).catch(() => "");
  const recentCommits = recentCommitsRaw
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean);

  // 解析用于提交信息生成的 diff
  let diffSource = scope;
  let diffBody = "";
  if (scope === "staged") {
    diffBody = await runGit(topLevel, ["diff", "--cached", "--no-color"]).catch(() => "");
  } else if (scope === "unstaged") {
    diffBody = await runGit(topLevel, ["diff", "--no-color"]).catch(() => "");
  } else {
    const stagedDiff = await runGit(topLevel, ["diff", "--cached", "--no-color"]).catch(() => "");
    if (stagedDiff.trim()) {
      diffSource = "staged";
      diffBody = stagedDiff;
    } else {
      diffSource = "unstaged";
      diffBody = await runGit(topLevel, ["diff", "--no-color"]).catch(() => "");
    }
  }

  // 检测基线分支以供 PR 描述使用
  let detectedBase = typeof baseBranch === "string" ? baseBranch.trim() : "";
  if (!detectedBase) {
    const symref = await runGit(topLevel, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]).catch(() => "");
    if (symref.trim()) {
      detectedBase = symref.trim();
    } else {
      const branchesRaw = await runGit(topLevel, ["branch", "--format=%(refname:short)"]).catch(() => "");
      const localBranches = branchesRaw.split(/\r?\n/u).map((b) => b.trim()).filter(Boolean);
      detectedBase = localBranches.includes("main")
        ? "main"
        : localBranches.includes("master")
          ? "master"
          : "";
    }
  }

  let prCommits = [];
  let prDiffStat = "";
  let prDiff = "";
  if (detectedBase && detectedBase !== branch) {
    const prLog = await runGit(topLevel, [
      "log",
      `${detectedBase}..HEAD`,
      "--pretty=format:%h %s",
      "-n",
      "25",
    ]).catch(() => "");
    prCommits = prLog.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
    prDiffStat = (await runGit(topLevel, ["diff", "--stat", `${detectedBase}...HEAD`]).catch(() => "")).trim();
    prDiff = await runGit(topLevel, ["diff", "--no-color", `${detectedBase}...HEAD`]).catch(() => "");
  }

  const diffTrimmed = truncateText(diffBody, MAX_DIFF_CHARS);
  const prDiffTrimmed = truncateText(prDiff || diffBody, MAX_DIFF_CHARS);

  return {
    repoRoot: topLevel,
    branch,
    baseBranch: detectedBase,
    stagedCount: stagedFiles.length,
    unstagedCount: unstagedFiles.length,
    stagedFiles: stagedFiles.slice(0, 60),
    unstagedFiles: unstagedFiles.slice(0, 60),
    recentCommits,
    diffSource,
    diff: diffTrimmed.text,
    diffTruncated: diffTrimmed.truncated,
    prCommits,
    prDiffStat: prDiffStat.slice(0, 4000),
    prDiff: prDiffTrimmed.text,
  };
}
