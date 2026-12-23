/**
 * CH Web 宿主注入入口
 * 1. 只读监听当前激活会话（id、title、cwd），同步给同页 widget 与共享后端
 * 2. 在侧栏会话行挂载可隐藏的 AI 标题生成按键（顶层缩进行走 gutter，置顶/平铺/子会话走行尾 trailing，绝不叠盖图标）
 * 3. 为已 AI 命名与人工锁定会话渲染只读来源徽标（紫色 ✦ / 琥珀色 ✎），防止误覆盖并捕获手动重命名
 * 4. 在会话「更多 (...)」菜单的「归档会话」与「删除会话」之间注入 AI 生成标题与单会话 AI/原生切换
 * 5. 在 Git 提交框旁挂载可隐藏的 AI 生成提交信息快捷按键
 */

import { invokeBackend, runStreamingJob } from "../shared/client.mjs";
import { normalizeSettings, resolveSessionTitlePolicy } from "../shared/contract.mjs";
import { fmt, getCopy } from "../shared/i18n.mjs";

const ACTIVE_SESSION_EVENT = "cx-text-gen:active-session";
const PREFS_CHANGED_EVENT = "cx-text-gen:prefs-changed";
const SESSION_ROW_SELECTOR = '[role="treeitem"][data-row-key]';
const ROW_BTN_ATTR = "data-cx-tg-row-btn";
const ROW_BADGE_ATTR = "data-cx-tg-title-badge";
const MENU_GROUP_ATTR = "data-cx-tg-menu-group";
const GIT_BTN_ATTR = "data-cx-tg-git-btn";
const TOAST_ATTR = "data-cx-tg-toast";

const SPARK_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/><path d="M19 3v2.5M20.25 4.25h-2.5"/></svg>`;
const MANUAL_SVG = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>`;
const NATIVE_SVG = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>`;
const TOGGLE_ON_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="7" width="19" height="10" rx="5" fill="currentColor" fill-opacity="0.18"/><circle cx="16" cy="12" r="2.8" fill="currentColor"/></svg>`;
const TOGGLE_OFF_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="7" width="19" height="10" rx="5"/><circle cx="8" cy="12" r="2.6" fill="currentColor" fill-opacity="0.72"/></svg>`;

export function parseSessionIdFromRowKey(rowKey) {
  if (typeof rowKey !== "string" || !rowKey) return null;
  if (rowKey.startsWith("session:")) return rowKey.slice("session:".length) || null;
  if (rowKey.startsWith("recent:")) return rowKey.slice("recent:".length) || null;
  if (rowKey.startsWith("linked:")) {
    const idx = rowKey.lastIndexOf(":");
    if (idx > "linked:".length) return rowKey.slice(idx + 1) || null;
  }
  return null;
}

function getLocale(doc) {
  return doc.documentElement?.lang || navigator.language || "zh-CN";
}

function extractRowTitle(row) {
  const titleEl = row.querySelector("[data-session-title], [data-thread-title]");
  const titleText = titleEl?.textContent?.replace(/\s+/gu, " ").trim();
  if (titleText) return titleText.slice(0, 180);
  const explicit = row.getAttribute("aria-label");
  if (explicit?.trim()) return explicit.trim().slice(0, 180);
  return (row.textContent || "").replace(/\s+/gu, " ").trim().slice(0, 180);
}

function findExpandedSessionRow(doc) {
  const triggers = doc.querySelectorAll(
    `${SESSION_ROW_SELECTOR} button[aria-haspopup="menu"][aria-expanded="true"]`,
  );
  for (const trigger of triggers) {
    const row = trigger.closest(SESSION_ROW_SELECTOR);
    if (!row || row.hasAttribute("data-group-room-id")) continue;
    const threadId = parseSessionIdFromRowKey(row.getAttribute("data-row-key") || "");
    if (threadId) return { row, threadId };
  }
  return null;
}

function hasExpandedNonSessionRow(doc) {
  const expanded = doc.querySelectorAll(
    '[role="treeitem"][data-row-key] button[aria-haspopup="menu"][aria-expanded="true"], [role="treeitem"][data-group-room-id] button[aria-expanded="true"]:not([data-group-expand], [data-thread-icon-toggle])',
  );
  for (const trigger of expanded) {
    const row = trigger.closest(SESSION_ROW_SELECTOR);
    if (!row) continue;
    if (row.hasAttribute("data-group-room-id")) return true;
    if (!parseSessionIdFromRowKey(row.getAttribute("data-row-key") || "")) return true;
  }
  return false;
}

export function isLikelySessionMenu(menu, hasConfirmedTrigger) {
  if (menu?.hasAttribute?.("data-dockkit-tab-menu")) return false;
  if (menu?.classList?.contains?.("settings-extensions-menu--sort")) return false;
  if (/\b\S*commitMenu\S*\b/u.test(menu?.className || "")) return false;
  if (menu?.closest?.("[data-git-layout]")) return false;
  const items = [...menu.querySelectorAll('[role="menuitem"]')];
  if (items.length === 0) return false;
  if (hasConfirmedTrigger) return true;
  const combined = items.map((el) => el.textContent || "").join("\n");
  const fullText = `${menu.textContent || ""}\n${combined}`;
  if (
    /重命名(?:分组|分区)|删除(?:分组|分区)|rename\s+section|delete\s+section|默认\s*harness|default\s+harness|置顶工作区|取消置顶工作区|删除工作区|置顶群聊|取消置顶群聊|删除群聊|解散群聊|提交并推送|commit\s*(?:&|and)\s*push|修补上次提交|amend\s+(?:last\s+)?commit|设为群主|移除成员/iu.test(
      fullText,
    )
  ) {
    return false;
  }
  return /归档|取消归档|置顶|删除会话|分叉会话|复制会话链接|复制工作目录|移到项目|移动到分区|archive|unarchive|pin|fork|delete session|rename|重命名/iu.test(
    combined,
  );
}

function setNativeTextareaValue(textarea, value) {
  const proto = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  if (proto?.set) proto.set.call(textarea, value);
  else textarea.value = value;
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
  textarea.dispatchEvent(new Event("change", { bubbles: true }));
}

export async function activate(api) {
  const doc = document;
  let settings = normalizeSettings(await api.storage.get().catch(() => ({})));
  let sessionPrefs = {};
  let titleTargetAvailable = false;
  let activeSession = null;
  let lastTrigger = { threadId: null, title: "", at: 0 };
  const busyThreads = new Set();
  const togglingThreads = new Set();
  const mountedRowButtons = new Map();
  const mountedRowBadges = new Map();
  const mountedMenus = new Set();
  const mountedGitButtons = new Map();
  const lastRowTitles = new Map();
  let pendingManualRename = null; // { threadId, prevTitle, at }
  let toastMount = null;
  let toastTimer = 0;
  let reportTimer = 0;
  let titleChangeRefreshTimer = 0;
  let prefsPollTimer = 0;
  let lastSessionKey = "";
  let syncRaf = 0;

  const t = () => getCopy(getLocale(doc));

  function showToast(text) {
    if (api.signal.aborted) return;
    if (toastTimer) window.clearTimeout(toastTimer);
    if (!toastMount) {
      toastMount = api.dom.mount("app", "append") ?? api.dom.mount(doc.body, "append") ?? null;
      if (toastMount) {
        toastMount.container.setAttribute(TOAST_ATTR, "1");
        toastMount.container.className = "cx-tg-toast-host";
      }
    }
    if (!toastMount) return;
    toastMount.container.replaceChildren();
    const pill = doc.createElement("div");
    pill.className = "cx-tg-toast";
    pill.textContent = text;
    toastMount.container.append(pill);
    toastTimer = window.setTimeout(() => {
      toastTimer = 0;
      toastMount?.container.replaceChildren();
    }, 2600);
  }

  function broadcastPrefs() {
    try {
      window.dispatchEvent(
        new CustomEvent(PREFS_CHANGED_EVENT, {
          detail: { sessionPrefs, titleTargetAvailable },
        }),
      );
    } catch {
      // 忽略广播异常
    }
  }

  function schedulePrefsRefresh() {
    if (titleChangeRefreshTimer || api.signal.aborted) return;
    titleChangeRefreshTimer = window.setTimeout(() => {
      titleChangeRefreshTimer = 0;
      void refreshPrefs();
    }, 260);
  }

  async function markThreadManual(threadId, title) {
    if (!threadId || !title || api.signal.aborted) return;
    const prev = sessionPrefs[threadId] || {};
    if (prev.manualTitle === title) return;
    sessionPrefs = {
      ...sessionPrefs,
      [threadId]: {
        ...prev,
        manualTitle: title,
        hidden: true,
        updatedAt: Date.now(),
      },
    };
    broadcastPrefs();
    scheduleSync();
    try {
      const res = await invokeBackend(api, "sessionPrefs.markManual", { threadId, title });
      if (res?.sessions && typeof res.sessions === "object") {
        sessionPrefs = res.sessions;
      } else if (res?.pref) {
        sessionPrefs = { ...sessionPrefs, [threadId]: res.pref };
      }
      broadcastPrefs();
      scheduleSync();
    } catch {
      // 忽略瞬态错误，留待后续刷新
    }
  }

  async function refreshPrefs() {
    if (api.signal.aborted) return;
    try {
      const res = await invokeBackend(api, "sessionPrefs.list", {});
      if (api.signal.aborted) return;
      if (res?.settings) settings = normalizeSettings(res.settings);
      if (res?.sessions && typeof res.sessions === "object") {
        sessionPrefs = res.sessions;
      }
      if (typeof res?.titleTargetAvailable === "boolean") {
        titleTargetAvailable = res.titleTargetAvailable;
      }
      broadcastPrefs();
      scheduleSync();
    } catch {
      // 后端初始化中时保留本地缓存
    }
  }

  async function generateTitleForSession(threadId, fallbackTitle, { forceAi = false } = {}) {
    if (!threadId || busyThreads.has(threadId)) return;
    const policy = resolveSessionTitlePolicy(settings, sessionPrefs[threadId]);
    const useNative = !forceAi && !policy.aiEnabled;
    busyThreads.add(threadId);
    showToast(t().inline.rowGenerating);
    scheduleSync();
    try {
      const res = await invokeBackend(
        api,
        useNative ? "session.generateNativeTitleNow" : "session.generateTitleNow",
        {
          threadId,
          locale: getLocale(doc),
          fallbackText: fallbackTitle || "",
        },
      );
      if (res?.sessions && typeof res.sessions === "object") {
        sessionPrefs = res.sessions;
      } else if (res?.pref) {
        sessionPrefs = { ...sessionPrefs, [threadId]: res.pref };
      }
      broadcastPrefs();
      if (useNative) {
        showToast(fmt(t().inline.toastNativeApplied, { title: res?.title || "" }));
      } else if (res?.modelLabel) {
        showToast(
          fmt(t().inline.toastTitleAppliedWithModel, {
            model: res.modelLabel,
            title: res?.title || "",
          }),
        );
      } else {
        showToast(fmt(t().inline.toastTitleApplied, { title: res?.title || "" }));
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : String(error));
      if (
        error?.code === "AUTH_ERROR" ||
        error?.code === "NO_MODEL_CONFIGURED" ||
        error?.code === "PROVIDER_DISABLED" ||
        error?.code === "PROVIDER_NOT_FOUND"
      ) {
        titleTargetAvailable = false;
        void refreshPrefs();
      }
    } finally {
      busyThreads.delete(threadId);
      scheduleSync();
    }
  }

  async function toggleSessionMode(threadId) {
    if (!threadId || togglingThreads.has(threadId)) return;
    togglingThreads.add(threadId);
    const prevPref = sessionPrefs[threadId] ? { ...sessionPrefs[threadId] } : null;
    const policy = resolveSessionTitlePolicy(settings, prevPref);
    const nextMode = policy.aiEnabled ? "native" : "ai";
    const nextHidden = nextMode === "native";
    const payload =
      nextMode === "ai"
        ? { threadId, mode: "ai", generatedOnce: false, hidden: false, applyTitle: true }
        : { threadId, mode: "native", hidden: true, applyTitle: true };

    // 乐观更新本地状态并立即同步菜单与会话行前按键，保证开关即时翻转
    sessionPrefs = {
      ...sessionPrefs,
      [threadId]: {
        mode: nextMode,
        generatedOnce: nextMode === "ai" ? false : Boolean(prevPref?.generatedOnce),
        hidden: nextHidden,
        nativeTitle: prevPref?.nativeTitle || "",
        aiTitle: prevPref?.aiTitle || "",
        manualTitle: "",
        updatedAt: Date.now(),
      },
    };
    syncSessionRowButtons();
    syncOpenMenus();

    try {
      const res = await invokeBackend(api, "sessionPrefs.set", payload);
      if (res?.sessions && typeof res.sessions === "object") {
        sessionPrefs = res.sessions;
      } else if (res?.pref) {
        sessionPrefs = { ...sessionPrefs, [threadId]: res.pref };
      }
      broadcastPrefs();
      if (res?.appliedTitle) {
        showToast(
          fmt(
            nextMode === "native" ? t().inline.toastRestoredNative : t().inline.toastRestoredAi,
            { title: res.appliedTitle },
          ),
        );
      } else {
        showToast(nextMode === "native" ? t().inline.toastSwitchedNative : t().inline.toastSwitchedAi);
      }
      syncSessionRowButtons();
      syncOpenMenus();
    } catch (error) {
      if (prevPref) {
        sessionPrefs = { ...sessionPrefs, [threadId]: prevPref };
      } else {
        const reverted = { ...sessionPrefs };
        delete reverted[threadId];
        sessionPrefs = reverted;
      }
      syncSessionRowButtons();
      syncOpenMenus();
      showToast(error instanceof Error ? error.message : String(error));
    } finally {
      togglingThreads.delete(threadId);
    }
  }

  function removeRowButton(row) {
    const mounted = mountedRowButtons.get(row);
    if (mounted) {
      mounted.dispose();
      mountedRowButtons.delete(row);
    }
  }

  function removeRowBadge(row) {
    const mounted = mountedRowBadges.get(row);
    if (mounted) {
      mounted.dispose();
      mountedRowBadges.delete(row);
    }
  }

  /**
   * 决定行内按键与来源徽标的落位：
   * - 顶层缩进工作区行（padStart >= 24 且非子会话）使用左侧留白槽 gutter，保证图标与标题左对齐
   * - 置顶 / 平铺 / 子会话行彻底禁止叠盖智能体图标，统一使用 trailing 落位
   */
  function resolveRowPlacement(row) {
    const style = window.getComputedStyle(row);
    const padStart = Number.parseFloat(style.paddingInlineStart || style.paddingLeft || "0") || 0;
    const depth = Number.parseInt(row.getAttribute("data-thread-depth") || "0", 10) || 0;
    return {
      placement: padStart >= 24 && depth === 0 ? "gutter" : "trailing",
      nested: depth > 0,
    };
  }

  function resolveRowButtonMountSpec(row, placement) {
    if (placement === "gutter") {
      return {
        target: row.querySelector('[class*="sessionMain"]') ?? row,
        position: "prepend",
        inRowActions: false,
      };
    }
    const rowActions = row.querySelector("[data-row-actions]");
    if (rowActions) {
      return {
        target: rowActions,
        position: "prepend",
        inRowActions: true,
      };
    }
    return {
      target: row.querySelector('[class*="sessionMain"]') ?? row,
      position: "append",
      inRowActions: false,
    };
  }

  function resolveRowBadgeMountSpec(row, placement) {
    if (placement === "gutter") {
      return {
        target: row.querySelector('[class*="sessionMain"]') ?? row,
        position: "prepend",
      };
    }
    return {
      target:
        row.querySelector('[class*="titleGroup"]') ??
        row.querySelector('[class*="sessionMain"]') ??
        row,
      position: "append",
    };
  }

  function resolveRowButtonTip(copy, policy, busy) {
    if (busy) return copy.rowGenerating;
    if (policy.titleOrigin === "ai") return copy.rowGenerateAiRegenTip;
    if (policy.titleOrigin === "native") return copy.rowGenerateNativeTip;
    return copy.rowGenerateTip;
  }

  function syncSessionRowButtons() {
    if (api.signal.aborted) return;
    const rows = doc.querySelectorAll(SESSION_ROW_SELECTOR);
    const seen = new Set();
    const copy = t().inline;
    let detectedTitleMutation = false;

    for (const row of rows) {
      if (row.hasAttribute("data-group-room-id")) continue;
      const threadId = parseSessionIdFromRowKey(row.getAttribute("data-row-key") || "");
      if (!threadId) continue;
      seen.add(row);

      const rowTitle = extractRowTitle(row);
      const prevTitle = lastRowTitles.get(threadId);
      if (prevTitle !== undefined && prevTitle !== rowTitle) {
        detectedTitleMutation = true;
        // 捕获用户在原版宿主原生「重命名」弹窗中提交的新标题，立即写入 manualTitle 锁定
        if (
          pendingManualRename &&
          pendingManualRename.threadId === threadId &&
          Date.now() - pendingManualRename.at <= 60_000 &&
          !busyThreads.has(threadId) &&
          !togglingThreads.has(threadId) &&
          rowTitle &&
          rowTitle !== pendingManualRename.prevTitle
        ) {
          pendingManualRename = null;
          void markThreadManual(threadId, rowTitle);
        }
      }
      lastRowTitles.set(threadId, rowTitle);

      const policy = resolveSessionTitlePolicy(settings, sessionPrefs[threadId], {
        targetAvailable: titleTargetAvailable,
        currentTitle: rowTitle,
      });
      const busy = busyThreads.has(threadId);
      const { placement, nested } = resolveRowPlacement(row);

      // 1. 可点击的 AI 标题生成快捷按键（仅对未锁定且未自动隐藏的会话显示）
      if (!policy.showRowButton && !busy) {
        removeRowButton(row);
      } else {
        const spec = resolveRowButtonMountSpec(row, placement);
        const existing = mountedRowButtons.get(row);
        const tip = resolveRowButtonTip(copy, policy, busy);
        if (
          existing &&
          existing.container.isConnected &&
          existing.mountTarget === spec.target &&
          existing.placement === placement
        ) {
          existing.container.dataset.placement = placement;
          existing.container.dataset.nested = String(nested);
          existing.container.dataset.inActions = String(spec.inRowActions);
          const btn = existing.container.querySelector("button");
          if (btn) {
            btn.dataset.busy = String(busy);
            btn.dataset.origin = policy.titleOrigin;
            btn.disabled = busy;
            btn.title = tip;
            btn.setAttribute("aria-label", tip);
          }
        } else {
          existing?.dispose();
          const mounted = api.dom.mount(spec.target, spec.position);
          if (mounted) {
            mounted.container.className = "cx-tg-row-btn-host";
            mounted.container.setAttribute(ROW_BTN_ATTR, threadId);
            mounted.container.dataset.placement = placement;
            mounted.container.dataset.nested = String(nested);
            mounted.container.dataset.inActions = String(spec.inRowActions);

            const btn = doc.createElement("button");
            btn.type = "button";
            btn.className = "cx-tg-row-btn";
            btn.dataset.busy = String(busy);
            btn.dataset.origin = policy.titleOrigin;
            btn.disabled = busy;
            btn.title = tip;
            btn.setAttribute("aria-label", tip);
            btn.innerHTML = SPARK_SVG;
            btn.addEventListener("click", (event) => {
              event.preventDefault();
              event.stopPropagation();
              void generateTitleForSession(threadId, extractRowTitle(row));
            });
            mounted.container.append(btn);
            mountedRowButtons.set(row, {
              ...mounted,
              mountTarget: spec.target,
              placement,
            });
          }
        }
      }

      // 2. 只读标题来源徽标（紫色 ✦ = AI 生成；琥珀色 ✎ = 人工设置；绝不触发误覆盖）
      const badgeKind = busy ? null : policy.rowBadge;
      if (!badgeKind) {
        removeRowBadge(row);
      } else {
        const spec = resolveRowBadgeMountSpec(row, placement);
        const existingBadge = mountedRowBadges.get(row);
        const badgeTip = badgeKind === "manual" ? copy.rowBadgeManualTip : copy.rowBadgeAiTip;
        if (
          existingBadge &&
          existingBadge.container.isConnected &&
          existingBadge.mountTarget === spec.target &&
          existingBadge.placement === placement
        ) {
          existingBadge.container.dataset.placement = placement;
          existingBadge.container.dataset.nested = String(nested);
          const glyph = existingBadge.container.querySelector(".cx-tg-row-badge");
          if (glyph) {
            if (glyph.dataset.origin !== badgeKind) {
              glyph.dataset.origin = badgeKind;
              glyph.setAttribute(ROW_BADGE_ATTR, badgeKind);
              glyph.innerHTML = badgeKind === "manual" ? MANUAL_SVG : SPARK_SVG;
            }
            glyph.title = badgeTip;
            glyph.setAttribute("aria-label", badgeTip);
          }
        } else {
          existingBadge?.dispose();
          const mounted = api.dom.mount(spec.target, spec.position);
          if (mounted) {
            mounted.container.className = "cx-tg-row-badge-host";
            mounted.container.dataset.threadId = threadId;
            mounted.container.dataset.placement = placement;
            mounted.container.dataset.nested = String(nested);

            const glyph = doc.createElement("span");
            glyph.className = "cx-tg-row-badge";
            glyph.setAttribute(ROW_BADGE_ATTR, badgeKind);
            glyph.dataset.origin = badgeKind;
            glyph.title = badgeTip;
            glyph.setAttribute("aria-label", badgeTip);
            glyph.innerHTML = badgeKind === "manual" ? MANUAL_SVG : SPARK_SVG;
            mounted.container.append(glyph);
            mountedRowBadges.set(row, {
              ...mounted,
              mountTarget: spec.target,
              placement,
            });
          }
        }
      }
    }

    for (const [row] of [...mountedRowButtons]) {
      if (!seen.has(row) || !row.isConnected) removeRowButton(row);
    }
    for (const [row] of [...mountedRowBadges]) {
      if (!seen.has(row) || !row.isConnected) removeRowBadge(row);
    }

    if (detectedTitleMutation) {
      schedulePrefsRefresh();
    }
  }

  function updateSessionMenuGroup(group, threadId, title) {
    const copy = t().inline;
    const policy = resolveSessionTitlePolicy(settings, sessionPrefs[threadId], {
      currentTitle: title,
    });
    const signature = `${threadId}:${policy.aiEnabled}:${policy.generatedOnce}:${policy.titleOrigin}`;
    group.setAttribute(MENU_GROUP_ATTR, signature);
    group.dataset.cxTgThreadId = threadId;
    group.dataset.cxTgTitle = title || "";

    const genBtn = group.querySelector('[data-cx-tg-role="generate"]');
    if (genBtn) {
      genBtn.dataset.ai = String(policy.aiEnabled);
      const iconSpan = genBtn.querySelector(".cx-tg-web-menuitem-icon");
      if (iconSpan) {
        iconSpan.innerHTML = policy.aiEnabled ? SPARK_SVG : NATIVE_SVG;
      }
      const labelSpan = genBtn.querySelector(".cx-tg-web-menuitem-label");
      if (labelSpan) {
        labelSpan.textContent = policy.aiEnabled
          ? policy.titleOrigin === "ai"
            ? copy.menuRegenerate
            : copy.menuGenerate
          : copy.menuGenerateNative;
      }
    }

    const modeBtn = group.querySelector('[data-cx-tg-role="mode"]');
    if (modeBtn) {
      modeBtn.dataset.ai = String(policy.aiEnabled);
      modeBtn.setAttribute("aria-checked", String(policy.aiEnabled));
      const iconSpan = modeBtn.querySelector(".cx-tg-web-menuitem-icon");
      if (iconSpan) {
        iconSpan.innerHTML = policy.aiEnabled ? TOGGLE_ON_SVG : TOGGLE_OFF_SVG;
      }
      const labelSpan = modeBtn.querySelector(".cx-tg-web-menuitem-label");
      if (labelSpan) {
        labelSpan.textContent = policy.aiEnabled ? copy.menuUseNative : copy.menuUseAi;
      }
      const pillSpan = modeBtn.querySelector(".cx-tg-web-menuitem-pill");
      if (pillSpan) {
        const isZhLocale = String(getLocale(doc)).toLowerCase().startsWith("zh");
        pillSpan.textContent = policy.aiEnabled ? "AI" : isZhLocale ? "原生" : "Native";
      }
    }
  }

  function buildSessionMenuGroup(menu, threadId, title) {
    const copy = t().inline;
    const policy = resolveSessionTitlePolicy(settings, sessionPrefs[threadId], {
      currentTitle: title,
    });
    const nativeItem = menu.querySelector('button[role="menuitem"]:not([data-cx-tg-menuitem])');
    const nativeIcon = nativeItem?.querySelector("span");
    const nativeLabel = nativeItem?.querySelectorAll("span")?.[1];

    const group = doc.createElement("div");
    group.className = "cx-tg-web-menu-group";
    group.setAttribute(
      MENU_GROUP_ATTR,
      `${threadId}:${policy.aiEnabled}:${policy.generatedOnce}:${policy.titleOrigin}`,
    );
    group.dataset.cxTgThreadId = threadId;
    group.dataset.cxTgTitle = title || "";

    const sepTop = doc.createElement("div");
    sepTop.className = "cx-tg-web-menu-sep";
    sepTop.setAttribute("role", "separator");

    const makeItem = ({ roleAttr = "menuitem", itemRole, iconHtml, label, pillText, aiState, closeOnClick, onClick }) => {
      const btn = doc.createElement("button");
      btn.type = "button";
      btn.setAttribute("role", roleAttr);
      btn.setAttribute("data-cx-tg-menuitem", "1");
      btn.setAttribute("data-cx-tg-role", itemRole);
      if (aiState !== undefined) {
        btn.dataset.ai = String(aiState);
        btn.setAttribute("aria-checked", String(aiState));
      }
      btn.className = [nativeItem?.className || "", "cx-tg-web-menuitem"].filter(Boolean).join(" ");

      const iconSpan = doc.createElement("span");
      iconSpan.className = [nativeIcon?.className || "", "cx-tg-web-menuitem-icon"].filter(Boolean).join(" ");
      iconSpan.innerHTML = iconHtml;

      const labelSpan = doc.createElement("span");
      labelSpan.className = [nativeLabel?.className || "", "cx-tg-web-menuitem-label"].filter(Boolean).join(" ");
      labelSpan.textContent = label;

      btn.append(iconSpan, labelSpan);
      if (pillText !== undefined) {
        const pill = doc.createElement("span");
        pill.className = "cx-tg-web-menuitem-pill";
        pill.textContent = pillText;
        btn.append(pill);
      }

      btn.addEventListener("click", (event) => {
        event.preventDefault();
        event.stopPropagation();
        const activeId = group.dataset.cxTgThreadId || threadId;
        const activeTitle = group.dataset.cxTgTitle || title;
        onClick(activeId, activeTitle);
        if (closeOnClick) {
          doc.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        }
      });
      return btn;
    };

    const genBtn = makeItem({
      roleAttr: "menuitem",
      itemRole: "generate",
      iconHtml: policy.aiEnabled ? SPARK_SVG : NATIVE_SVG,
      label: policy.aiEnabled
        ? policy.titleOrigin === "ai"
          ? copy.menuRegenerate
          : copy.menuGenerate
        : copy.menuGenerateNative,
      aiState: policy.aiEnabled,
      closeOnClick: true,
      onClick: (id, tTitle) => void generateTitleForSession(id, tTitle),
    });

    const isZhLocale = String(getLocale(doc)).toLowerCase().startsWith("zh");
    const modeBtn = makeItem({
      roleAttr: "menuitemcheckbox",
      itemRole: "mode",
      iconHtml: policy.aiEnabled ? TOGGLE_ON_SVG : TOGGLE_OFF_SVG,
      label: policy.aiEnabled ? copy.menuUseNative : copy.menuUseAi,
      pillText: policy.aiEnabled ? "AI" : isZhLocale ? "原生" : "Native",
      aiState: policy.aiEnabled,
      closeOnClick: false,
      onClick: (id) => void toggleSessionMode(id),
    });

    group.append(sepTop, genBtn, modeBtn);
    return group;
  }

  function injectIntoMenu(menu) {
    if (api.signal.aborted) return;
    if (menu.closest('[role="menu"]') !== menu) return;

    const expanded = findExpandedSessionRow(doc);
    if (!expanded && hasExpandedNonSessionRow(doc)) return;
    let threadId = expanded?.threadId ?? menu.dataset.cxTgThreadId ?? null;
    let title = expanded ? extractRowTitle(expanded.row) : (menu.dataset.cxTgTitle || "");
    let confirmed = Boolean(expanded || menu.dataset.cxTgThreadId);

    if (!threadId && Date.now() - lastTrigger.at <= 2500 && lastTrigger.threadId) {
      threadId = lastTrigger.threadId;
      title = lastTrigger.title;
      confirmed = false;
    }
    if (!threadId || !isLikelySessionMenu(menu, confirmed)) return;

    // 在菜单打开期间缓存 threadId，避免菜单停留超过 2.5 秒后丢失目标会话
    menu.dataset.cxTgThreadId = threadId;
    if (title) menu.dataset.cxTgTitle = title;

    const container = menu.querySelector(':scope > [role="presentation"]') ?? menu;
    const policy = resolveSessionTitlePolicy(settings, sessionPrefs[threadId], {
      currentTitle: title,
    });
    const signature = `${threadId}:${policy.aiEnabled}:${policy.generatedOnce}:${policy.titleOrigin}`;
    const existing = container.querySelector(`[${MENU_GROUP_ATTR}]`);
    if (existing) {
      if (existing.getAttribute(MENU_GROUP_ATTR) === signature) return;
      // 原地更新图标、文案与状态徽标，不销毁重建按钮，彻底避免点击瞬间丢失事件或焦点
      updateSessionMenuGroup(existing, threadId, title);
      return;
    }

    const group = buildSessionMenuGroup(menu, threadId, title);
    // 精准插入在「删除会话」之前（位于「归档会话」与「删除会话」之间）
    const nativeItems = [...container.querySelectorAll('button[role="menuitem"]:not([data-cx-tg-menuitem])')];
    const deleteItem = nativeItems.find((btn) => /删除会话|delete\s+session/iu.test(btn.textContent || ""));
    const deleteAnchor = deleteItem?.closest("div");
    if (deleteAnchor && deleteAnchor !== container && container.contains(deleteAnchor)) {
      deleteAnchor.before(group);
    } else if (deleteItem) {
      deleteItem.before(group);
    } else {
      container.append(group);
    }
    mountedMenus.add(group);
  }

  function syncOpenMenus() {
    if (api.signal.aborted) return;
    for (const menu of doc.querySelectorAll('[role="menu"]')) {
      injectIntoMenu(menu);
    }
    for (const node of [...mountedMenus]) {
      if (!node.isConnected) mountedMenus.delete(node);
    }
  }

  function syncGitCommitButtons() {
    if (api.signal.aborted) return;
    const copy = t().inline;
    const textareas = settings.showInlineControls
      ? [...doc.querySelectorAll('[data-git-layout] textarea')]
      : [];
    const seen = new Set();

    for (const textarea of textareas) {
      const parent = textarea.parentElement;
      if (!parent || textarea.disabled) continue;
      seen.add(textarea);

      const existing = mountedGitButtons.get(textarea);
      if (existing && existing.container.isConnected) continue;
      existing?.dispose();

      const mounted = api.dom.mount(parent, "append");
      if (!mounted) continue;
      mounted.container.className = "cx-tg-git-btn-host";
      mounted.container.setAttribute(GIT_BTN_ATTR, "1");

      const btn = doc.createElement("button");
      btn.type = "button";
      btn.className = "cx-tg-git-btn";
      btn.title = copy.gitDraftTip;
      btn.setAttribute("aria-label", copy.gitDraftTip);
      btn.innerHTML = SPARK_SVG;
      btn.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (btn.dataset.busy === "true") return;
        btn.dataset.busy = "true";
        try {
          const repoPath = activeSession?.cwd || "";
          const result = await runStreamingJob(
            api,
            {
              task: "commit",
              locale: getLocale(doc),
              repoPath,
              gitScope: "auto",
              commitStyle: settings.commitStyle,
            },
            { streamMode: "complete" },
          );
          if (result?.text) {
            setNativeTextareaValue(textarea, result.text);
            showToast(copy.toastCommitFilled);
          }
        } catch (error) {
          showToast(error instanceof Error ? error.message : String(error));
        } finally {
          btn.dataset.busy = "false";
        }
      });
      mounted.container.append(btn);
      mountedGitButtons.set(textarea, mounted);
    }

    for (const [ta, mounted] of [...mountedGitButtons]) {
      if (!seen.has(ta) || !ta.isConnected) {
        mounted.dispose();
        mountedGitButtons.delete(ta);
      }
    }
  }

  function scheduleSync() {
    if (syncRaf || api.signal.aborted) return;
    syncRaf = window.requestAnimationFrame(() => {
      syncRaf = 0;
      syncSessionRowButtons();
      syncOpenMenus();
      syncGitCommitButtons();
    });
  }

  const recordPointer = (event) => {
    const menuItem = event.target?.closest?.('[role="menuitem"]:not([data-cx-tg-menuitem])');
    if (menuItem) {
      const menu = menuItem.closest('[role="menu"]');
      const menuThreadId = menu?.dataset?.cxTgThreadId;
      const text = (menuItem.textContent || "").trim();
      if (menuThreadId && /^(?:重命名|重命名会话|rename(?:\s+session)?)$/iu.test(text)) {
        pendingManualRename = {
          threadId: menuThreadId,
          prevTitle: menu.dataset.cxTgTitle || lastRowTitles.get(menuThreadId) || "",
          at: Date.now(),
        };
      }
      return;
    }
    const row = event.target?.closest?.(SESSION_ROW_SELECTOR);
    if (!row || row.hasAttribute("data-group-room-id")) return;
    const threadId = parseSessionIdFromRowKey(row.getAttribute("data-row-key") || "");
    if (!threadId) return;
    lastTrigger = { threadId, title: extractRowTitle(row), at: Date.now() };
  };

  doc.addEventListener("pointerdown", recordPointer, { capture: true, signal: api.signal });
  doc.addEventListener("contextmenu", recordPointer, { capture: true, signal: api.signal });

  const observer = new MutationObserver(() => scheduleSync());
  observer.observe(doc.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["class", "hidden", "aria-expanded", "data-state"],
  });

  // 同步当前激活会话到 widget 与共享后端
  const publishActiveSession = (session) => {
    const normalized = session
      ? {
          id: typeof session.id === "string" ? session.id : "",
          title: typeof session.title === "string" ? session.title : "",
          cwd: typeof session.cwd === "string" ? session.cwd : "",
          isBlank: Boolean(session.isBlank),
        }
      : null;
    activeSession = normalized;

    try {
      window.dispatchEvent(new CustomEvent(ACTIVE_SESSION_EVENT, { detail: normalized }));
    } catch {
      // 忽略自定义事件派发失败
    }

    const key = normalized ? `${normalized.id}|${normalized.title}|${normalized.cwd}` : "";
    if (key === lastSessionKey) return;
    lastSessionKey = key;

    if (reportTimer) window.clearTimeout(reportTimer);
    reportTimer = window.setTimeout(() => {
      void invokeBackend(api, "context.reportSession", normalized || {}).catch(() => undefined);
    }, 220);
  };

  try {
    publishActiveSession(api.session?.getActive?.() || null);
  } catch {
    // 忽略旧宿主缺省
  }

  const unsubSession = api.session?.onChange?.((s) => publishActiveSession(s));
  const unsubStorage = api.storage.onChange((next) => {
    settings = normalizeSettings({
      ...settings,
      ...(next && typeof next === "object" ? next : {}),
    });
    scheduleSync();
    void refreshPrefs();
  });

  window.addEventListener(
    PREFS_CHANGED_EVENT,
    (event) => {
      const detail = event?.detail;
      if (detail?.sessionPrefs && typeof detail.sessionPrefs === "object") {
        sessionPrefs = detail.sessionPrefs;
      }
      if (typeof detail?.titleTargetAvailable === "boolean") {
        titleTargetAvailable = detail.titleTargetAvailable;
      }
      if (detail?.refresh === true) {
        void refreshPrefs();
        return;
      }
      scheduleSync();
    },
    { signal: api.signal },
  );

  doc.addEventListener(
    "visibilitychange",
    () => {
      if (doc.visibilityState !== "hidden") {
        void refreshPrefs();
      }
    },
    { signal: api.signal },
  );

  // 轻量轮询同步后台 runAutoTitleSweep 完成状态与提供方可用性变化，避免生成完标题后行前 ✦ 残留至刷新
  prefsPollTimer = window.setInterval(() => {
    if (doc.visibilityState !== "hidden") {
      void refreshPrefs();
    }
  }, 8000);

  void refreshPrefs();
  scheduleSync();

  api.track(() => {
    observer.disconnect();
    unsubSession?.();
    unsubStorage?.();
    if (syncRaf) window.cancelAnimationFrame(syncRaf);
    if (reportTimer) window.clearTimeout(reportTimer);
    if (titleChangeRefreshTimer) window.clearTimeout(titleChangeRefreshTimer);
    if (toastTimer) window.clearTimeout(toastTimer);
    if (prefsPollTimer) window.clearInterval(prefsPollTimer);
    for (const [row] of [...mountedRowButtons]) removeRowButton(row);
    for (const [row] of [...mountedRowBadges]) removeRowBadge(row);
    for (const node of [...mountedMenus]) node.remove();
    mountedMenus.clear();
    for (const [, mounted] of [...mountedGitButtons]) mounted.dispose();
    mountedGitButtons.clear();
    toastMount?.dispose?.();
  });
}
