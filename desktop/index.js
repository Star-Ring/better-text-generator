/**
 * Codex Desktop 宿主注入经典脚本（define({ activate })）
 * - 不声明任何独占 slots，避免与侧栏树/归档等扩展冲突
 * - 在侧栏会话行前提供可隐藏的首次 AI 标题生成按键，在会话更多菜单中提供 AI 生成与单会话 AI/原生切换
 */

define({
  activate(api) {
    const doc = document;
    const ROW_BTN_ATTR = "data-cx-tg-desktop-row-btn";
    const MENU_GROUP_ATTR = "data-cx-tg-desktop-menu-group";
    const PREFS_EVENT = "cx-text-gen:prefs-changed";
    const SPARK_SVG =
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/></svg>';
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
    const rowMap = new Map();
    const rowBtns = new Map();
    const busyThreads = new Set();
    const togglingThreads = new Set();
    const injectedMenus = new Set();
    let lastTrigger = { threadId: null, title: "", at: 0 };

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

    function invoke(method, params) {
      return api.backend.invoke(method, params === undefined ? {} : sanitizeJson(params));
    }

    function isZh() {
      const lang = (doc.documentElement && doc.documentElement.lang) || navigator.language || "zh-CN";
      return String(lang).toLowerCase().startsWith("zh");
    }

    function policyFor(threadId) {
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
      const showRowButton =
        settings.showInlineControls !== false && aiEnabled && !(hideAfter && (generatedOnce || hidden));
      return { aiEnabled, generatedOnce, showRowButton };
    }

    function extractTitle(element) {
      const node = element.querySelector("[data-thread-title], [data-session-title]");
      const raw = (node && node.textContent) || element.textContent || "";
      return raw.replace(/\s+/g, " ").trim().slice(0, 180);
    }

    async function refreshPrefs() {
      if (api.signal.aborted) return;
      try {
        const res = await invoke("sessionPrefs.list", {});
        if (res && res.settings) settings = Object.assign({}, settings, res.settings);
        if (res && res.sessions) sessionPrefs = res.sessions;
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
        window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: { sessionPrefs } }));
      } catch (_err) {
        // 忽略错误，避免干扰宿主界面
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
          updatedAt: Date.now(),
        },
      });
      syncRowButtons();
      syncMenus();

      try {
        const res = await invoke("sessionPrefs.set", payload);
        if (res && res.sessions) sessionPrefs = res.sessions;
        window.dispatchEvent(new CustomEvent(PREFS_EVENT, { detail: { sessionPrefs } }));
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

    function syncRowButtons() {
      if (api.signal.aborted) return;
      const tip = isZh() ? "AI 生成会话标题（首次生成后可自动隐藏）" : "Generate AI session title";
      for (const [element, info] of rowMap.entries()) {
        if (!element.isConnected || !info.threadId) {
          const old = rowBtns.get(element);
          if (old) {
            old.remove();
            rowBtns.delete(element);
          }
          continue;
        }
        const policy = policyFor(info.threadId);
        const busy = busyThreads.has(info.threadId);
        if (!policy.showRowButton && !busy) {
          const old = rowBtns.get(element);
          if (old) {
            old.remove();
            rowBtns.delete(element);
          }
          continue;
        }
        let btn = rowBtns.get(element);
        if (!btn || !btn.isConnected) {
          btn = doc.createElement("button");
          btn.type = "button";
          btn.className = "cx-tg-desktop-row-btn";
          btn.setAttribute(ROW_BTN_ATTR, info.threadId);
          btn.title = tip;
          btn.setAttribute("aria-label", tip);
          btn.innerHTML = SPARK_SVG;
          btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            void generateTitle(info.threadId, extractTitle(element));
          });
          const anchor = element.querySelector("[data-thread-title]") || element;
          const parent = anchor.parentElement || element;
          api.dom.mount(btn, parent, "prepend");
          rowBtns.set(element, btn);
        }
        btn.dataset.busy = String(busy);
        btn.disabled = busy;
      }
    }

    function findActiveRow() {
      for (const [element, info] of rowMap.entries()) {
        if (!element.isConnected || !info.threadId) continue;
        if (element.querySelector('button[aria-haspopup="menu"][aria-expanded="true"], [data-state="open"][aria-haspopup="menu"]')) {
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
      const policy = policyFor(threadId);
      const sig = `${threadId}:${policy.aiEnabled}:${policy.generatedOnce}`;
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
            ? policy.generatedOnce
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
        const policy = policyFor(threadId);
        const sig = `${threadId}:${policy.aiEnabled}:${policy.generatedOnce}`;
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
        gen.setAttribute("data-cx-tg-role", "generate");
        gen.dataset.ai = String(policy.aiEnabled);
        gen.className = "cx-tg-desktop-menuitem";
        gen.innerHTML = `<span class="cx-tg-desktop-menuitem-icon">${
          policy.aiEnabled ? SPARK_SVG : NATIVE_SVG
        }</span><span class="cx-tg-desktop-menuitem-label">${
          policy.aiEnabled
            ? policy.generatedOnce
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
        const items = Array.from(container.querySelectorAll('[role="menuitem"]'));
        const del = items.find((el) => /删除会话|delete\s+session/i.test(el.textContent || ""));
        const anchor = (del && del.closest("div")) || del;
        if (anchor && anchor.parentElement === container) container.insertBefore(group, anchor);
        else container.append(group);
        injectedMenus.add(group);
      }
      for (const node of Array.from(injectedMenus)) {
        if (!node.isConnected) injectedMenus.delete(node);
      }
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
          const old = rowBtns.get(el);
          if (old) {
            old.remove();
            rowBtns.delete(el);
          }
        }
      }
      syncRowButtons();
    });

    const onPointer = (ev) => {
      for (const [el, info] of rowMap.entries()) {
        if (el.contains(ev.target)) {
          lastTrigger = { threadId: info.threadId, title: extractTitle(el), at: Date.now() };
          break;
        }
      }
    };
    doc.addEventListener("pointerdown", onPointer, { capture: true, signal: api.signal });

    const observer = new MutationObserver(() => syncMenus());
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
      }
    });

    void refreshPrefs();

    api.track(() => {
      stopRows();
      stopStorage();
      observer.disconnect();
      for (const btn of rowBtns.values()) btn.remove();
      rowBtns.clear();
      for (const node of injectedMenus) node.remove();
      injectedMenus.clear();
    });
  },
});
