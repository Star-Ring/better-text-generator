/**
 * CodexHost 文本生成器跨端主窗口挂件（Desktop 与 Web 共享同一份 ESM）
 * 1. 可自由拖动悬浮胶囊（默认像番茄钟一样贴边半隐藏，悬停滑出，靠近左右边缘自动吸附并记忆位置）
 * 2. 可隐藏的输入框工具栏极简 ✦ 按键（对齐提示词增强风格，停靠在 + 旁，不与其冲突；支持一键生成当前会话首题并在完成后自动隐藏首题提示）
 * 3. 根覆盖层保持 pointer-events: none，仅交互区域开启 pointer-events: auto
 */

import { copyToClipboard, escapeHtml, invokeBackend, runStreamingJob } from "../shared/client.mjs";
import { normalizeSettings, resolveSessionTitlePolicy } from "../shared/contract.mjs";
import { fmt, getCopy } from "../shared/i18n.mjs";

const SPARK_SVG = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8L12 3z"/><path d="M19 3v2.5M20.25 4.25h-2.5"/></svg>`;
const CLOSE_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
const ACTIVE_SESSION_EVENT = "cx-text-gen:active-session";
const PREFS_CHANGED_EVENT = "cx-text-gen:prefs-changed";
const POSITION_KEY = "codexhost.better-text-generator.widget-pos.v1";
const LEGACY_POSITION_KEY = "codexhost.text-generator.widget-pos.v1";
const SNAP_DISTANCE = 32;
const DRAG_THRESHOLD = 5;
const PANEL_GAP = 10;
const IDLE_PEEK_PX = 40;
const COMPOSER_BTN_ATTR = "data-cx-tg-composer-btn";

const COMPOSER_SURFACES = {
  web: {
    card: "[data-composer-card]",
    editor: "[data-composer-input]",
    anchor: '[data-composer-tools] > [data-toolbar-fixed="start"], [data-composer-tools] [data-toolbar-fixed="start"]',
  },
  desktop: {
    card: "[data-codex-composer-root]",
    editor: "[data-codex-composer], .ProseMirror[role=textbox]",
    anchor: '[data-composer-leading-controls] [data-composer-navigation-target="add-context"]',
  },
};

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function readSavedPosition(win) {
  try {
    const raw = JSON.parse(
      win.localStorage.getItem(POSITION_KEY) || win.localStorage.getItem(LEGACY_POSITION_KEY) || "null",
    );
    if (Number.isFinite(raw?.x) && Number.isFinite(raw?.y)) {
      const dock = raw.dock === "left" || raw.dock === "right" ? raw.dock : "";
      return { x: raw.x, y: raw.y, dock };
    }
  } catch {
    // localStorage 不可用时使用默认贴右边位置
  }
  return { x: 0, y: Infinity, dock: "right" };
}

function savePosition(win, pos) {
  try {
    win.localStorage.setItem(POSITION_KEY, JSON.stringify(pos));
  } catch {
    // 忽略持久化失败
  }
}

function isVisible(el) {
  if (!el || !el.isConnected) return false;
  if (!el.getClientRects().length) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const view = el.ownerDocument?.defaultView;
  return Boolean(view && view.getComputedStyle(el).visibility === "visible");
}

function findComposerAnchor(doc, hostTarget) {
  const order = hostTarget === "desktop" ? ["desktop", "web"] : ["web", "desktop"];
  for (const name of order) {
    const { card, editor, anchor } = COMPOSER_SURFACES[name];
    for (const container of doc.querySelectorAll(card)) {
      if (container.closest("[data-codex-composer-request], [data-codex-composer-request-navigation]")) continue;
      const input = container.querySelector(editor);
      const start = container.querySelector(anchor);
      if (!input || !start) continue;
      if (!isVisible(input) || !(isVisible(start) || isVisible(start.querySelector("button")))) continue;
      return { container, input, start, surface: name };
    }
  }
  return null;
}

function findHostComposerInput(doc, hostTarget) {
  const matched = findComposerAnchor(doc, hostTarget);
  if (matched?.input) return matched.input;
  const candidates = [
    ...doc.querySelectorAll('textarea:not([readonly]):not([disabled])'),
    ...doc.querySelectorAll('[contenteditable="true"]:not([aria-hidden="true"])'),
  ];
  let best = null;
  let bestScore = -1;
  for (const el of candidates) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 140 || rect.height < 24) continue;
    const score = rect.bottom + rect.width * 0.4;
    if (score > bestScore) {
      bestScore = score;
      best = el;
    }
  }
  return best;
}

function readComposerText(el) {
  if (!el) return "";
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return el.value || "";
  return (el.innerText || el.textContent || "").trim();
}

function writeComposerText(el, text) {
  if (!el) return false;
  if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
    const proto = Object.getOwnPropertyDescriptor(
      el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
      "value",
    );
    if (proto?.set) proto.set.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }
  el.focus();
  el.textContent = text;
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return true;
}

export async function mount(root, api) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const events = new AbortController();

  const state = {
    locale: api.locale || "zh-CN",
    settings: normalizeSettings(await api.storage.get().catch(() => ({}))),
    sessionPrefs: {},
    open: false,
    mode: "title",
    activeSession: null,
    inputText: "",
    repoPath: "",
    running: false,
    visibleText: "",
    error: "",
    statusHint: "",
    undoDraft: null,
    pos: readSavedPosition(win),
    dragging: false,
  };

  let abortController = null;
  let dragGesture = null;
  let suppressClickUntil = 0;
  let composerBtn = null;
  let composerSyncRaf = 0;
  let noAnimRaf = 0;

  // 持久挂载覆盖层、抽屉插槽与悬浮胶囊节点；后续设置变更只原地更新属性，绝不销毁重建胶囊导致闪烁
  const overlayEl = doc.createElement("div");
  overlayEl.className = "tgw-overlay";
  const drawerSlotEl = doc.createElement("div");
  drawerSlotEl.className = "tgw-drawer-slot";
  const capsuleEl = doc.createElement("button");
  capsuleEl.type = "button";
  capsuleEl.className = "tgw-capsule";
  capsuleEl.dataset.tgw = "toggle";
  capsuleEl.dataset.tgwCapsule = "true";
  capsuleEl.hidden = true;
  capsuleEl.innerHTML = `<span class="tgw-pill-icon">${SPARK_SVG}</span><span class="tgw-pill-label"></span><span class="tgw-pill-dot"></span>`;
  const capsuleLabelEl = capsuleEl.querySelector(".tgw-pill-label");
  overlayEl.append(drawerSlotEl, capsuleEl);
  root.replaceChildren(overlayEl);

  const t = () => getCopy(state.locale);

  function broadcastPrefs() {
    try {
      win.dispatchEvent(
        new CustomEvent(PREFS_CHANGED_EVENT, {
          detail: { sessionPrefs: state.sessionPrefs },
        }),
      );
    } catch {
      // 忽略
    }
  }

  async function syncActiveContext() {
    try {
      const [sessionsData, prefsData] = await Promise.all([
        invokeBackend(api, "sessions.list", {}).catch(() => null),
        invokeBackend(api, "sessionPrefs.list", {}).catch(() => null),
      ]);
      if (prefsData?.sessions && typeof prefsData.sessions === "object") {
        state.sessionPrefs = prefsData.sessions;
      }
      if (sessionsData?.activeSession?.id) {
        state.activeSession = sessionsData.activeSession;
      } else if (Array.isArray(sessionsData?.sessions) && sessionsData.sessions[0] && !state.activeSession) {
        const first = sessionsData.sessions[0];
        state.activeSession = {
          id: first.threadId,
          title: first.title || first.preview || "",
          cwd: first.cwd || "",
        };
      }
      if (!state.repoPath && state.activeSession?.cwd) {
        state.repoPath = state.activeSession.cwd;
      } else if (!state.repoPath && Array.isArray(sessionsData?.workspaces) && sessionsData.workspaces[0]) {
        state.repoPath = sessionsData.workspaces[0];
      }
      syncComposerToolbarButton();
      if (state.open) render();
    } catch {
      // 忽略后台瞬态不可用
    }
  }

  function currentSessionPolicy() {
    const id = state.activeSession?.id || "";
    return resolveSessionTitlePolicy(state.settings, id ? state.sessionPrefs[id] : null);
  }

  /**
   * 在聊天输入框工具栏 `+` 旁挂载/更新可隐藏的极简 ✦ 图标按键（对齐提示词增强风格）
   */
  function syncComposerToolbarButton() {
    const shouldShow = Boolean(state.settings.showInlineControls && state.settings.showComposerButton);
    if (!shouldShow) {
      if (composerBtn?.isConnected) composerBtn.remove();
      return;
    }

    const found = findComposerAnchor(doc, api.hostTarget);
    if (!found || !found.start?.parentElement) {
      if (composerBtn?.isConnected) composerBtn.remove();
      return;
    }

    if (!composerBtn) {
      composerBtn = doc.createElement("button");
      composerBtn.type = "button";
      composerBtn.setAttribute(COMPOSER_BTN_ATTR, "1");
      composerBtn.style.cssText = [
        "appearance:none",
        "border:none",
        "background:transparent",
        "color:inherit",
        "width:28px",
        "height:28px",
        "border-radius:8px",
        "display:inline-flex",
        "align-items:center",
        "justify-content:center",
        "cursor:pointer",
        "opacity:0.72",
        "padding:0",
        "flex-shrink:0",
        "transition:opacity 120ms ease, background 120ms ease",
      ].join(";");
      composerBtn.innerHTML = SPARK_SVG;
      composerBtn.addEventListener("mouseenter", () => {
        composerBtn.style.opacity = "1";
        composerBtn.style.background = "rgba(128,128,128,0.14)";
      });
      composerBtn.addEventListener("mouseleave", () => {
        composerBtn.style.opacity = "0.72";
        composerBtn.style.background = "transparent";
      });
      composerBtn.addEventListener("click", async (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (state.settings.workbenchEnabled) {
          state.open = !state.open;
          render();
          if (state.open) void syncActiveContext();
          return;
        }
        // 工作台（Beta）关闭时，输入框 ✦ 按键直接为当前会话生成 AI 标题，不弹出 Beta 抽屉
        if (!state.activeSession?.id || state.running) return;
        state.running = true;
        composerBtn.style.opacity = "0.45";
        try {
          const res = await invokeBackend(api, "session.generateTitleNow", {
            threadId: state.activeSession.id,
            locale: state.locale,
            fallbackText: state.activeSession.title || "",
          });
          if (res?.sessions) state.sessionPrefs = res.sessions;
          if (res?.title) {
            state.activeSession = { ...state.activeSession, title: res.title };
          }
          broadcastPrefs();
        } catch {
          // 忽略静默失败
        } finally {
          state.running = false;
          composerBtn.style.opacity = "0.72";
          syncComposerToolbarButton();
        }
      });
    }

    const copy = t().inline;
    const policy = currentSessionPolicy();
    const tipText = state.settings.workbenchEnabled ? copy.composerTipWorkbench : copy.composerTip;
    composerBtn.title = tipText;
    composerBtn.setAttribute("aria-label", tipText);
    composerBtn.dataset.sessionAi = String(policy.aiEnabled);

    // 仅在父节点不匹配时挂载，避免与 prompt-enhancement 等兄弟节点互相触发 MutationObserver 死循环
    if (composerBtn.parentElement !== found.start.parentElement) {
      found.start.after(composerBtn);
    }
  }

  function scheduleComposerSync() {
    if (composerSyncRaf || events.signal.aborted) return;
    composerSyncRaf = win.requestAnimationFrame(() => {
      composerSyncRaf = 0;
      syncComposerToolbarButton();
    });
  }

  /**
   * 按当前窗口尺寸与胶囊位置更新胶囊坐标与展开抽屉坐标
   */
  function applyGeometry() {
    const capsuleVisible = !capsuleEl.hidden;
    const drawer = drawerSlotEl.querySelector('[data-tgw-drawer="true"]');
    const w = doc.documentElement?.clientWidth || win.innerWidth || 1024;
    const h = doc.documentElement?.clientHeight || win.innerHeight || 768;

    let capW = 104;
    let capH = 36;
    if (capsuleVisible) {
      capW = capsuleEl.offsetWidth || 104;
      capH = capsuleEl.offsetHeight || 36;
      const tuckOffset = Math.max(0, capW - IDLE_PEEK_PX);
      capsuleEl.style.setProperty("--tgw-tuck-offset", `${tuckOffset}px`);

      const dock = state.pos.dock;
      const rawX = dock === "left" ? 0 : dock === "right" ? w - capW : state.pos.x;
      const rawY = state.pos.y === Infinity ? h - capH - 22 : state.pos.y;
      const x = dock ? rawX : clamp(rawX, PANEL_GAP, Math.max(PANEL_GAP, w - capW - PANEL_GAP));
      const y = clamp(rawY, PANEL_GAP, Math.max(PANEL_GAP, h - capH - PANEL_GAP));

      capsuleEl.style.setProperty("--tgw-x", `${x}px`);
      capsuleEl.style.setProperty("--tgw-y", `${y}px`);
      capsuleEl.dataset.dock = dock;
      capsuleEl.dataset.tucked = String(Boolean(state.settings.widgetAutoTuck && dock && !state.open && !state.dragging));
      capsuleEl.dataset.open = String(state.open);
      capsuleEl.dataset.dragging = String(state.dragging);

      if (drawer) {
        const panelW = drawer.offsetWidth || Math.min(400, w - 24);
        const panelH = drawer.offsetHeight || Math.min(480, h - 40);
        const fitsLeft = x - PANEL_GAP - panelW >= PANEL_GAP;
        const fitsRight = x + capW + PANEL_GAP + panelW <= w - PANEL_GAP;
        let px;
        let py;
        if (dock === "right" && fitsLeft) {
          px = x - PANEL_GAP - panelW;
          py = clamp(y + capH - panelH, PANEL_GAP, Math.max(PANEL_GAP, h - panelH - PANEL_GAP));
        } else if (dock === "left" && fitsRight) {
          px = x + capW + PANEL_GAP;
          py = clamp(y + capH - panelH, PANEL_GAP, Math.max(PANEL_GAP, h - panelH - PANEL_GAP));
        } else {
          px = clamp(x + capW - panelW, PANEL_GAP, Math.max(PANEL_GAP, w - panelW - PANEL_GAP));
          const aboveY = y - PANEL_GAP - panelH;
          py = aboveY >= PANEL_GAP ? aboveY : clamp(y + capH + PANEL_GAP, PANEL_GAP, Math.max(PANEL_GAP, h - panelH - PANEL_GAP));
        }
        drawer.style.setProperty("--tgw-panel-x", `${px}px`);
        drawer.style.setProperty("--tgw-panel-y", `${py}px`);
      }
      return;
    }

    // 胶囊隐藏但通过输入框按钮或快捷键打开抽屉时，居中偏下显示
    if (drawer) {
      const panelW = drawer.offsetWidth || Math.min(400, w - 24);
      const panelH = drawer.offsetHeight || Math.min(460, h - 40);
      const px = clamp(Math.round((w - panelW) / 2), PANEL_GAP, Math.max(PANEL_GAP, w - panelW - PANEL_GAP));
      const py = clamp(h - panelH - 86, PANEL_GAP, Math.max(PANEL_GAP, h - panelH - PANEL_GAP));
      drawer.style.setProperty("--tgw-panel-x", `${px}px`);
      drawer.style.setProperty("--tgw-panel-y", `${py}px`);
    }
  }

  /**
   * 原地同步持久胶囊的显隐、文案与坐标；首次显示时临时禁用过渡动画，避免从 (0,0) 闪入右下角
   */
  function syncCapsule({ instant = false } = {}) {
    const copy = t();
    if (capsuleLabelEl && capsuleLabelEl.textContent !== copy.widget.pillLabel) {
      capsuleLabelEl.textContent = copy.widget.pillLabel;
    }
    capsuleEl.setAttribute("aria-expanded", state.open ? "true" : "false");
    capsuleEl.title = copy.inline.composerTipWorkbench;

    // 右下角快捷悬浮窗隶属「生成工作台（Beta）」高级配置；工作台关闭时一律隐藏且关闭抽屉
    const shouldShow = Boolean(state.settings.workbenchEnabled && state.settings.showWidget);
    if (!state.settings.workbenchEnabled && state.open) {
      state.open = false;
      abortController?.abort();
      if (drawerSlotEl.childNodes.length > 0) {
        drawerSlotEl.replaceChildren();
      }
    }
    if (!shouldShow) {
      capsuleEl.hidden = true;
      return;
    }

    const revealing = capsuleEl.hidden;
    if (revealing || instant) {
      capsuleEl.dataset.noAnim = "true";
      capsuleEl.hidden = false;
      applyGeometry();
      // 在禁动画态强制提交一次布局，再于下一帧恢复悬停滑出动画，彻底杜绝闪现
      void capsuleEl.offsetWidth;
      if (noAnimRaf) win.cancelAnimationFrame(noAnimRaf);
      noAnimRaf = win.requestAnimationFrame(() => {
        noAnimRaf = 0;
        delete capsuleEl.dataset.noAnim;
      });
      return;
    }

    applyGeometry();
  }

  function render({ instantCapsule = false } = {}) {
    const copy = t();
    syncCapsule({ instant: instantCapsule });

    if (!state.open) {
      if (drawerSlotEl.childNodes.length > 0) {
        drawerSlotEl.replaceChildren();
      }
      return;
    }

    const activeEl = root.getRootNode?.()?.activeElement || null;
    const focusField = activeEl?.getAttribute?.("data-tgw-field") || "";
    const selStart = typeof activeEl?.selectionStart === "number" ? activeEl.selectionStart : null;

    const policy = currentSessionPolicy();
    const modes = [
      { id: "title", label: copy.workbench.modeTitle },
      { id: "commit", label: copy.workbench.modeCommit },
      { id: "pr", label: copy.workbench.modePr },
      { id: "branch", label: copy.workbench.modeBranch },
      { id: "voice", label: copy.workbench.modeVoice },
      { id: "custom", label: copy.workbench.modeCustom },
    ];

    const isGit = state.mode === "commit" || state.mode === "pr" || state.mode === "branch";
    const contextText =
      state.mode === "title"
        ? state.activeSession?.id
          ? `${copy.widget.activeSessionPrefix}${state.activeSession.title || state.activeSession.id}`
          : copy.widget.noActiveSession
        : isGit
          ? `${copy.widget.activeRepoPrefix}${state.repoPath || copy.workbench.repoPlaceholder}`
          : "";

    const sessionBarHtml = state.activeSession?.id
      ? `
        <div class="tgw-session-bar">
          <span class="tgw-session-name">${escapeHtml(state.activeSession.title || state.activeSession.id)}</span>
          ${
            policy.showRowButton
              ? `<button type="button" class="tgw-btn tgw-btn-primary" style="padding:3px 8px;font-size:11.5px;" data-tgw="quick-first-title">${escapeHtml(copy.inline.composerFirstTitle)}</button>`
              : ""
          }
          <button type="button" class="tgw-session-pill" data-ai="${policy.aiEnabled}" data-tgw="toggle-session-mode">
            ${escapeHtml(policy.aiEnabled ? copy.inline.composerSessionAiOn : copy.inline.composerSessionNative)}
          </button>
        </div>
      `
      : "";

    drawerSlotEl.innerHTML = `
      <section class="tgw-drawer" data-tgw-drawer="true" role="dialog" aria-label="${escapeHtml(copy.widget.drawerTitle)}">
        <div class="tgw-head">
          <span class="tgw-head-title">${escapeHtml(copy.widget.drawerTitle)}</span>
          <div class="tgw-head-actions">
            <button type="button" class="tgw-close" data-tgw="close" aria-label="${escapeHtml(copy.app.close)}">${CLOSE_SVG}</button>
          </div>
        </div>
        ${sessionBarHtml}
        <div class="tgw-modes">
          ${modes
            .map(
              (m) => `
            <button type="button" class="tgw-mode" aria-pressed="${state.mode === m.id ? "true" : "false"}" data-tgw="mode" data-mode="${m.id}">
              ${escapeHtml(m.label)}
            </button>
          `,
            )
            .join("")}
        </div>
        <div class="tgw-body">
          ${contextText ? `<div class="tgw-context-line">${escapeHtml(contextText)}</div>` : ""}
          ${
            isGit
              ? `<input class="tgw-input" data-tgw-field="repoPath" value="${escapeHtml(state.repoPath)}" placeholder="${escapeHtml(copy.workbench.repoPlaceholder)}" />`
              : ""
          }
          <textarea
            class="tgw-textarea"
            data-tgw-field="inputText"
            placeholder="${escapeHtml(
              state.mode === "voice"
                ? copy.workbench.voicePlaceholder
                : state.mode === "title"
                  ? copy.workbench.sessionInputPlaceholder
                  : isGit
                    ? copy.workbench.extraContextPlaceholder
                    : copy.workbench.customPlaceholder,
            )}"
          >${escapeHtml(state.inputText)}</textarea>

          <div class="tgw-row tgw-row-between">
            <div class="tgw-row">
              ${
                state.mode === "voice" || state.mode === "custom"
                  ? `<button type="button" class="tgw-btn" data-tgw="grab-composer">${escapeHtml(copy.widget.grabComposer)}</button>`
                  : ""
              }
              ${
                state.undoDraft
                  ? `<button type="button" class="tgw-btn" data-tgw="undo-composer">${escapeHtml(copy.widget.undoComposer)}</button>`
                  : ""
              }
            </div>
            ${
              state.running
                ? `<button type="button" class="tgw-btn tgw-btn-danger" data-tgw="stop">${escapeHtml(copy.workbench.stopBtn)}</button>`
                : `<button type="button" class="tgw-btn tgw-btn-primary" data-tgw="generate">${escapeHtml(copy.workbench.generateBtn)}</button>`
            }
          </div>

          ${state.error ? `<div class="tgw-err">${escapeHtml(state.error)}</div>` : ""}

          <div class="tgw-output" data-tgw-output="true" data-empty="${state.visibleText ? "false" : "true"}">${escapeHtml(
            state.visibleText || copy.workbench.outputEmpty,
          )}</div>

          <div class="tgw-row tgw-row-between">
            <span class="tgw-context-line">${escapeHtml(state.statusHint)}</span>
            <div class="tgw-row">
              ${
                state.visibleText
                  ? `<button type="button" class="tgw-btn" data-tgw="copy">${escapeHtml(copy.app.copy)}</button>`
                  : ""
              }
              ${
                state.visibleText && (state.mode === "voice" || state.mode === "custom") && !state.running
                  ? `<button type="button" class="tgw-btn tgw-btn-primary" data-tgw="write-composer">${escapeHtml(copy.widget.writeComposer)}</button>`
                  : ""
              }
              ${
                state.visibleText && state.mode === "title" && state.activeSession?.id && !state.running
                  ? `<button type="button" class="tgw-btn tgw-btn-primary" data-tgw="apply-title">${escapeHtml(copy.workbench.applyTitleBtn)}</button>`
                  : ""
              }
            </div>
          </div>
        </div>
        <div class="tgw-foot">
          <span>${escapeHtml(copy.widget.openHint)}</span>
          ${
            state.settings.showComposerButton
              ? `<button type="button" class="tgw-link-btn" data-tgw="hide-composer-btn">${escapeHtml(copy.inline.composerHideBtn)}</button>`
              : ""
          }
        </div>
      </section>
    `;

    applyGeometry();

    if (focusField) {
      const target = drawerSlotEl.querySelector(`[data-tgw-field="${focusField}"]`);
      if (target && typeof target.focus === "function") {
        target.focus();
        if (selStart !== null && typeof target.setSelectionRange === "function") {
          try {
            target.setSelectionRange(selStart, selStart);
          } catch {
            // 忽略
          }
        }
      }
    }
  }

  async function runGenerate() {
    if (state.running) return;
    state.running = true;
    state.error = "";
    state.statusHint = "";
    state.visibleText = "";
    abortController = new AbortController();
    render();

    try {
      await runStreamingJob(
        api,
        {
          task: state.mode,
          locale: state.locale,
          input: state.inputText,
          threadId: state.mode === "title" ? state.activeSession?.id || "" : "",
          repoPath: state.mode === "commit" || state.mode === "pr" || state.mode === "branch" ? state.repoPath : "",
          commitStyle: state.settings.commitStyle,
        },
        {
          streamMode: state.settings.streamMode,
          signal: abortController.signal,
          onUpdate(snap) {
            state.visibleText = snap.visibleText;
            const outEl = root.querySelector('[data-tgw-output="true"]');
            if (outEl) {
              outEl.dataset.empty = state.visibleText ? "false" : "true";
              outEl.textContent = state.visibleText || t().workbench.outputEmpty;
            }
          },
        },
      );
    } catch (error) {
      if (error?.name !== "AbortError") {
        state.error = error?.message || String(error);
      }
    } finally {
      state.running = false;
      abortController = null;
      render();
    }
  }

  // ---------------- 自由拖动 + 边缘吸附 ----------------

  root.addEventListener(
    "pointerdown",
    (event) => {
      if (event.button !== 0) return;
      const capsule = event.target?.closest?.('[data-tgw-capsule="true"]');
      if (!capsule) return;
      const rect = capsule.getBoundingClientRect();
      dragGesture = {
        pointerId: event.pointerId,
        capsule,
        startX: event.clientX,
        startY: event.clientY,
        originX: rect.left,
        originY: rect.top,
        width: rect.width,
        height: rect.height,
        moved: false,
      };
      try {
        capsule.setPointerCapture(event.pointerId);
      } catch {
        // 忽略
      }
    },
    { signal: events.signal },
  );

  root.addEventListener(
    "pointermove",
    (event) => {
      if (!dragGesture || event.pointerId !== dragGesture.pointerId) return;
      const dx = event.clientX - dragGesture.startX;
      const dy = event.clientY - dragGesture.startY;
      if (!dragGesture.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      dragGesture.moved = true;
      state.dragging = true;

      const w = doc.documentElement?.clientWidth || win.innerWidth || 1024;
      const h = doc.documentElement?.clientHeight || win.innerHeight || 768;
      const nextX = clamp(dragGesture.originX + dx, 0, Math.max(0, w - dragGesture.width));
      const nextY = clamp(dragGesture.originY + dy, PANEL_GAP, Math.max(PANEL_GAP, h - dragGesture.height - PANEL_GAP));
      state.pos = { x: nextX, y: nextY, dock: "" };
      applyGeometry();
    },
    { signal: events.signal },
  );

  const finishDrag = (event) => {
    if (!dragGesture || (event && event.pointerId !== dragGesture.pointerId)) return;
    const g = dragGesture;
    dragGesture = null;
    if (g.moved) {
      suppressClickUntil = Date.now() + 220;
      state.dragging = false;
      const w = doc.documentElement?.clientWidth || win.innerWidth || 1024;
      let dock = "";
      if (state.pos.x <= SNAP_DISTANCE) {
        dock = "left";
      } else if (state.pos.x + g.width >= w - SNAP_DISTANCE) {
        dock = "right";
      }
      state.pos = {
        x: dock === "left" ? 0 : dock === "right" ? Math.max(0, w - g.width) : state.pos.x,
        y: state.pos.y,
        dock,
      };
      savePosition(win, state.pos);
      applyGeometry();
    }
  };

  root.addEventListener("pointerup", finishDrag, { signal: events.signal });
  root.addEventListener("pointercancel", finishDrag, { signal: events.signal });

  // ---------------- 点击交互 ----------------

  root.addEventListener(
    "click",
    async (event) => {
      const btn = event.target.closest?.("[data-tgw]");
      if (!btn) return;
      const action = btn.getAttribute("data-tgw");

      if (action === "toggle") {
        if (Date.now() < suppressClickUntil) {
          suppressClickUntil = 0;
          return;
        }
        state.open = !state.open;
        render();
        if (state.open) void syncActiveContext();
        return;
      }

      if (action === "close") {
        state.open = false;
        render();
        return;
      }

      if (action === "mode") {
        state.mode = btn.getAttribute("data-mode") || "title";
        state.error = "";
        state.statusHint = "";
        render();
        return;
      }

      if (action === "quick-first-title") {
        if (!state.activeSession?.id || state.running) return;
        state.running = true;
        state.error = "";
        render();
        try {
          const res = await invokeBackend(api, "session.generateTitleNow", {
            threadId: state.activeSession.id,
            locale: state.locale,
            fallbackText: state.activeSession.title || "",
          });
          if (res?.sessions) state.sessionPrefs = res.sessions;
          if (res?.title) {
            state.activeSession = { ...state.activeSession, title: res.title };
            state.visibleText = res.title;
            state.statusHint = fmt(t().inline.toastTitleApplied, { title: res.title });
          }
          broadcastPrefs();
        } catch (error) {
          state.error = error?.message || String(error);
        } finally {
          state.running = false;
          syncComposerToolbarButton();
          render();
        }
        return;
      }

      if (action === "toggle-session-mode") {
        if (!state.activeSession?.id) return;
        const threadId = state.activeSession.id;
        const prevPref = state.sessionPrefs[threadId] ? { ...state.sessionPrefs[threadId] } : null;
        const policy = currentSessionPolicy();
        const nextMode = policy.aiEnabled ? "native" : "ai";
        const payload =
          nextMode === "ai"
            ? { threadId, mode: "ai", generatedOnce: false, hidden: false, applyTitle: true }
            : { threadId, mode: "native", hidden: true, applyTitle: true };

        state.sessionPrefs = {
          ...state.sessionPrefs,
          [threadId]: {
            mode: nextMode,
            generatedOnce: nextMode === "ai" ? false : Boolean(prevPref?.generatedOnce),
            hidden: nextMode === "native",
            nativeTitle: prevPref?.nativeTitle || "",
            aiTitle: prevPref?.aiTitle || "",
            updatedAt: Date.now(),
          },
        };
        syncComposerToolbarButton();
        render();

        try {
          const res = await invokeBackend(api, "sessionPrefs.set", payload);
          if (res?.sessions) state.sessionPrefs = res.sessions;
          if (res?.appliedTitle) {
            state.activeSession = { ...state.activeSession, title: res.appliedTitle };
            state.statusHint = fmt(
              nextMode === "native" ? t().inline.toastRestoredNative : t().inline.toastRestoredAi,
              { title: res.appliedTitle },
            );
          } else {
            state.statusHint = nextMode === "native" ? t().inline.toastSwitchedNative : t().inline.toastSwitchedAi;
          }
          broadcastPrefs();
          syncComposerToolbarButton();
          render();
        } catch (error) {
          if (prevPref) {
            state.sessionPrefs = { ...state.sessionPrefs, [threadId]: prevPref };
          } else {
            const reverted = { ...state.sessionPrefs };
            delete reverted[threadId];
            state.sessionPrefs = reverted;
          }
          state.error = error?.message || String(error);
          syncComposerToolbarButton();
          render();
        }
        return;
      }

      if (action === "hide-composer-btn") {
        try {
          const res = await invokeBackend(api, "settings.save", { showComposerButton: false });
          if (res?.settings) state.settings = normalizeSettings(res.settings);
          syncComposerToolbarButton();
          render();
        } catch {
          // 忽略
        }
        return;
      }

      if (action === "generate") {
        await runGenerate();
        return;
      }

      if (action === "stop") {
        abortController?.abort();
        return;
      }

      if (action === "copy") {
        const ok = await copyToClipboard(state.visibleText, doc);
        if (ok) {
          state.statusHint = t().app.copied;
          render();
        }
        return;
      }

      if (action === "grab-composer") {
        const el = findHostComposerInput(doc, api.hostTarget);
        if (!el) {
          state.error = t().widget.noComposer;
          render();
          return;
        }
        state.inputText = readComposerText(el);
        state.error = "";
        render();
        return;
      }

      if (action === "write-composer") {
        const el = findHostComposerInput(doc, api.hostTarget);
        if (!el) {
          state.error = t().widget.noComposer;
          render();
          return;
        }
        state.undoDraft = { el, previous: readComposerText(el) };
        writeComposerText(el, state.visibleText);
        state.statusHint = t().app.saved;
        render();
        return;
      }

      if (action === "undo-composer") {
        if (state.undoDraft?.el && state.undoDraft.el.isConnected) {
          writeComposerText(state.undoDraft.el, state.undoDraft.previous);
          state.undoDraft = null;
          state.statusHint = "";
          render();
        }
        return;
      }

      if (action === "apply-title") {
        if (!state.activeSession?.id || !state.visibleText) return;
        try {
          const res = await invokeBackend(api, "session.rename", {
            threadId: state.activeSession.id,
            title: state.visibleText,
          });
          state.activeSession = { ...state.activeSession, title: res?.name || state.visibleText };
          state.statusHint = fmt(t().workbench.applyTitleDone, { title: state.activeSession.title });
          void syncActiveContext();
          render();
        } catch (error) {
          state.error = error?.message || String(error);
          render();
        }
      }
    },
    { signal: events.signal },
  );

  root.addEventListener(
    "input",
    (event) => {
      const el = event.target;
      const field = el?.getAttribute?.("data-tgw-field");
      if (!field) return;
      state[field] = el.value;
    },
    { signal: events.signal },
  );

  win.addEventListener(
    ACTIVE_SESSION_EVENT,
    (event) => {
      const detail = event?.detail;
      if (detail && typeof detail === "object") {
        state.activeSession = detail;
        if (detail.cwd) state.repoPath = detail.cwd;
        syncComposerToolbarButton();
        if (state.open) render();
      }
    },
    { signal: events.signal },
  );

  win.addEventListener(
    PREFS_CHANGED_EVENT,
    (event) => {
      const detail = event?.detail;
      if (detail?.sessionPrefs && typeof detail.sessionPrefs === "object") {
        state.sessionPrefs = detail.sessionPrefs;
      }
      syncComposerToolbarButton();
      // 抽屉未打开时，单会话偏好变更不会影响悬浮胶囊，不触发抽屉重绘
      if (state.open) render();
    },
    { signal: events.signal },
  );

  win.addEventListener("resize", () => applyGeometry(), { signal: events.signal });

  win.addEventListener(
    "keydown",
    (event) => {
      if (!state.settings.workbenchEnabled || !state.settings.shortcutEnabled) return;
      if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === "KeyG") {
        event.preventDefault();
        state.open = !state.open;
        render();
        if (state.open) void syncActiveContext();
      }
    },
    { signal: events.signal },
  );

  const composerObserver = new MutationObserver(() => scheduleComposerSync());
  if (doc.body) {
    composerObserver.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["class", "hidden", "style"],
    });
  }

  const stopLocale = api.onLocaleChange((nextLocale) => {
    state.locale = nextLocale || "zh-CN";
    syncComposerToolbarButton();
    render();
  });

  const stopStorage = api.storage.onChange((next) => {
    state.settings = normalizeSettings({
      ...state.settings,
      ...(next && typeof next === "object" ? next : {}),
    });
    syncComposerToolbarButton();
    syncCapsule();
    if (state.open) render();
  });

  const onAbort = () => {
    abortController?.abort();
    events.abort();
  };
  api.signal.addEventListener("abort", onAbort, { once: true });

  render({ instantCapsule: true });
  syncComposerToolbarButton();
  void syncActiveContext();

  return () => {
    composerObserver.disconnect();
    if (composerSyncRaf) win.cancelAnimationFrame(composerSyncRaf);
    if (noAnimRaf) win.cancelAnimationFrame(noAnimRaf);
    if (composerBtn?.isConnected) composerBtn.remove();
    stopLocale?.();
    stopStorage?.();
    api.signal.removeEventListener("abort", onAbort);
    abortController?.abort();
    events.abort();
    root.replaceChildren();
  };
}
