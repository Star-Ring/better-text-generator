/**
 * Codex Desktop 宿主注入经典脚本（define({ activate })）
 * - 不声明任何独占 slots，避免与侧栏树/归档等扩展冲突
 * - 侧栏顶层缩进行使用左侧 gutter 槽，置顶/平铺/子会话行迁至行尾 trailing，彻底消除图标叠盖
 * - 为已 AI 命名（紫色 ✦）与人工锁定（琥珀色 ✎）会话显示只读来源徽标，防误覆盖并捕获手动重命名
 * - 在会话更多菜单中提供 AI 生成标题与单会话 AI/原生切换
 */

define({
  activate(api) {
    const doc = document;
    const ROW_BTN_ATTR = "data-cx-tg-desktop-row-btn";
    const ROW_BADGE_ATTR = "data-cx-tg-desktop-title-badge";
    const MENU_GROUP_ATTR = "data-cx-tg-desktop-menu-group";
    const PREFS_EVENT = "cx-text-gen:prefs-changed";
    const SPARK_SVG =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/><path d="M19 3v2.5M20.25 4.25h-2.5"/></svg>';
    const MANUAL_SVG =
      '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17 3a2.85 2.85 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>';
    const NATIVE_SVG =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>';
    const TOGGLE_ON_SVG =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="7" width="19" height="10" rx="5" fill="currentColor" fill-opacity="0.18"/><circle cx="16" cy="12" r="2.8" fill="currentColor"/></svg>';
    const TOGGLE_OFF_SVG =
      '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2.5" y="7" width="19" height="10" rx="5"/><circle cx="8" cy="12" r="2.6" fill="currentColor" fill-opacity="0.72"/></svg>';

    let settings = {
      titleGenerationMode: "auto-first",
      showInlineControls: true,
      hideAfterFirstTitle: true,
    };
    let sessionPrefs = {};
    let titleTargetAvailable = false;
    let prefsPollTimer = 0;
    let titleChangeRefreshTimer = 0;
    let syncRaf = 0;
    const rowMap = new Map();
    const rowBtns = new Map();
    const rowBadges = new Map();
    const lastRowTitles = new Map();
    const busyThreads = new Set();
    const togglingThreads = new Set();
    const injectedMenus = new Set();
    let lastTrigger = { threadId: null, title: "", at: 0 };
    let pendingManualRename = null; // { threadId, prevTitle, at }

    function sanitizeJson(val) {
      if (val === null || val === undefined || typeof val === "function" || typeof val === "symbol") {
        return null;
      }
      if (typeof val === "number") return Number.isFinite(val) ? val : null;
      if (typeof val === "string" || typeof val === "boolean") return val;
      if (Array.isArray(val)) return val.map(sanitizeJson);
      const out = {};
      for (const [k, v] of Object.entries(val)) {
        if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
        out[k] = sanitizeJson(v);
      }
      return out;
    }

    async function invoke(method, params) {
      const res = await api.backend.invoke(method, params === undefined ? {} : sanitizeJson(params));
      if (res && typeof res === "object" && res.__btgError === true) {
        const err = new Error(res.message || "Extension backend call failed");
        err.code = res.code || "BACKEND_ERROR";
        throw err;
      }
      return res;
    }

    function isZh() {
      const lang = (doc.documentElement && doc.documentElement.lang) || navigator.language || "zh-CN";
      return String(lang).toLowerCase().startsWith("zh");
    }

    /**
     * 与 shared/contract.mjs 保持一致的标题来源推导逻辑（用于视觉区分 AI/人工标题与防误覆盖）
     */
    function resolveTitleOrigin(pref, currentTitle) {
      const p = pref || {};
      const title = typeof currentTitle === "string" ? currentTitle.trim() : "";
      const aiTitle = typeof p.aiTitle === "string" ? p.aiTitle.trim() : "";
      const nativeTitle = typeof p.nativeTitle === "string" ? p.nativeTitle.trim() : "";
      const manualTitle = typeof p.manualTitle === "string" ? p.manualTitle.trim() : "";
      const mode = p.mode === "ai" || p.mode === "native" ? p.mode : "inherit";
      const generatedOnce = Boolean(p.generatedOnce);

      const matchesManual = Boolean(manualTitle && (!title || title === manualTitle));
      const matchesAi = Boolean(aiTitle && (!title || title === aiTitle));
      const matchesNative = Boolean(nativeTitle && (!title || title === nativeTitle));

      if (matchesManual) return "manual";
      if (generatedOnce && matchesAi && mode !== "native") return "ai";
      if (generatedOnce && aiTitle && title && !matchesAi && !matchesNative) return "manual";
      if (mode === "native" && (matchesNative || !aiTitle)) return "native";
      if (generatedOnce && !aiTitle && mode !== "native") return "ai";
      return "unknown";
    }

    function policyFor(threadId, currentTitle) {
      const pref = (sessionPrefs && sessionPrefs[threadId]) || {};
      const override = pref.mode === "ai" || pref.mode === "native" ? pref.mode : "inherit";
      const globalMode = settings.titleGenerationMode || "auto-first";
      const effectiveMode =
        override === "native"
          ? "native"
          : override === "ai"
            ? globalMode === "auto-first"
              ? "auto-first"
              : "manual"
            : globalMode;
      const aiEnabled = effectiveMode !== "native";
      const generatedOnce = Boolean(pref.generatedOnce);
      const hidden = Boolean(pref.hidden);
      const hideAfter = settings.hideAfterFirstTitle !== false;
      const showInline = settings.showInlineControls !== false;
      const titleOrigin = resolveTitleOrigin(pref, currentTitle);
      const isManualProtected = titleOrigin === "manual";
      const hiddenByFirstGen = hideAfter && (titleOrigin === "ai" || generatedOnce || hidden);
      const showRowButton =
        showInline &&
        aiEnabled &&
        titleTargetAvailable &&
        !isManualProtected &&
        !hiddenByFirstGen;
      const rowBadge = !showInline
        ? null
        : isManualProtected
          ? "manual"
          : titleOrigin === "ai" && !showRowButton
            ? "ai"
            : null;
      return {
        aiEnabled,
        generatedOnce,
        titleOrigin,
        isManualProtected,
        rowBadge,
        showRowButton,
      };
    }

    function extractTitle(element) {
      const node = element.querySelector("[data-thread-title], [data-session-title]");
      const raw = (node && node.textContent) || element.textContent || "";
      return raw.replace(/\s+/g, " ").trim().slice(0, 180);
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
      const prev = (sessionPrefs && sessionPrefs[threadId]) || {};
      if (prev.manualTitle === title) return;
      sessionPrefs = Object.assign({}, sessionPrefs, {
        [threadId]: Object.assign({}, prev, {
          manualTitle: title,
          hidden: true,
          updatedAt: Date.now(),
        }),
      });
      syncRowButtons();
      syncMenus();
      try {
        const res = await invoke("sessionPrefs.markManual", { threadId, title });
        if (res && res.sessions) sessionPrefs = res.sessions;
        window.dispatchEvent(
          new CustomEvent(PREFS_EVENT, { detail: { sessionPrefs, titleTargetAvailable } }),
        );
        syncRowButtons();
        syncMenus();
      } catch (_err) {
        // 忽略瞬态同步失败
      }
    }

    async function refreshPrefs() {
      if (api.signal.aborted) return;
      try {
        const res = await invoke("sessionPrefs.list", {});
        if (api.signal.aborted) return;
        if (res && res.settings) settings = Object.assign({}, settings, res.settings);
        if (res && res.sessions) sessionPrefs = res.sessions;
        if (res && typeof res.titleTargetAvailable === "boolean") {
          titleTargetAvailable = res.titleTargetAvailable;
        }
        syncRowButtons();
        syncMenus();
      } catch (_err) {
        // 忽略启动期瞬态不可用
      }
    }

    async function generateTitle(threadId, fallbackText, forceAi) {
      if (!threadId || busyThreads.has(threadId)) return;
      const policy = policyFor(threadId);
      const useNative = !forceAi && !policy.aiEnabled;
      busyThreads.add(threadId);
      syncRowButtons();
      try {
        const res = await invoke(
          useNative ? "session.generateNativeTitleNow" : "session.generateTitleNow",
          {
            threadId,
            locale: isZh() ? "zh-CN" : "en",
            fallbackText: fallbackText || "",
          },
        );
        if (res && res.sessions) sessionPrefs = res.sessions;
        window.dispatchEvent(
          new CustomEvent(PREFS_EVENT, { detail: { sessionPrefs, titleTargetAvailable } }),
        );
      } catch (err) {
        if (
          err &&
          (err.code === "AUTH_ERROR" ||
            err.code === "NO_MODEL_CONFIGURED" ||
            err.code === "PROVIDER_DISABLED" ||
            err.code === "PROVIDER_NOT_FOUND")
        ) {
          titleTargetAvailable = false;
          void refreshPrefs();
        }
      } finally {
        busyThreads.delete(threadId);
        syncRowButtons();
        syncMenus();
      }
    }

    async function toggleSessionMode(threadId) {
      if (!threadId || togglingThreads.has(threadId)) return;
      togglingThreads.add(threadId);
      const prevPref = sessionPrefs[threadId] ? Object.assign({}, sessionPrefs[threadId]) : null;
      const policy = policyFor(threadId);
      const nextMode = policy.aiEnabled ? "native" : "ai";
      const payload =
        nextMode === "ai"
          ? { threadId, mode: "ai", generatedOnce: false, hidden: false, applyTitle: true }
          : { threadId, mode: "native", hidden: true, applyTitle: true };

      sessionPrefs = Object.assign({}, sessionPrefs, {
        [threadId]: {
          mode: nextMode,
          generatedOnce: nextMode === "ai" ? false : Boolean(prevPref && prevPref.generatedOnce),
          hidden: nextMode === "native",
          nativeTitle: (prevPref && prevPref.nativeTitle) || "",
          aiTitle: (prevPref && prevPref.aiTitle) || "",
          manualTitle: "",
          updatedAt: Date.now(),
        },
      });
      syncRowButtons();
      syncMenus();

      try {
        const res = await invoke("sessionPrefs.set", payload);
        if (res && res.sessions) sessionPrefs = res.sessions;
        window.dispatchEvent(
          new CustomEvent(PREFS_EVENT, { detail: { sessionPrefs, titleTargetAvailable } }),
        );
        syncRowButtons();
        syncMenus();
      } catch (_err) {
        if (prevPref) {
          sessionPrefs = Object.assign({}, sessionPrefs, { [threadId]: prevPref });
        } else {
          const reverted = Object.assign({}, sessionPrefs);
          delete reverted[threadId];
          sessionPrefs = reverted;
        }
        syncRowButtons();
        syncMenus();
      } finally {
        togglingThreads.delete(threadId);
      }
    }

    function removeRowButton(element) {
      const old = rowBtns.get(element);
      if (old) {
        old.el.remove();
        rowBtns.delete(element);
      }
    }

    function removeRowBadge(element) {
      const old = rowBadges.get(element);
      if (old) {
        old.el.remove();
        rowBadges.delete(element);
      }
    }

    /**
     * 决定 Desktop 侧栏落位：
     * - 顶层缩进行（padStart >= 24 且非嵌套子会话）走左侧留白槽 gutter
     * - 置顶 / 平铺 / 子会话行一律走 trailing（绝不覆盖智能体图标）
     */
    function resolveDesktopPlacement(element) {
      const style = window.getComputedStyle(element);
      const padStart = Number.parseFloat(style.paddingInlineStart || style.paddingLeft || "0") || 0;
      const depth = Number.parseInt(element.getAttribute("data-thread-depth") || "0", 10) || 0;
      return {
        placement: padStart >= 24 && depth === 0 ? "gutter" : "trailing",
        nested: depth > 0,
      };
    }

    function resolveDesktopButtonMount(element, placement) {
      if (placement === "gutter") {
        const main = element.querySelector('[class*="sessionMain"]');
        const titleAnchor = element.querySelector("[data-thread-title], [data-session-title]");
        const parent = main || (titleAnchor && titleAnchor.parentElement) || element;
        return { parent, position: "prepend", inRowActions: false };
      }
      const rowActions = element.querySelector("[data-row-actions]");
      if (rowActions) {
        return { parent: rowActions, position: "prepend", inRowActions: true };
      }
      const main = element.querySelector('[class*="sessionMain"]');
      const titleAnchor = element.querySelector("[data-thread-title], [data-session-title]");
      const parent = main || (titleAnchor && titleAnchor.parentElement) || element;
      return { parent, position: "append", inRowActions: false };
    }

    function resolveDesktopBadgeMount(element, placement) {
      if (placement === "gutter") {
        const main = element.querySelector('[class*="sessionMain"]');
        const titleAnchor = element.querySelector("[data-thread-title], [data-session-title]");
        const parent = main || (titleAnchor && titleAnchor.parentElement) || element;
        return { parent, position: "prepend" };
      }
      const titleGroup = element.querySelector('[class*="titleGroup"]');
      const titleAnchor = element.querySelector("[data-thread-title], [data-session-title]");
      const parent = titleGroup || (titleAnchor && titleAnchor.parentElement) || element;
      return { parent, position: "append" };
    }

    function rowButtonTip(zh, policy, busy) {
      if (busy) return zh ? "正在生成标题…" : "Generating title…";
      if (policy.titleOrigin === "ai") {
        return zh ? "AI 生成的标题 · 点击重新生成" : "AI-generated title · Click to regenerate";
      }
      if (policy.titleOrigin === "native") {
        return zh ? "原生自动标题 · 点击用 AI 重新生成" : "Native auto title · Click to generate AI title";
      }
      return zh ? "未标记标题 · 点击用 AI 生成会话标题" : "Untagged title · Click to generate AI session title";
    }

    function syncRowButtons() {
      if (api.signal.aborted) return;
      const zh = isZh();
      let detectedTitleMutation = false;

      for (const [element, info] of rowMap.entries()) {
        if (!element.isConnected || !info.threadId) {
          removeRowButton(element);
          removeRowBadge(element);
          continue;
        }

        const threadId = info.threadId;
        const rowTitle = extractTitle(element);
        info.title = rowTitle;

        const prevTitle = lastRowTitles.get(threadId);
        if (prevTitle !== undefined && prevTitle !== rowTitle) {
          detectedTitleMutation = true;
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

        const policy = policyFor(threadId, rowTitle);
        const busy = busyThreads.has(threadId);
        const { placement, nested } = resolveDesktopPlacement(element);

        // 1. 可点击的 AI 标题生成按键（不覆盖智能体图标）
        if (!policy.showRowButton && !busy) {
          removeRowButton(element);
        } else {
          const spec = resolveDesktopButtonMount(element, placement);
          const tip = rowButtonTip(zh, policy, busy);
          const existing = rowBtns.get(element);
          if (
            existing &&
            existing.el.isConnected &&
            existing.parent === spec.parent &&
            existing.placement === placement
          ) {
            existing.el.dataset.placement = placement;
            existing.el.dataset.nested = String(nested);
            existing.el.dataset.inActions = String(spec.inRowActions);
            existing.el.dataset.busy = String(busy);
            existing.el.dataset.origin = policy.titleOrigin;
            existing.el.disabled = busy;
            existing.el.title = tip;
            existing.el.setAttribute("aria-label", tip);
          } else {
            removeRowButton(element);
            const btn = doc.createElement("button");
            btn.type = "button";
            btn.className = "cx-tg-desktop-row-btn";
            btn.setAttribute(ROW_BTN_ATTR, threadId);
            btn.dataset.placement = placement;
            btn.dataset.nested = String(nested);
            btn.dataset.inActions = String(spec.inRowActions);
            btn.dataset.busy = String(busy);
            btn.dataset.origin = policy.titleOrigin;
            btn.disabled = busy;
            btn.title = tip;
            btn.setAttribute("aria-label", tip);
            btn.innerHTML = SPARK_SVG;
            btn.addEventListener("click", (ev) => {
              ev.preventDefault();
              ev.stopPropagation();
              void generateTitle(threadId, extractTitle(element));
            });
            if (placement === "gutter" && window.getComputedStyle(spec.parent).position === "static") {
              spec.parent.classList.add("cx-tg-desktop-row-anchor");
            }
            api.dom.mount(btn, spec.parent, spec.position);
            rowBtns.set(element, { el: btn, parent: spec.parent, placement });
          }
        }

        // 2. 只读标题来源徽标（紫色 ✦ = AI 生成；琥珀色 ✎ = 人工设置）
        const badgeKind = busy ? null : policy.rowBadge;
        if (!badgeKind) {
          removeRowBadge(element);
        } else {
          const spec = resolveDesktopBadgeMount(element, placement);
          const badgeTip =
            badgeKind === "manual"
              ? zh
                ? "人工设置的标题（已保护不自动覆盖，可在「更多」菜单主动生成）"
                : "Manually set title (protected from auto-overwrite; trigger AI in More menu)"
              : zh
                ? "AI 生成的标题（可在「更多」菜单重新生成或切回原生）"
                : "AI-generated title (regenerate or switch to native in More menu)";
          const existingBadge = rowBadges.get(element);
          if (
            existingBadge &&
            existingBadge.el.isConnected &&
            existingBadge.parent === spec.parent &&
            existingBadge.placement === placement
          ) {
            existingBadge.el.dataset.placement = placement;
            existingBadge.el.dataset.nested = String(nested);
            if (existingBadge.el.dataset.origin !== badgeKind) {
              existingBadge.el.dataset.origin = badgeKind;
              existingBadge.el.setAttribute(ROW_BADGE_ATTR, badgeKind);
              existingBadge.el.innerHTML = badgeKind === "manual" ? MANUAL_SVG : SPARK_SVG;
            }
            existingBadge.el.title = badgeTip;
            existingBadge.el.setAttribute("aria-label", badgeTip);
          } else {
            removeRowBadge(element);
            const glyph = doc.createElement("span");
            glyph.className = "cx-tg-desktop-row-badge";
            glyph.setAttribute(ROW_BADGE_ATTR, badgeKind);
            glyph.dataset.origin = badgeKind;
            glyph.dataset.placement = placement;
            glyph.dataset.nested = String(nested);
            glyph.title = badgeTip;
            glyph.setAttribute("aria-label", badgeTip);
            glyph.innerHTML = badgeKind === "manual" ? MANUAL_SVG : SPARK_SVG;
            if (placement === "gutter" && window.getComputedStyle(spec.parent).position === "static") {
              spec.parent.classList.add("cx-tg-desktop-row-anchor");
            }
            api.dom.mount(glyph, spec.parent, spec.position);
            rowBadges.set(element, { el: glyph, parent: spec.parent, placement });
          }
        }
      }

      if (detectedTitleMutation) {
        schedulePrefsRefresh();
      }
    }

    function findActiveRow() {
      for (const [element, info] of rowMap.entries()) {
        if (!element.isConnected || !info.threadId) continue;
        if (
          element.querySelector(
            'button[aria-haspopup="menu"][aria-expanded="true"], [data-state="open"][aria-haspopup="menu"]',
          )
        ) {
          return info;
        }
      }
      if (lastTrigger.threadId && Date.now() - lastTrigger.at <= 2500) {
        return lastTrigger;
      }
      return null;
    }

    function isSessionMenu(menu, confirmed) {
      if (menu.classList && menu.classList.contains("settings-extensions-menu--sort")) return false;
      if (menu.closest && menu.closest("[data-git-layout]")) return false;
      const items = Array.from(menu.querySelectorAll('[role="menuitem"]'));
      if (!items.length) return false;
      if (confirmed) return true;
      const text = items.map((el) => el.textContent || "").join("\n");
      return /归档|取消归档|删除会话|重命名|archive|delete session|rename/i.test(text);
    }

    function updateDesktopMenuGroup(group, threadId, title) {
      const zh = isZh();
      const policy = policyFor(threadId, title);
      const sig = `${threadId}:${policy.aiEnabled}:${policy.generatedOnce}:${policy.titleOrigin}`;
      group.setAttribute(MENU_GROUP_ATTR, sig);
      group.dataset.cxTgThreadId = threadId;
      group.dataset.cxTgTitle = title || "";

      const gen = group.querySelector('[data-cx-tg-role="generate"]');
      if (gen) {
        gen.dataset.ai = String(policy.aiEnabled);
        const icon = gen.querySelector(".cx-tg-desktop-menuitem-icon");
        if (icon) icon.innerHTML = policy.aiEnabled ? SPARK_SVG : NATIVE_SVG;
        const span = gen.querySelector(".cx-tg-desktop-menuitem-label");
        if (span) {
          span.textContent = policy.aiEnabled
            ? policy.titleOrigin === "ai"
              ? zh ? "AI 重新生成标题" : "Regenerate AI Title"
              : zh ? "AI 生成标题" : "Generate AI Title"
            : zh ? "用原生方式生成标题" : "Generate Native Title";
        }
      }

      const toggle = group.querySelector('[data-cx-tg-role="mode"]');
      if (toggle) {
        toggle.dataset.ai = String(policy.aiEnabled);
        toggle.setAttribute("aria-checked", String(policy.aiEnabled));
        const icon = toggle.querySelector(".cx-tg-desktop-menuitem-icon");
        if (icon) icon.innerHTML = policy.aiEnabled ? TOGGLE_ON_SVG : TOGGLE_OFF_SVG;
        const label = toggle.querySelector(".cx-tg-desktop-menuitem-label");
        if (label) {
          label.textContent = policy.aiEnabled
            ? zh ? "此会话标题：AI（点击改用原生）" : "Session Title: AI (Use Native)"
            : zh ? "此会话标题：原生（点击启用 AI）" : "Session Title: Native (Use AI)";
        }
        const pill = toggle.querySelector(".cx-tg-desktop-menuitem-pill");
        if (pill) pill.textContent = policy.aiEnabled ? "AI" : zh ? "原生" : "Native";
      }
    }

    function syncMenus() {
      if (api.signal.aborted) return;
      const active = findActiveRow();
      for (const menu of doc.querySelectorAll('[role="menu"]')) {
        const threadId = (active && active.threadId) || menu.dataset.cxTgThreadId || "";
        const title = (active && active.title) || menu.dataset.cxTgTitle || "";
        if (!threadId || !isSessionMenu(menu, true)) continue;
        menu.dataset.cxTgThreadId = threadId;
        if (title) menu.dataset.cxTgTitle = title;

        const container = menu.querySelector(':scope > [role="presentation"]') || menu;
        const policy = policyFor(threadId, title);
        const sig = `${threadId}:${policy.aiEnabled}:${policy.generatedOnce}:${policy.titleOrigin}`;
        const existing = container.querySelector(`[${MENU_GROUP_ATTR}]`);
        if (existing) {
          if (existing.getAttribute(MENU_GROUP_ATTR) === sig) continue;
          updateDesktopMenuGroup(existing, threadId, title);
          continue;
        }
        const zh = isZh();
        const group = doc.createElement("div");
        group.className = "cx-tg-desktop-menu-group";
        group.setAttribute(MENU_GROUP_ATTR, sig);
        group.dataset.cxTgThreadId = threadId;
        group.dataset.cxTgTitle = title;

        const sep = doc.createElement("div");
        sep.className = "cx-tg-desktop-menu-sep";
        sep.setAttribute("role", "separator");

        const gen = doc.createElement("button");
        gen.type = "button";
        gen.setAttribute("role", "menuitem");
        gen.setAttribute("data-cx-tg-menuitem", "1");
        gen.setAttribute("data-cx-tg-role", "generate");
        gen.dataset.ai = String(policy.aiEnabled);
        gen.className = "cx-tg-desktop-menuitem";
        gen.innerHTML = `<span class="cx-tg-desktop-menuitem-icon">${
          policy.aiEnabled ? SPARK_SVG : NATIVE_SVG
        }</span><span class="cx-tg-desktop-menuitem-label">${
          policy.aiEnabled
            ? policy.titleOrigin === "ai"
              ? zh ? "AI 重新生成标题" : "Regenerate AI Title"
              : zh ? "AI 生成标题" : "Generate AI Title"
            : zh ? "用原生方式生成标题" : "Generate Native Title"
        }</span>`;
        gen.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void generateTitle(group.dataset.cxTgThreadId || threadId, group.dataset.cxTgTitle || title);
          doc.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
        });

        const toggle = doc.createElement("button");
        toggle.type = "button";
        toggle.setAttribute("role", "menuitemcheckbox");
        toggle.setAttribute("aria-checked", String(policy.aiEnabled));
        toggle.setAttribute("data-cx-tg-menuitem", "1");
        toggle.setAttribute("data-cx-tg-role", "mode");
        toggle.dataset.ai = String(policy.aiEnabled);
        toggle.className = "cx-tg-desktop-menuitem";
        toggle.innerHTML = `<span class="cx-tg-desktop-menuitem-icon">${
          policy.aiEnabled ? TOGGLE_ON_SVG : TOGGLE_OFF_SVG
        }</span><span class="cx-tg-desktop-menuitem-label">${
          policy.aiEnabled
            ? zh ? "此会话标题：AI（点击改用原生）" : "Session Title: AI (Use Native)"
            : zh ? "此会话标题：原生（点击启用 AI）" : "Session Title: Native (Use AI)"
        }</span><span class="cx-tg-desktop-menuitem-pill">${policy.aiEnabled ? "AI" : zh ? "原生" : "Native"}</span>`;
        toggle.addEventListener("click", (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          void toggleSessionMode(group.dataset.cxTgThreadId || threadId);
        });

        group.append(sep, gen, toggle);
        const items = Array.from(container.querySelectorAll('[role="menuitem"]:not([data-cx-tg-menuitem])'));
        const del = items.find((el) => /删除会话|delete\s+session/i.test(el.textContent || ""));
        const anchor = del && del.closest("div");
        if (anchor && anchor !== container && container.contains(anchor)) {
          anchor.before(group);
        } else if (del) {
          del.before(group);
        } else {
          container.append(group);
        }
        injectedMenus.add(group);
      }
      for (const node of Array.from(injectedMenus)) {
        if (!node.isConnected) injectedMenus.delete(node);
      }
    }

    function scheduleSync() {
      if (syncRaf || api.signal.aborted) return;
      syncRaf = window.requestAnimationFrame(() => {
        syncRaf = 0;
        syncRowButtons();
        syncMenus();
      });
    }

    const stopRows = api.sidebar.observeRows((rows) => {
      const activeEls = new Set();
      for (const row of rows) {
        if (!row.element || !row.threadId) continue;
        activeEls.add(row.element);
        rowMap.set(row.element, { threadId: row.threadId, title: extractTitle(row.element) });
      }
      for (const el of Array.from(rowMap.keys())) {
        if (!activeEls.has(el)) {
          rowMap.delete(el);
          removeRowButton(el);
          removeRowBadge(el);
        }
      }
      syncRowButtons();
    });

    const onPointer = (ev) => {
      const menuItem = ev.target && ev.target.closest && ev.target.closest('[role="menuitem"]:not([data-cx-tg-menuitem])');
      if (menuItem) {
        const menu = menuItem.closest('[role="menu"]');
        const menuThreadId = menu && menu.dataset && menu.dataset.cxTgThreadId;
        const text = (menuItem.textContent || "").trim();
        if (menuThreadId && /^(?:重命名|重命名会话|rename(?:\s+session)?)$/i.test(text)) {
          pendingManualRename = {
            threadId: menuThreadId,
            prevTitle: (menu.dataset && menu.dataset.cxTgTitle) || lastRowTitles.get(menuThreadId) || "",
            at: Date.now(),
          };
        }
        return;
      }
      for (const [el, info] of rowMap.entries()) {
        if (el.contains(ev.target)) {
          lastTrigger = { threadId: info.threadId, title: extractTitle(el), at: Date.now() };
          break;
        }
      }
    };
    doc.addEventListener("pointerdown", onPointer, { capture: true, signal: api.signal });

    const observer = new MutationObserver(() => scheduleSync());
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "hidden", "aria-expanded", "data-state"],
    });

    const stopStorage = api.storage.onChange((next) => {
      if (next && typeof next === "object") {
        settings = Object.assign({}, settings, next);
        syncRowButtons();
        syncMenus();
        void refreshPrefs();
      }
    });

    window.addEventListener(
      PREFS_EVENT,
      (ev) => {
        const detail = ev && ev.detail;
        if (detail && detail.sessionPrefs && typeof detail.sessionPrefs === "object") {
          sessionPrefs = detail.sessionPrefs;
        }
        if (detail && typeof detail.titleTargetAvailable === "boolean") {
          titleTargetAvailable = detail.titleTargetAvailable;
        }
        if (detail && detail.refresh === true) {
          void refreshPrefs();
          return;
        }
        syncRowButtons();
        syncMenus();
      },
      { signal: api.signal },
    );

    doc.addEventListener(
      "visibilitychange",
      () => {
        if (doc.visibilityState !== "hidden") void refreshPrefs();
      },
      { signal: api.signal },
    );

    prefsPollTimer = window.setInterval(() => {
      if (doc.visibilityState !== "hidden") void refreshPrefs();
    }, 8000);

    void refreshPrefs();

    api.track(() => {
      stopRows();
      stopStorage();
      observer.disconnect();
      if (syncRaf) window.cancelAnimationFrame(syncRaf);
      if (titleChangeRefreshTimer) window.clearTimeout(titleChangeRefreshTimer);
      if (prefsPollTimer) window.clearInterval(prefsPollTimer);
      for (const el of Array.from(rowBtns.keys())) removeRowButton(el);
      for (const el of Array.from(rowBadges.keys())) removeRowBadge(el);
      for (const node of injectedMenus) node.remove();
      injectedMenus.clear();
    });
  },
});
