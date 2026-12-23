/**
 * CodexHost 文本生成器跨端独立管理页（Desktop 与 Web 共享同一份 ESM）
 * 涵盖：
 * 1. 文本生成器提供方列表（自定义 API + CodexHost 当前模型）
 * 2. 两步式提供方编辑/新增向导（步骤 1：连接；步骤 2：使用与 3 槽位模型分配）
 * 3. 文本生成全局配置（模型、推理档位、高级参数、会话标题生成说明、流式响应模式）
 * 4. 实时流式生成工作台（会话标题+重命名、Commit/PR/分支名、语音转写整理、自由短文本）
 */

import { copyToClipboard, escapeHtml, invokeBackend, runStreamingJob } from "../shared/client.mjs";
import {
  CODEXHOST_AUTO_TITLE_MODEL_ID,
  CODEXHOST_PROVIDER_ID,
  COMMIT_STYLES,
  REASONING_EFFORTS,
  STREAM_MODES,
  TITLE_GENERATION_MODES,
  evaluateTargetAvailability,
  formatEndpointSubtitle,
  hasUrlOriginChanged,
  normalizeSettings,
  providerMonogram,
  resolveEffectiveTarget,
  sameModelTarget,
  slotForTask,
} from "../shared/contract.mjs";
import { fmt, getCopy } from "../shared/i18n.mjs";

const MORE_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="8" cy="3" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="8" cy="13" r="1.3"/></svg>`;
const PLUS_SVG = `<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>`;
const CHEVRON_SVG = `<svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3.5L10.5 8 6 12.5"/></svg>`;
const CLOSE_SVG = `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>`;
const CHECK_SVG = `<svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.2 8.4l3 3 6.6-6.8"/></svg>`;
const PREFS_CHANGED_EVENT = "cx-text-gen:prefs-changed";

function shouldShowOriginReuseGuard(w) {
  if (!w || w.mode !== "edit" || !w.hasApiKey || w.clearKey) return false;
  if (typeof w.apiKey === "string" && w.apiKey.trim()) return false;
  return hasUrlOriginChanged(w.originalBaseUrl, w.baseUrl);
}

export async function mount(root, api) {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  const events = new AbortController();

  const state = {
    locale: api.locale || "zh-CN",
    colorScheme: api.colorScheme || "dark",
    activeTab: "config", // "config" | "workbench"
    loading: true,
    settings: normalizeSettings({}),
    providers: [],
    codexHost: { connected: false, enabled: true, harnesses: [], models: [] },
    slots: {},
    activeSession: null,
    sessions: [],
    workspaces: [],
    openMenuId: null,
    advancedOpen: false,

    // 两步提供方配置向导
    wizard: null, // { mode: "add"|"edit", step: 1|2, providerId, baseUrl, protocol, apiKey, clearKey, hasApiKey, name, manualModelsText, saving, error, warning, connectedCount, usedManual }

    // 搜索式模型选择弹窗
    picker: null, // { slot: "title"|"vcs"|"voice", query: "", highlightProviderId: null }

    // 自定义删除确认弹窗（不依赖 window.confirm，兼容 Tauri WKWebView 与 Electron）
    confirmDelete: null, // { id, name }

    // 实时工作台状态（Beta，默认关闭）
    wb: {
      mode: "title", // "title"|"commit"|"pr"|"branch"|"voice"|"custom"
      selectedThreadId: "",
      lastAutoFilledThreadId: "",
      inputText: "",
      extraContext: "",
      repoPath: "",
      gitScope: "auto",
      baseBranch: "",
      gitSummary: null,
      gitInspecting: false,
      running: false,
      visibleText: "",
      rawText: "",
      bufferedChars: 0,
      inCodeBlock: false,
      modelLabel: "",
      elapsedMs: 0,
      error: "",
    },

    toast: null,
  };

  let toastTimer = 0;
  let wbAbort = null;
  let titleInstTimer = 0;

  const t = () => getCopy(state.locale);

  function showToast(message, kind = "info") {
    if (toastTimer) win.clearTimeout(toastTimer);
    state.toast = { message: String(message || ""), kind };
    renderToast();
    toastTimer = win.setTimeout(() => {
      state.toast = null;
      renderToast();
    }, 3200);
  }

  function notifyInlineStateChanged(detail = { refresh: true }) {
    try {
      win.dispatchEvent(new CustomEvent(PREFS_CHANGED_EVENT, { detail }));
    } catch {
      // 忽略跨视图广播异常
    }
  }

  async function loadAll(refreshCodexHost = false) {
    try {
      const data = await invokeBackend(api, "state.load", { refreshCodexHost });
      state.settings = normalizeSettings(data?.settings || {});
      if (!state.settings.workbenchEnabled && state.activeTab === "workbench") {
        state.activeTab = "config";
        wbAbort?.abort();
      }
      state.providers = Array.isArray(data?.providers) ? data.providers : [];
      state.codexHost = data?.codexHost || { connected: false, enabled: true, harnesses: [], models: [] };
      state.slots = data?.slots && typeof data.slots === "object" ? data.slots : {};
      state.activeSession = data?.activeSession || null;
      state.loading = false;
      notifyInlineStateChanged({
        sessionPrefs: data?.sessionPrefs,
        titleTargetAvailable: Boolean(data?.titleTargetAvailable),
      });
      render();
      void loadSessions(false);
    } catch (error) {
      state.loading = false;
      render();
      showToast(error?.message || "Failed to load extension state", "error");
    }
  }

  async function loadSessions(notify = false) {
    try {
      const data = await invokeBackend(api, "sessions.list", {});
      state.sessions = Array.isArray(data?.sessions) ? data.sessions : [];
      state.workspaces = Array.isArray(data?.workspaces) ? data.workspaces : [];
      if (data?.activeSession) state.activeSession = data.activeSession;

      if (!state.wb.selectedThreadId && state.activeSession?.id) {
        state.wb.selectedThreadId = state.activeSession.id;
      }
      if (!state.wb.repoPath) {
        state.wb.repoPath = state.activeSession?.cwd || state.workspaces[0] || "";
      }
      if (state.activeTab === "workbench") render();
      if (notify) showToast(t().app.saved);
    } catch {
      // 会话加载失败不阻断独立 API 使用
    }
  }

  async function saveSettingsPatch(patch, silent = false) {
    try {
      const res = await invokeBackend(api, "settings.save", patch);
      if (res?.settings) {
        state.settings = normalizeSettings(res.settings);
        if (!state.settings.workbenchEnabled && state.activeTab === "workbench") {
          state.activeTab = "config";
          wbAbort?.abort();
        }
      }
      if (!silent) showToast(t().app.saved);
      notifyInlineStateChanged({ refresh: true });
      render();
      return true;
    } catch (error) {
      showToast(error?.message || String(error), "error");
      render();
      return false;
    }
  }

  function openAddWizard() {
    state.openMenuId = null;
    state.wizard = {
      mode: "add",
      step: 1,
      providerId: "",
      originalBaseUrl: "",
      baseUrl: "",
      protocol: "openai-chat",
      apiKey: "",
      clearKey: false,
      confirmReuseApiKey: false,
      hasApiKey: false,
      name: "",
      manualModelsText: "",
      saving: false,
      error: "",
      warning: "",
      connectedCount: 0,
      usedManual: false,
    };
    render();
  }

  function openEditWizard(provider, initialStep = 1) {
    state.openMenuId = null;
    state.wizard = {
      mode: "edit",
      step: initialStep,
      providerId: provider.id,
      originalBaseUrl: provider.baseUrl || "",
      baseUrl: provider.baseUrl || "",
      protocol: provider.protocol || "openai-chat",
      apiKey: "",
      clearKey: false,
      confirmReuseApiKey: false,
      hasApiKey: Boolean(provider.hasApiKey),
      name: provider.name || "",
      manualModelsText: (provider.manualModels || []).join(", "),
      saving: false,
      error: "",
      warning: "",
      connectedCount: (provider.models?.length || 0) || (provider.manualModels?.length || 0),
      usedManual: (provider.models?.length || 0) === 0 && (provider.manualModels?.length || 0) > 0,
    };
    render();
  }

  async function submitWizardStep1() {
    const w = state.wizard;
    if (!w || w.saving) return;
    w.saving = true;
    w.error = "";
    w.warning = "";
    render();

    try {
      const payload = {
        baseUrl: w.baseUrl,
        protocol: w.protocol,
        apiKey: w.apiKey,
        clearKey: w.clearKey,
        confirmReuseApiKey: Boolean(w.confirmReuseApiKey),
        name: w.name,
        manualModels: w.manualModelsText,
        testConnection: true,
      };
      if (w.providerId) payload.id = w.providerId;
      const res = await invokeBackend(api, "provider.save", payload);

      const saved = res?.provider;
      if (saved) {
        w.providerId = saved.id;
        w.name = saved.name;
        w.baseUrl = saved.baseUrl;
        w.originalBaseUrl = saved.baseUrl;
        w.hasApiKey = Boolean(saved.hasApiKey);
        w.apiKey = "";
        w.clearKey = false;
        w.confirmReuseApiKey = false;
      }

      await loadAll(false);

      const clearedNotice = res?.apiKeyClearedDueToOriginChange ? t().wizard.apiKeyClearedNotice : "";

      if (res?.ok) {
        const fetchedCount = Array.isArray(saved?.models) ? saved.models.length : 0;
        const manualCount = Array.isArray(saved?.manualModels) ? saved.manualModels.length : 0;
        w.connectedCount = fetchedCount > 0 ? fetchedCount : manualCount;
        w.usedManual = fetchedCount === 0 && manualCount > 0;
        w.warning = [clearedNotice, res?.warning || ""].filter(Boolean).join(" ");
        w.step = 2;
      } else {
        w.warning = clearedNotice;
        w.error = res?.error || "连接失败，请检查基础 URL 或手动补充模型 ID。";
      }
    } catch (error) {
      w.error = error?.message || String(error);
    } finally {
      if (state.wizard) state.wizard.saving = false;
      render();
    }
  }

  function renderModelPill(slot, target, { allowFollow = false } = {}) {
    const copy = t();
    const slotState = state.slots?.[slot];
    const slotIncompatible = Boolean(
      slotState && (slotState.reason === "incompatible" || slotState.incompatibleReason),
    );
    if (!target) {
      const label = allowFollow ? copy.app.followTextModel : copy.app.unset;
      return `
        <button type="button" class="tg-model-pill" data-action="open-picker" data-slot="${slot}">
          <span class="tg-model-pill-name">${escapeHtml(label)}</span>
          ${slotIncompatible ? `<span class="tg-model-pill-unavail">${escapeHtml(copy.app.incompatible)}</span>` : ""}
        </button>
      `;
    }
    const status = evaluateTargetAvailability(target, state.providers, state.codexHost, slot);
    const unavailable = !status.available || slotIncompatible;
    const isIncompatible = status.reason === "incompatible" || slotIncompatible;
    return `
      <button type="button" class="tg-model-pill" data-action="open-picker" data-slot="${slot}">
        <span class="tg-model-pill-badge">${escapeHtml(status.shortBadge || "AI")}</span>
        <span class="tg-model-pill-name">${escapeHtml(status.label || target.modelId)}</span>
        ${unavailable ? `<span class="tg-model-pill-unavail">${escapeHtml(isIncompatible ? copy.app.incompatible : copy.app.unavailable)}</span>` : ""}
      </button>
    `;
  }

  function renderProvidersSection() {
    const copy = t();
    const ch = state.codexHost;
    const chCount = Array.isArray(ch.models) ? ch.models.length : 0;

    const builtinCard = `
      <div class="tg-provider-card">
        <div class="tg-provider-main" data-action="refresh-codexhost" title="${escapeHtml(copy.app.refresh)}">
          <div class="tg-provider-avatar" data-builtin="true">
            CH
            <span class="tg-provider-proto">✦</span>
          </div>
          <div class="tg-provider-info">
            <div class="tg-provider-title-row">
              <span class="tg-provider-name">${escapeHtml(copy.providers.builtinTitle)}</span>
              <span class="tg-badge tg-badge-accent">${escapeHtml(copy.providers.builtinBadge)}</span>
              ${
                ch.connected
                  ? `<span class="tg-badge tg-badge-ok">${escapeHtml(copy.providers.statusConnected)}</span>`
                  : `<span class="tg-badge">${escapeHtml(copy.app.unavailable)}</span>`
              }
            </div>
            <div class="tg-provider-sub">
              ${escapeHtml(
                ch.connected
                  ? fmt(copy.providers.builtinSubConnected, { count: chCount })
                  : copy.providers.builtinSubOffline,
              )}
            </div>
          </div>
        </div>
        <div class="tg-provider-controls">
          <button type="button" class="tg-btn tg-btn-ghost" data-action="refresh-codexhost">${escapeHtml(copy.app.refresh)}</button>
          <button
            type="button"
            class="tg-switch"
            role="switch"
            aria-checked="${state.settings.codexHostEnabled ? "true" : "false"}"
            aria-label="${escapeHtml(copy.providers.builtinTitle)}"
            data-action="toggle-provider"
            data-id="${CODEXHOST_PROVIDER_ID}"
          ></button>
        </div>
      </div>
    `;

    const customCards = state.providers.length
      ? state.providers
          .map((p) => {
            const totalModels = new Set([...(p.models || []), ...(p.manualModels || [])]).size;
            const mono = providerMonogram(p.name, p.baseUrl);
            const sub = formatEndpointSubtitle(p.baseUrl);
            const protoTag = p.protocol === "anthropic" ? "A" : p.protocol === "gemini" ? "G" : "O";
            const statusBadge =
              p.lastStatus === "connected"
                ? `<span class="tg-badge tg-badge-ok">${escapeHtml(fmt(copy.providers.modelCount, { count: totalModels }))}</span>`
                : p.lastStatus === "error"
                  ? `<span class="tg-badge tg-badge-err">${escapeHtml(copy.providers.statusError)}</span>`
                  : `<span class="tg-badge">${escapeHtml(copy.providers.statusUntested)}</span>`;
            const menuOpen = state.openMenuId === p.id;

            return `
              <div class="tg-provider-card">
                <div class="tg-provider-main" data-action="edit-provider" data-id="${escapeHtml(p.id)}">
                  <div class="tg-provider-avatar">
                    ${escapeHtml(mono)}
                    <span class="tg-provider-proto">${protoTag}</span>
                  </div>
                  <div class="tg-provider-info">
                    <div class="tg-provider-title-row">
                      <span class="tg-provider-name">${escapeHtml(p.name)}</span>
                      ${statusBadge}
                      ${p.hasApiKey ? `<span class="tg-badge">${escapeHtml(p.keyHint || "KEY")}</span>` : ""}
                    </div>
                    <div class="tg-provider-sub">${escapeHtml(sub)}${p.lastError ? ` · ${escapeHtml(p.lastError)}` : ""}</div>
                  </div>
                </div>
                <div class="tg-provider-controls">
                  <div class="tg-menu-wrap">
                    <button
                      type="button"
                      class="tg-icon-btn"
                      data-action="toggle-menu"
                      data-id="${escapeHtml(p.id)}"
                      aria-label="More"
                    >${MORE_SVG}</button>
                    ${
                      menuOpen
                        ? `
                      <div class="tg-menu" role="menu">
                        <button type="button" class="tg-menu-item" data-action="edit-provider" data-id="${escapeHtml(p.id)}">${escapeHtml(copy.providers.menuEdit)}</button>
                        <button type="button" class="tg-menu-item" data-action="test-provider" data-id="${escapeHtml(p.id)}">${escapeHtml(copy.providers.menuTest)}</button>
                        <button type="button" class="tg-menu-item" data-danger="true" data-action="delete-provider" data-id="${escapeHtml(p.id)}">${escapeHtml(copy.providers.menuDelete)}</button>
                      </div>
                    `
                        : ""
                    }
                  </div>
                  <button
                    type="button"
                    class="tg-switch"
                    role="switch"
                    aria-checked="${p.enabled ? "true" : "false"}"
                    aria-label="${escapeHtml(p.name)}"
                    data-action="toggle-provider"
                    data-id="${escapeHtml(p.id)}"
                  ></button>
                </div>
              </div>
            `;
          })
          .join("")
      : `
        <div class="tg-empty-card">
          <h3>${escapeHtml(copy.providers.emptyTitle)}</h3>
          <p>${escapeHtml(copy.providers.emptyBody)}</p>
        </div>
      `;

    return `
      <section class="tg-section">
        <div class="tg-section-head">
          <div>
            <h2 class="tg-section-title">${escapeHtml(copy.providers.sectionTitle)}</h2>
            <p class="tg-section-sub">${escapeHtml(copy.providers.sectionHint)}</p>
          </div>
          <button type="button" class="tg-btn tg-btn-primary" data-action="open-add-wizard">
            ${PLUS_SVG}
            <span>${escapeHtml(copy.providers.addBtn)}</span>
          </button>
        </div>
        <div class="tg-provider-list">
          ${customCards}
          ${builtinCard}
        </div>
      </section>
    `;
  }

  function renderSettingsSection() {
    const copy = t();
    const s = state.settings;
    const isVaried =
      s.routing.vcs &&
      s.routing.title &&
      !sameModelTarget(s.routing.vcs, s.routing.title);

    return `
      <section class="tg-section">
        <div class="tg-section-head">
          <h2 class="tg-section-title">${escapeHtml(copy.settings.sectionTitle)}</h2>
        </div>

        <div class="tg-card">
          <div class="tg-row">
            <div class="tg-row-copy">
              <div class="tg-row-title">${escapeHtml(copy.settings.modelTitle)}</div>
              <p class="tg-row-desc">${escapeHtml(copy.settings.modelDesc)}</p>
            </div>
            <div class="tg-row-actions">
              ${isVaried ? `<span class="tg-badge">${escapeHtml(copy.app.varied)}</span>` : ""}
              ${renderModelPill("title", s.routing.title)}
              <select class="tg-select tg-select-inline" data-setting="reasoningEffort" aria-label="${escapeHtml(copy.settings.effortLabel)}">
                ${REASONING_EFFORTS.map(
                  (lvl) =>
                    `<option value="${lvl}" ${s.reasoningEffort === lvl ? "selected" : ""}>${escapeHtml(copy.settings.effortOptions[lvl])}</option>`,
                ).join("")}
              </select>
            </div>
          </div>

          <button
            type="button"
            class="tg-disclosure-btn"
            aria-expanded="${state.advancedOpen ? "true" : "false"}"
            data-action="toggle-advanced"
          >
            <span class="tg-disclosure-chevron">${CHEVRON_SVG}</span>
            <span>${escapeHtml(copy.settings.advancedToggle)}</span>
          </button>

          ${
            state.advancedOpen
              ? `
            <div class="tg-advanced-body">
              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.vcsModelTitle)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.vcsModelDesc)}</p>
                </div>
                <div class="tg-row-actions">
                  ${renderModelPill("vcs", s.routing.vcs, { allowFollow: true })}
                </div>
              </div>

              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.voiceModelTitle)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.voiceModelDesc)}</p>
                </div>
                <div class="tg-row-actions">
                  ${renderModelPill("voice", s.routing.voice, { allowFollow: true })}
                </div>
              </div>

              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.autoTitleLabel)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.autoTitleDesc)}</p>
                </div>
                <select class="tg-select tg-select-inline" data-setting="titleGenerationMode">
                  ${TITLE_GENERATION_MODES.map(
                    (mode) =>
                      `<option value="${mode}" ${s.titleGenerationMode === mode ? "selected" : ""}>${escapeHtml(copy.settings.titleModes[mode])}</option>`,
                  ).join("")}
                </select>
              </div>

              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.showInlineLabel)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.showInlineDesc)}</p>
                </div>
                <button
                  type="button"
                  class="tg-switch"
                  role="switch"
                  aria-checked="${s.showInlineControls ? "true" : "false"}"
                  data-toggle-setting="showInlineControls"
                ></button>
              </div>

              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.hideAfterFirstLabel)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.hideAfterFirstDesc)}</p>
                </div>
                <button
                  type="button"
                  class="tg-switch"
                  role="switch"
                  aria-checked="${s.hideAfterFirstTitle ? "true" : "false"}"
                  data-toggle-setting="hideAfterFirstTitle"
                ></button>
              </div>

              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.showComposerBtnLabel)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.showComposerBtnDesc)}</p>
                </div>
                <button
                  type="button"
                  class="tg-switch"
                  role="switch"
                  aria-checked="${s.showComposerButton ? "true" : "false"}"
                  data-toggle-setting="showComposerButton"
                ></button>
              </div>

              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.commitStyleLabel)}</div>
                </div>
                <select class="tg-select tg-select-inline" data-setting="commitStyle">
                  ${COMMIT_STYLES.map(
                    (st) =>
                      `<option value="${st}" ${s.commitStyle === st ? "selected" : ""}>${escapeHtml(copy.settings.commitStyles[st])}</option>`,
                  ).join("")}
                </select>
              </div>

              <div class="tg-row tg-row-column">
                <div class="tg-grid-3">
                  <div class="tg-field">
                    <label>${escapeHtml(copy.settings.temperatureLabel)}</label>
                    <input class="tg-input" type="number" step="0.1" min="0" max="1.5" value="${s.temperature}" data-num-setting="temperature" />
                  </div>
                  <div class="tg-field">
                    <label>${escapeHtml(copy.settings.maxTokensLabel)}</label>
                    <input class="tg-input" type="number" step="64" min="64" max="8192" value="${s.maxTokens}" data-num-setting="maxTokens" />
                  </div>
                  <div class="tg-field">
                    <label>${escapeHtml(copy.settings.timeoutLabel)}</label>
                    <input class="tg-input" type="number" step="5" min="10" max="180" value="${s.timeoutSeconds}" data-num-setting="timeoutSeconds" />
                  </div>
                </div>
              </div>
            </div>
          `
              : ""
          }

          <div class="tg-row tg-row-column">
            <div class="tg-inline-row" style="justify-content: space-between;">
              <div>
                <div class="tg-row-title">${escapeHtml(copy.settings.titleInstTitle)}</div>
                <p class="tg-row-desc">${escapeHtml(copy.settings.titleInstDesc)}</p>
              </div>
              ${
                s.titleInstructions
                  ? `<button type="button" class="tg-btn tg-btn-ghost" data-action="reset-title-inst">${escapeHtml(copy.settings.resetInst)}</button>`
                  : ""
              }
            </div>
            <textarea
              class="tg-textarea"
              data-setting="titleInstructions"
              placeholder="${escapeHtml(copy.settings.titleInstPlaceholder)}"
            >${escapeHtml(s.titleInstructions)}</textarea>
          </div>

          <div class="tg-row">
            <div class="tg-row-copy">
              <div class="tg-row-title">${escapeHtml(copy.settings.streamTitle)}</div>
              <p class="tg-row-desc">${escapeHtml(copy.settings.streamDesc)}</p>
            </div>
            <div class="tg-row-actions">
              <select class="tg-select tg-select-inline" data-setting="streamMode">
                ${STREAM_MODES.map(
                  (mode) =>
                    `<option value="${mode}" ${s.streamMode === mode ? "selected" : ""}>${escapeHtml(copy.settings.streamModes[mode])}</option>`,
                ).join("")}
              </select>
            </div>
          </div>

          <div class="tg-row">
            <div class="tg-row-copy">
              <div class="tg-row-title">
                <span>${escapeHtml(copy.settings.workbenchEnabledLabel)}</span>
                <span class="tg-badge tg-badge-beta">${escapeHtml(copy.app.betaBadge)}</span>
              </div>
              <p class="tg-row-desc">${escapeHtml(copy.settings.workbenchEnabledDesc)}</p>
            </div>
            <button
              type="button"
              class="tg-switch"
              role="switch"
              aria-checked="${s.workbenchEnabled ? "true" : "false"}"
              aria-label="${escapeHtml(copy.settings.workbenchEnabledLabel)}"
              data-toggle-setting="workbenchEnabled"
            ></button>
          </div>

          ${
            s.workbenchEnabled
              ? `
            <div class="tg-beta-subpanel" data-workbench-subsettings="true">
              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.showWidgetLabel)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.showWidgetDesc)}</p>
                </div>
                <button
                  type="button"
                  class="tg-switch"
                  role="switch"
                  aria-checked="${s.showWidget ? "true" : "false"}"
                  aria-label="${escapeHtml(copy.settings.showWidgetLabel)}"
                  data-toggle-setting="showWidget"
                ></button>
              </div>

              ${
                s.showWidget
                  ? `
              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.widgetAutoTuckLabel)}</div>
                  <p class="tg-row-desc">${escapeHtml(copy.settings.widgetAutoTuckDesc)}</p>
                </div>
                <button
                  type="button"
                  class="tg-switch"
                  role="switch"
                  aria-checked="${s.widgetAutoTuck ? "true" : "false"}"
                  aria-label="${escapeHtml(copy.settings.widgetAutoTuckLabel)}"
                  data-toggle-setting="widgetAutoTuck"
                ></button>
              </div>
              `
                  : ""
              }

              <div class="tg-row">
                <div class="tg-row-copy">
                  <div class="tg-row-title">${escapeHtml(copy.settings.shortcutLabel)}</div>
                </div>
                <button
                  type="button"
                  class="tg-switch"
                  role="switch"
                  aria-checked="${s.shortcutEnabled ? "true" : "false"}"
                  aria-label="${escapeHtml(copy.settings.shortcutLabel)}"
                  data-toggle-setting="shortcutEnabled"
                ></button>
              </div>
            </div>
          `
              : ""
          }
        </div>
      </section>
    `;
  }

  function resolveWorkbenchAvailability(mode) {
    const activeSlot = slotForTask(mode);
    const activeTarget = resolveEffectiveTarget(state.settings.routing, activeSlot);
    const fallback = evaluateTargetAvailability(
      activeTarget,
      state.providers,
      state.codexHost,
      activeSlot,
    );
    const slotState = state.slots?.[activeSlot];
    const isTitleOnly =
      activeTarget?.providerId === CODEXHOST_PROVIDER_ID &&
      activeTarget?.modelId === CODEXHOST_AUTO_TITLE_MODEL_ID;
    const customTaskIncompatible = mode !== "title" && isTitleOnly;
    if (
      customTaskIncompatible ||
      fallback.reason === "incompatible" ||
      slotState?.reason === "incompatible" ||
      slotState?.incompatibleReason
    ) {
      return {
        ...fallback,
        available: false,
        reason: "incompatible",
        incompatibleReason:
          fallback.incompatibleReason ||
          slotState?.incompatibleReason ||
          "「CodexHost 内置轻量标题模型」仅适用于会话标题生成，当前任务请选择具体模型或自定义 API。",
      };
    }
    return fallback;
  }

  function renderWorkbench() {
    const copy = t();
    const wb = state.wb;
    const activeSlot = slotForTask(wb.mode);
    const availability = resolveWorkbenchAvailability(wb.mode);

    const modes = [
      { id: "title", label: copy.workbench.modeTitle },
      { id: "commit", label: copy.workbench.modeCommit },
      { id: "pr", label: copy.workbench.modePr },
      { id: "branch", label: copy.workbench.modeBranch },
      { id: "voice", label: copy.workbench.modeVoice },
      { id: "custom", label: copy.workbench.modeCustom },
    ];

    const isGitMode = wb.mode === "commit" || wb.mode === "pr" || wb.mode === "branch";

    let inputControls = "";
    if (wb.mode === "title") {
      inputControls = `
        <div class="tg-field">
          <label>${escapeHtml(copy.workbench.sessionLabel)}</label>
          <div class="tg-inline-row">
            <select class="tg-select" data-wb="selectedThreadId">
              <option value="">${escapeHtml(copy.workbench.sessionManualOption)}</option>
              ${state.sessions
                .map((sess) => {
                  const label = sess.title || sess.preview || sess.threadId;
                  return `<option value="${escapeHtml(sess.threadId)}" ${wb.selectedThreadId === sess.threadId ? "selected" : ""}>${escapeHtml(label.slice(0, 72))}</option>`;
                })
                .join("")}
            </select>
            <button type="button" class="tg-btn" data-action="wb-reload-sessions">${escapeHtml(copy.workbench.sessionReload)}</button>
          </div>
        </div>
        <div class="tg-field">
          <textarea
            class="tg-textarea"
            data-wb="inputText"
            placeholder="${escapeHtml(copy.workbench.sessionInputPlaceholder)}"
          >${escapeHtml(wb.inputText)}</textarea>
        </div>
      `;
    } else if (isGitMode) {
      inputControls = `
        <div class="tg-field">
          <label>${escapeHtml(copy.workbench.repoLabel)}</label>
          <div class="tg-inline-row">
            <input
              class="tg-input"
              list="tg-workspace-list"
              data-wb="repoPath"
              value="${escapeHtml(wb.repoPath)}"
              placeholder="${escapeHtml(copy.workbench.repoPlaceholder)}"
            />
            <datalist id="tg-workspace-list">
              ${state.workspaces.map((ws) => `<option value="${escapeHtml(ws)}"></option>`).join("")}
            </datalist>
            ${
              wb.mode === "commit"
                ? `
              <select class="tg-select tg-select-inline" data-wb="gitScope">
                <option value="auto" ${wb.gitScope === "auto" ? "selected" : ""}>${escapeHtml(copy.workbench.repoScopeAuto)}</option>
                <option value="staged" ${wb.gitScope === "staged" ? "selected" : ""}>${escapeHtml(copy.workbench.repoScopeStaged)}</option>
                <option value="unstaged" ${wb.gitScope === "unstaged" ? "selected" : ""}>${escapeHtml(copy.workbench.repoScopeUnstaged)}</option>
              </select>
            `
                : wb.mode === "pr"
                  ? `
              <input
                class="tg-input"
                style="max-width: 150px;"
                data-wb="baseBranch"
                value="${escapeHtml(wb.baseBranch)}"
                placeholder="${escapeHtml(copy.workbench.repoBaseBranch)} (main)"
              />
            `
                  : ""
            }
            <button type="button" class="tg-btn" data-action="wb-inspect-git" ${wb.gitInspecting ? "disabled" : ""}>
              ${escapeHtml(copy.workbench.repoInspectBtn)}
            </button>
          </div>
        </div>
        <div class="tg-banner">
          ${escapeHtml(
            wb.gitSummary
              ? fmt(copy.workbench.repoSummaryLoaded, {
                  branch: wb.gitSummary.branch,
                  staged: wb.gitSummary.stagedCount,
                  unstaged: wb.gitSummary.unstagedCount,
                  commits: wb.gitSummary.recentCommits?.length || 0,
                })
              : copy.workbench.repoSummaryEmpty,
          )}
        </div>
        <div class="tg-field">
          <textarea
            class="tg-textarea"
            data-wb="inputText"
            placeholder="${escapeHtml(
              wb.mode === "branch"
                ? copy.workbench.branchPromptPlaceholder
                : copy.workbench.extraContextPlaceholder,
            )}"
          >${escapeHtml(wb.inputText)}</textarea>
        </div>
      `;
    } else if (wb.mode === "voice") {
      inputControls = `
        <div class="tg-field">
          <textarea
            class="tg-textarea"
            style="min-height: 120px;"
            data-wb="inputText"
            placeholder="${escapeHtml(copy.workbench.voicePlaceholder)}"
          >${escapeHtml(wb.inputText)}</textarea>
        </div>
      `;
    } else {
      inputControls = `
        <div class="tg-preset-row">
          ${copy.workbench.quickPresets
            .map(
              (preset, idx) =>
                `<button type="button" class="tg-preset-btn" data-action="wb-preset" data-idx="${idx}">${escapeHtml(preset.label)}</button>`,
            )
            .join("")}
        </div>
        <div class="tg-field">
          <textarea
            class="tg-textarea"
            style="min-height: 120px;"
            data-wb="inputText"
            placeholder="${escapeHtml(copy.workbench.customPlaceholder)}"
          >${escapeHtml(wb.inputText)}</textarea>
        </div>
      `;
    }

    const streamHint = wb.running
      ? state.settings.streamMode === "complete"
        ? copy.workbench.streamingComplete
        : state.settings.streamMode === "token"
          ? copy.workbench.streamingToken
          : wb.inCodeBlock
            ? copy.workbench.streamingCode
            : copy.workbench.streamingParagraph
      : "";

    return `
      <section class="tg-section">
        <div class="tg-workbench-modes">
          ${modes
            .map(
              (m) => `
            <button
              type="button"
              class="tg-mode-chip"
              aria-pressed="${wb.mode === m.id ? "true" : "false"}"
              data-action="wb-mode"
              data-mode="${m.id}"
            >${escapeHtml(m.label)}</button>
          `,
            )
            .join("")}
        </div>

        ${
          !availability.available
            ? `<div class="tg-banner tg-banner-err" style="margin-bottom: 14px;">${escapeHtml(availability.incompatibleReason || copy.workbench.noModelWarning)}</div>`
            : ""
        }

        <div class="tg-wb-grid">
          <div class="tg-wb-panel">
            <div class="tg-inline-row" style="justify-content: space-between;">
              <span class="tg-badge">${escapeHtml(availability.available ? `${availability.providerName} · ${availability.label}` : copy.app.unset)}</span>
              ${renderModelPill(activeSlot, state.settings.routing[activeSlot], { allowFollow: activeSlot !== "title" })}
            </div>

            ${inputControls}

            <div class="tg-inline-row" style="justify-content: flex-end;">
              ${
                wb.running
                  ? `<button type="button" class="tg-btn tg-btn-danger" data-action="wb-stop">${escapeHtml(copy.workbench.stopBtn)}</button>`
                  : `<button type="button" class="tg-btn tg-btn-primary" data-action="wb-generate" ${!availability.available ? "disabled" : ""}>${escapeHtml(copy.workbench.generateBtn)}</button>`
              }
            </div>
          </div>

          <div class="tg-wb-panel">
            <div class="tg-inline-row" style="justify-content: space-between;">
              <div class="tg-row-title">${escapeHtml(copy.workbench.outputTitle)}</div>
              <div class="tg-inline-row">
                ${
                  wb.modelLabel
                    ? `<span class="tg-badge">${escapeHtml(fmt(copy.workbench.metaModel, { model: wb.modelLabel }))}</span>`
                    : ""
                }
                ${
                  wb.elapsedMs > 0
                    ? `<span class="tg-badge">${escapeHtml(fmt(copy.workbench.metaElapsed, { ms: wb.elapsedMs }))}</span>`
                    : ""
                }
                ${
                  wb.visibleText
                    ? `<button type="button" class="tg-btn" data-action="wb-copy">${escapeHtml(copy.app.copy)}</button>`
                    : ""
                }
                ${
                  wb.mode === "title" && wb.selectedThreadId && wb.visibleText && !wb.running
                    ? `<button type="button" class="tg-btn tg-btn-primary" data-action="wb-apply-title">${escapeHtml(copy.workbench.applyTitleBtn)}</button>`
                    : ""
                }
              </div>
            </div>

            ${wb.error ? `<div class="tg-banner tg-banner-err">${escapeHtml(wb.error)}</div>` : ""}

            <div class="tg-output-box" data-empty="${wb.visibleText ? "false" : "true"}">${escapeHtml(
              wb.visibleText || copy.workbench.outputEmpty,
            )}</div>

            ${
              streamHint
                ? `<div class="tg-stream-hint"><span class="tg-pulse"></span><span>${escapeHtml(streamHint)}</span></div>`
                : ""
            }
          </div>
        </div>
      </section>
    `;
  }

  function renderWizardModal() {
    const w = state.wizard;
    if (!w) return "";
    const copy = t();
    const title =
      w.mode === "edit"
        ? fmt(copy.wizard.titleEdit, { name: w.name || formatEndpointSubtitle(w.baseUrl) })
        : copy.wizard.titleAdd;

    const originReuseGuard = shouldShowOriginReuseGuard(w);
    const step1Body = `
      ${w.error ? `<div class="tg-banner tg-banner-err">${escapeHtml(w.error)}</div>` : ""}
      ${w.warning ? `<div class="tg-banner">${escapeHtml(w.warning)}</div>` : ""}
      <div class="tg-field">
        <label>${escapeHtml(copy.wizard.baseUrlLabel)}</label>
        <input
          class="tg-input"
          type="url"
          data-wiz="baseUrl"
          value="${escapeHtml(w.baseUrl)}"
          placeholder="${escapeHtml(copy.wizard.baseUrlPlaceholder)}"
        />
      </div>

      ${
        originReuseGuard
          ? `
        <div class="tg-banner tg-banner-err" data-origin-reuse-warning="true">
          <div>${escapeHtml(copy.wizard.originChangedWarn)}</div>
          <label style="display: flex; align-items: center; gap: 8px; margin-top: 8px; cursor: pointer;">
            <input
              type="checkbox"
              data-wiz-check="confirmReuseApiKey"
              ${w.confirmReuseApiKey ? "checked" : ""}
            />
            <span>${escapeHtml(copy.wizard.originConfirmReuse)}</span>
          </label>
        </div>
      `
          : ""
      }

      <div class="tg-field">
        <label>${escapeHtml(copy.wizard.protocolLabel)}</label>
        <div class="tg-segmented">
          <button
            type="button"
            class="tg-seg-btn"
            aria-pressed="${w.protocol === "openai-chat" ? "true" : "false"}"
            data-action="wiz-protocol"
            data-protocol="openai-chat"
          >${escapeHtml(copy.wizard.protocolOpenAI)}</button>
          <button
            type="button"
            class="tg-seg-btn"
            aria-pressed="${w.protocol === "anthropic" ? "true" : "false"}"
            data-action="wiz-protocol"
            data-protocol="anthropic"
          >${escapeHtml(copy.wizard.protocolAnthropic)}</button>
          <button
            type="button"
            class="tg-seg-btn"
            aria-pressed="${w.protocol === "gemini" ? "true" : "false"}"
            data-action="wiz-protocol"
            data-protocol="gemini"
          >${escapeHtml(copy.wizard.protocolGemini)}</button>
        </div>
      </div>

      <div class="tg-field">
        <div class="tg-inline-row" style="justify-content: space-between; margin-bottom: 6px;">
          <label style="margin: 0;">${escapeHtml(copy.wizard.apiKeyLabel)}</label>
          ${
            w.hasApiKey && !w.clearKey
              ? `<button type="button" class="tg-btn tg-btn-ghost" data-action="wiz-clear-key">${escapeHtml(copy.wizard.clearKey)}</button>`
              : ""
          }
        </div>
        <input
          class="tg-input"
          type="password"
          autocomplete="off"
          data-wiz="apiKey"
          value="${escapeHtml(w.apiKey)}"
          placeholder="${escapeHtml(
            w.hasApiKey && !w.clearKey
              ? copy.wizard.apiKeyPlaceholderSaved
              : copy.wizard.apiKeyPlaceholderNew,
          )}"
        />
      </div>

      <div class="tg-field">
        <label>${escapeHtml(copy.wizard.nameLabel)}</label>
        <input
          class="tg-input"
          type="text"
          data-wiz="name"
          value="${escapeHtml(w.name)}"
          placeholder="${escapeHtml(copy.wizard.namePlaceholder)}"
        />
      </div>

      <div class="tg-field">
        <label>${escapeHtml(copy.wizard.manualModelsLabel)}</label>
        <input
          class="tg-input"
          type="text"
          data-wiz="manualModelsText"
          value="${escapeHtml(w.manualModelsText)}"
          placeholder="${escapeHtml(copy.wizard.manualModelsPlaceholder)}"
        />
      </div>
    `;

    const bannerText = w.usedManual
      ? fmt(copy.wizard.connectedBannerManual, { name: w.name, count: w.connectedCount })
      : fmt(copy.wizard.connectedBanner, { name: w.name, count: w.connectedCount });

    const step2Body = `
      <div class="tg-banner tg-banner-ok">${escapeHtml(bannerText)}</div>
      ${w.warning ? `<div class="tg-banner">${escapeHtml(w.warning)}</div>` : ""}
      <div class="tg-slot-list">
        <div class="tg-slot-row">
          <div>
            <div class="tg-slot-label">${escapeHtml(copy.wizard.slotTitle)}</div>
          </div>
          ${renderModelPill("title", state.settings.routing.title)}
        </div>
        <div class="tg-slot-row">
          <div>
            <div class="tg-slot-label">${escapeHtml(copy.wizard.slotVcs)}</div>
          </div>
          ${renderModelPill("vcs", state.settings.routing.vcs, { allowFollow: true })}
        </div>
        <div class="tg-slot-row">
          <div>
            <div class="tg-slot-label">${escapeHtml(copy.wizard.slotVoice)}</div>
            <div class="tg-slot-sub">${escapeHtml(copy.wizard.slotVoiceSub)}</div>
          </div>
          ${renderModelPill("voice", state.settings.routing.voice, { allowFollow: true })}
        </div>
      </div>
    `;

    return `
      <div class="tg-modal-backdrop" data-action="close-wizard-backdrop">
        <div class="tg-modal" role="dialog" aria-modal="true">
          <div class="tg-modal-head">
            <div>
              <h2>${escapeHtml(title)}</h2>
              <p class="tg-modal-desc">${escapeHtml(copy.wizard.desc)}</p>
            </div>
            <button type="button" class="tg-icon-btn" data-action="close-wizard" aria-label="${escapeHtml(copy.app.close)}">${CLOSE_SVG}</button>
          </div>

          <div class="tg-stepper">
            <button type="button" class="tg-step" data-active="${w.step === 1}" data-done="${w.step === 2}" data-action="wiz-goto-1">
              <span class="tg-step-num">${w.step === 2 ? CHECK_SVG : "1"}</span>
              <span>${escapeHtml(copy.wizard.step1)}</span>
            </button>
            <button type="button" class="tg-step" data-active="${w.step === 2}" data-done="false" ${w.providerId ? `data-action="wiz-goto-2"` : "disabled"}>
              <span class="tg-step-num">2</span>
              <span>${escapeHtml(copy.wizard.step2)}</span>
            </button>
          </div>

          <div class="tg-modal-body">
            ${w.step === 1 ? step1Body : step2Body}
          </div>

          <div class="tg-modal-foot ${w.step === 1 ? "tg-modal-foot-end" : ""}">
            ${
              w.step === 1
                ? `
              <button type="button" class="tg-btn" data-action="close-wizard">${escapeHtml(copy.app.cancel)}</button>
              <button type="button" class="tg-btn tg-btn-primary" data-action="wiz-save-next" ${w.saving ? "disabled" : ""}>
                ${escapeHtml(w.saving ? copy.wizard.testing : copy.wizard.saveAndContinue)}
              </button>
            `
                : `
              <button type="button" class="tg-btn" data-action="wiz-goto-1">${escapeHtml(copy.app.back)}</button>
              <button type="button" class="tg-btn tg-btn-primary" data-action="close-wizard">${escapeHtml(copy.app.done)}</button>
            `
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderModelPickerModal() {
    const picker = state.picker;
    if (!picker) return "";
    const copy = t();
    const q = picker.query.trim().toLowerCase();
    const currentTarget = state.settings.routing[picker.slot];
    const highlightId = state.wizard?.providerId || "";

    const groups = [];

    // 自定义提供方（优先置顶当前向导中正在编辑的提供方）
    const orderedProviders = [...state.providers]
      .filter((p) => p.enabled)
      .sort((a, b) => (a.id === highlightId ? -1 : b.id === highlightId ? 1 : 0));

    for (const p of orderedProviders) {
      const ids = [...new Set([...(p.models || []), ...(p.manualModels || [])])];
      // 将文本生成模型排在图像/语音/向量专用模型之前，更便于选择
      const isNonText = (id) => /(?:^|[-_/])(image|dall-e|tts|whisper|embedding|moderation)(?:$|[-_/0-9.])/iu.test(id);
      const matched = ids
        .filter((id) => !q || id.toLowerCase().includes(q) || p.name.toLowerCase().includes(q))
        .sort((a, b) => Number(isNonText(a)) - Number(isNonText(b)) || a.localeCompare(b));
      if (matched.length === 0) continue;
      groups.push({
        label: p.id === highlightId ? `${p.name} · ${copy.wizard.useThisProvider}` : p.name,
        items: matched.map((id) => ({
          providerId: p.id,
          modelId: id,
          displayLabel: id,
          sub: formatEndpointSubtitle(p.baseUrl),
        })),
      });
    }

    // CodexHost 当前模型
    if (state.settings.codexHostEnabled && state.codexHost.connected) {
      const chModels = (state.codexHost.models || []).filter(
        (m) =>
          (picker.slot === "title" || m.kind !== "native-title") &&
          (!q || m.label.toLowerCase().includes(q) || m.id.toLowerCase().includes(q)),
      );
      if (chModels.length > 0) {
        groups.push({
          label: copy.wizard.pickerCodexGroup,
          items: chModels.map((m) => ({
            providerId: CODEXHOST_PROVIDER_ID,
            modelId: m.id,
            displayLabel: m.label,
            sub: m.harnessName || "CodexHost",
          })),
        });
      }
    }

    return `
      <div class="tg-modal-backdrop" data-action="close-picker-backdrop" style="z-index: 75;">
        <div class="tg-modal tg-picker-modal" role="dialog" aria-modal="true">
          <div class="tg-modal-head">
            <h2>${escapeHtml(
              picker.slot === "vcs"
                ? copy.wizard.slotVcs
                : picker.slot === "voice"
                  ? copy.wizard.slotVoice
                  : copy.wizard.slotTitle,
            )}</h2>
            <button type="button" class="tg-icon-btn" data-action="close-picker" aria-label="${escapeHtml(copy.app.close)}">${CLOSE_SVG}</button>
          </div>
          <div class="tg-modal-body">
            <input
              class="tg-input"
              type="search"
              data-picker-search="true"
              value="${escapeHtml(picker.query)}"
              placeholder="${escapeHtml(copy.wizard.pickerSearch)}"
            />
            <div class="tg-picker-list">
              ${
                picker.slot !== "title"
                  ? `
                <button
                  type="button"
                  class="tg-picker-item"
                  data-selected="${currentTarget === null}"
                  data-action="pick-follow"
                >
                  <span>${escapeHtml(copy.wizard.pickerFollowOption)}</span>
                  <span class="tg-picker-item-sub">${escapeHtml(copy.app.followTextModel)}</span>
                </button>
              `
                  : ""
              }
              ${
                groups.length === 0
                  ? `<div class="tg-empty-card"><p>${escapeHtml(copy.wizard.pickerEmpty)}</p></div>`
                  : groups
                      .map(
                        (group) => `
                    <div class="tg-picker-group-label">${escapeHtml(group.label)}</div>
                    ${group.items
                      .map((item) => {
                        const selected =
                          currentTarget?.providerId === item.providerId &&
                          currentTarget?.modelId === item.modelId;
                        return `
                          <button
                            type="button"
                            class="tg-picker-item"
                            data-selected="${selected}"
                            data-action="pick-model"
                            data-provider-id="${escapeHtml(item.providerId)}"
                            data-model-id="${escapeHtml(item.modelId)}"
                            data-display-label="${escapeHtml(item.displayLabel)}"
                          >
                            <span>${escapeHtml(item.displayLabel)}</span>
                            <span class="tg-picker-item-sub">${escapeHtml(item.sub)}</span>
                          </button>
                        `;
                      })
                      .join("")}
                  `,
                      )
                      .join("")
              }
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function renderConfirmDeleteModal() {
    const target = state.confirmDelete;
    if (!target) return "";
    const copy = t();
    return `
      <div class="tg-modal-backdrop" data-action="cancel-delete-backdrop" style="z-index: 80;">
        <div class="tg-modal tg-picker-modal" role="dialog" aria-modal="true">
          <div class="tg-modal-head">
            <h2>${escapeHtml(copy.providers.menuDelete)}</h2>
            <button type="button" class="tg-icon-btn" data-action="cancel-delete" aria-label="${escapeHtml(copy.app.close)}">${CLOSE_SVG}</button>
          </div>
          <div class="tg-modal-body">
            <p class="tg-row-desc" style="margin: 0; font-size: 13.5px; color: var(--tg-text);">
              ${escapeHtml(fmt(copy.providers.confirmDelete, { name: target.name }))}
            </p>
          </div>
          <div class="tg-modal-foot tg-modal-foot-end">
            <button type="button" class="tg-btn" data-action="cancel-delete">${escapeHtml(copy.app.cancel)}</button>
            <button type="button" class="tg-btn tg-btn-danger" data-action="confirm-delete">${escapeHtml(copy.app.delete)}</button>
          </div>
        </div>
      </div>
    `;
  }

  function renderToast() {
    const existing = root.querySelector('[data-tg-toast="true"]');
    if (!state.toast) {
      existing?.remove();
      return;
    }
    if (existing) {
      existing.textContent = state.toast.message;
      existing.dataset.kind = state.toast.kind;
      return;
    }
    const el = doc.createElement("div");
    el.className = "tg-toast";
    el.dataset.tgToast = "true";
    el.dataset.kind = state.toast.kind;
    el.setAttribute("role", "status");
    el.textContent = state.toast.message;
    root.appendChild(el);
  }

  function render() {
    const copy = t();
    // 保留输入框焦点位置（尤其是搜索框或文本框打字时）
    const activeEl = root.getRootNode?.()?.activeElement || doc.activeElement;
    const focusKey =
      activeEl?.getAttribute?.("data-picker-search")
        ? "picker-search"
        : activeEl?.getAttribute?.("data-setting")
          ? `setting:${activeEl.getAttribute("data-setting")}`
          : activeEl?.getAttribute?.("data-wiz")
            ? `wiz:${activeEl.getAttribute("data-wiz")}`
            : activeEl?.getAttribute?.("data-wb")
              ? `wb:${activeEl.getAttribute("data-wb")}`
              : "";
    const selStart = typeof activeEl?.selectionStart === "number" ? activeEl.selectionStart : null;

    root.innerHTML = `
      <div class="tg-root" data-scheme="${escapeHtml(state.colorScheme)}">
        <div class="tg-shell">
          <header class="tg-header">
            <div class="tg-title-block">
              <h1>${escapeHtml(copy.app.title)}</h1>
              <p>${escapeHtml(copy.app.subtitle)}</p>
            </div>
            <div class="tg-header-right">
              <span class="tg-status-pill" data-online="${state.codexHost.connected ? "true" : "false"}">
                <span class="tg-status-dot"></span>
                <span>${escapeHtml(state.codexHost.connected ? copy.app.hostOnline : copy.app.hostOffline)}</span>
              </span>
            </div>
          </header>

          ${
            state.settings.workbenchEnabled
              ? `
          <nav class="tg-tabs" role="tablist">
            <button type="button" class="tg-tab" role="tab" aria-selected="${state.activeTab === "config"}" data-action="switch-tab" data-tab="config">
              ${escapeHtml(copy.app.tabProviders)} &amp; ${escapeHtml(copy.app.tabSettings)}
            </button>
            <button type="button" class="tg-tab" role="tab" aria-selected="${state.activeTab === "workbench"}" data-action="switch-tab" data-tab="workbench">
              <span>${escapeHtml(copy.app.tabWorkbench)}</span>
              <span class="tg-badge tg-badge-beta">${escapeHtml(copy.app.betaBadge)}</span>
            </button>
          </nav>
          `
              : ""
          }

          ${
            state.settings.workbenchEnabled && state.activeTab === "workbench"
              ? renderWorkbench()
              : `${renderProvidersSection()}${renderSettingsSection()}`
          }
        </div>
        ${renderWizardModal()}
        ${renderModelPickerModal()}
        ${renderConfirmDeleteModal()}
      </div>
    `;

    renderToast();

    if (focusKey) {
      let target = null;
      if (focusKey === "picker-search") target = root.querySelector('[data-picker-search="true"]');
      else if (focusKey.startsWith("setting:")) target = root.querySelector(`[data-setting="${focusKey.slice(8)}"]`);
      else if (focusKey.startsWith("wiz:")) target = root.querySelector(`[data-wiz="${focusKey.slice(4)}"]`);
      else if (focusKey.startsWith("wb:")) target = root.querySelector(`[data-wb="${focusKey.slice(3)}"]`);
      if (target && typeof target.focus === "function") {
        target.focus();
        if (selStart !== null && typeof target.setSelectionRange === "function") {
          try {
            target.setSelectionRange(selStart, selStart);
          } catch {
            // 忽略不支持选区的控件类型
          }
        }
      }
    }
  }

  async function runWorkbenchGenerate() {
    const wb = state.wb;
    if (wb.running) return;
    const availability = resolveWorkbenchAvailability(wb.mode);
    if (!availability.available) {
      wb.error = availability.incompatibleReason || t().workbench.noModelWarning;
      render();
      return;
    }
    wb.running = true;
    wb.error = "";
    wb.visibleText = "";
    wb.rawText = "";
    wb.bufferedChars = 0;
    wb.inCodeBlock = false;
    wb.elapsedMs = 0;
    wbAbort = new AbortController();
    render();

    try {
      await runStreamingJob(
        api,
        {
          task: wb.mode,
          locale: state.locale,
          input: wb.inputText,
          extraContext: wb.extraContext,
          threadId: wb.mode === "title" ? wb.selectedThreadId : "",
          repoPath: wb.mode === "commit" || wb.mode === "pr" || wb.mode === "branch" ? wb.repoPath : "",
          gitScope: wb.gitScope,
          baseBranch: wb.baseBranch,
          commitStyle: state.settings.commitStyle,
        },
        {
          streamMode: state.settings.streamMode,
          signal: wbAbort.signal,
          onUpdate(snap) {
            wb.visibleText = snap.visibleText;
            wb.rawText = snap.rawText;
            wb.bufferedChars = snap.bufferedChars;
            wb.inCodeBlock = snap.inCodeBlock;
            wb.modelLabel = snap.modelLabel;
            wb.elapsedMs = snap.elapsedMs;
            // 原地刷新输出框，避免流式阶段高频重建整棵 DOM 树
            const box = root.querySelector(".tg-output-box");
            if (box) {
              box.dataset.empty = wb.visibleText ? "false" : "true";
              box.textContent = wb.visibleText || t().workbench.outputEmpty;
            }
          },
        },
      );
    } catch (error) {
      if (error?.name !== "AbortError") {
        wb.error = error?.message || String(error);
      }
    } finally {
      wb.running = false;
      wbAbort = null;
      render();
    }
  }

  // ---------------- 事件委托 ----------------

  root.addEventListener(
    "click",
    async (event) => {
      const target = event.target.closest?.("[data-action], [data-toggle-setting]");
      if (!target) {
        if (state.openMenuId) {
          state.openMenuId = null;
          render();
        }
        return;
      }

      if (target.hasAttribute("data-toggle-setting")) {
        const key = target.getAttribute("data-toggle-setting");
        await saveSettingsPatch({ [key]: !state.settings[key] });
        return;
      }

      const action = target.getAttribute("data-action");
      if (action === "close-wizard-backdrop" && event.target !== target) return;
      if (action === "close-picker-backdrop" && event.target !== target) return;
      if (action === "cancel-delete-backdrop" && event.target !== target) return;

      if (action === "switch-tab") {
        const nextTab = target.getAttribute("data-tab") || "config";
        if (nextTab === "workbench" && !state.settings.workbenchEnabled) return;
        state.activeTab = nextTab;
        state.openMenuId = null;
        render();
        if (state.activeTab === "workbench") void loadSessions(false);
        return;
      }

      if (action === "open-add-wizard") {
        openAddWizard();
        return;
      }

      if (action === "toggle-menu") {
        event.stopPropagation();
        const id = target.getAttribute("data-id");
        state.openMenuId = state.openMenuId === id ? null : id;
        render();
        return;
      }

      if (action === "edit-provider") {
        const id = target.getAttribute("data-id");
        const prov = state.providers.find((p) => p.id === id);
        if (prov) openEditWizard(prov, 1);
        return;
      }

      if (action === "test-provider") {
        const id = target.getAttribute("data-id");
        state.openMenuId = null;
        render();
        try {
          const res = await invokeBackend(api, "provider.test", { id });
          await loadAll(false);
          if (res?.ok) {
            showToast(fmt(t().providers.modelCount, { count: res.models?.length || 0 }));
          } else {
            showToast(res?.error || t().providers.statusError, "error");
          }
        } catch (error) {
          showToast(error?.message || "Test failed", "error");
        }
        return;
      }

      if (action === "delete-provider") {
        const id = target.getAttribute("data-id");
        const prov = state.providers.find((p) => p.id === id);
        state.openMenuId = null;
        if (!prov) return;
        state.confirmDelete = { id: prov.id, name: prov.name };
        render();
        return;
      }

      if (action === "cancel-delete" || action === "cancel-delete-backdrop") {
        state.confirmDelete = null;
        render();
        return;
      }

      if (action === "confirm-delete") {
        const targetDel = state.confirmDelete;
        state.confirmDelete = null;
        render();
        if (!targetDel) return;
        await invokeBackend(api, "provider.delete", { id: targetDel.id });
        await loadAll(false);
        showToast(t().app.saved);
        return;
      }

      if (action === "toggle-provider") {
        const id = target.getAttribute("data-id");
        const current =
          id === CODEXHOST_PROVIDER_ID
            ? state.settings.codexHostEnabled
            : Boolean(state.providers.find((p) => p.id === id)?.enabled);
        await invokeBackend(api, "provider.toggle", { id, enabled: !current });
        await loadAll(false);
        return;
      }

      if (action === "refresh-codexhost") {
        await loadAll(true);
        showToast(t().app.saved);
        return;
      }

      if (action === "toggle-advanced") {
        state.advancedOpen = !state.advancedOpen;
        render();
        return;
      }

      if (action === "reset-title-inst") {
        await saveSettingsPatch({ titleInstructions: "" });
        return;
      }

      if (action === "close-wizard" || action === "close-wizard-backdrop") {
        state.wizard = null;
        render();
        return;
      }

      if (action === "wiz-goto-1") {
        if (state.wizard) {
          state.wizard.step = 1;
          render();
        }
        return;
      }

      if (action === "wiz-goto-2") {
        if (state.wizard?.providerId) {
          state.wizard.step = 2;
          render();
        }
        return;
      }

      if (action === "wiz-protocol") {
        if (state.wizard) {
          state.wizard.protocol = target.getAttribute("data-protocol") || "openai-chat";
          render();
        }
        return;
      }

      if (action === "wiz-clear-key") {
        if (state.wizard) {
          state.wizard.clearKey = true;
          state.wizard.apiKey = "";
          render();
        }
        return;
      }

      if (action === "wiz-save-next") {
        await submitWizardStep1();
        return;
      }

      if (action === "open-picker") {
        const slot = target.getAttribute("data-slot") || "title";
        state.picker = { slot, query: "" };
        render();
        return;
      }

      if (action === "close-picker" || action === "close-picker-backdrop") {
        state.picker = null;
        render();
        return;
      }

      if (action === "pick-follow") {
        if (!state.picker) return;
        const slot = state.picker.slot;
        const prev = state.settings.routing[slot];
        state.picker = null;
        state.settings = normalizeSettings({
          ...state.settings,
          routing: { ...state.settings.routing, [slot]: null },
        });
        render();
        const ok = await saveSettingsPatch({ routing: { [slot]: null } });
        if (!ok) {
          state.settings = normalizeSettings({
            ...state.settings,
            routing: { ...state.settings.routing, [slot]: prev },
          });
          render();
        }
        return;
      }

      if (action === "pick-model") {
        if (!state.picker) return;
        const slot = state.picker.slot;
        const providerId = target.getAttribute("data-provider-id");
        const modelId = target.getAttribute("data-model-id");
        const displayLabel = target.getAttribute("data-display-label");
        const prev = state.settings.routing[slot];
        const nextTarget = { providerId, modelId, displayLabel };
        state.picker = null;
        state.settings = normalizeSettings({
          ...state.settings,
          routing: { ...state.settings.routing, [slot]: nextTarget },
        });
        render();
        const ok = await saveSettingsPatch({
          routing: { [slot]: nextTarget },
        });
        if (!ok) {
          state.settings = normalizeSettings({
            ...state.settings,
            routing: { ...state.settings.routing, [slot]: prev },
          });
          render();
        }
        return;
      }

      // 工作台动作
      if (action === "wb-mode") {
        const nextMode = target.getAttribute("data-mode") || "title";
        if (nextMode !== state.wb.mode) {
          wbAbort?.abort();
          state.wb.running = false;
          state.wb.mode = nextMode;
          state.wb.error = "";
          state.wb.visibleText = "";
          state.wb.rawText = "";
          state.wb.modelLabel = "";
          state.wb.elapsedMs = 0;
          if (state.wb.lastAutoFilledThreadId) {
            state.wb.inputText = "";
            state.wb.lastAutoFilledThreadId = "";
          }
        }
        render();
        return;
      }

      if (action === "wb-reload-sessions") {
        await loadSessions(true);
        return;
      }

      if (action === "wb-inspect-git") {
        if (!state.wb.repoPath.trim()) {
          showToast(t().workbench.repoPlaceholder, "error");
          return;
        }
        state.wb.gitInspecting = true;
        state.wb.error = "";
        render();
        try {
          state.wb.gitSummary = await invokeBackend(api, "git.inspect", {
            repoPath: state.wb.repoPath,
            scope: state.wb.gitScope,
            baseBranch: state.wb.baseBranch,
          });
        } catch (error) {
          state.wb.gitSummary = null;
          state.wb.error = error?.message || String(error);
        } finally {
          state.wb.gitInspecting = false;
          render();
        }
        return;
      }

      if (action === "wb-preset") {
        const idx = Number(target.getAttribute("data-idx"));
        const preset = t().workbench.quickPresets[idx];
        if (preset) {
          state.wb.inputText = preset.prompt;
          render();
        }
        return;
      }

      if (action === "wb-generate") {
        await runWorkbenchGenerate();
        return;
      }

      if (action === "wb-stop") {
        wbAbort?.abort();
        return;
      }

      if (action === "wb-copy") {
        const ok = await copyToClipboard(state.wb.visibleText, doc);
        if (ok) showToast(t().app.copied);
        return;
      }

      if (action === "wb-apply-title") {
        try {
          const res = await invokeBackend(api, "session.rename", {
            threadId: state.wb.selectedThreadId,
            title: state.wb.visibleText,
          });
          showToast(fmt(t().workbench.applyTitleDone, { title: res?.name || state.wb.visibleText }));
          void loadSessions(false);
        } catch (error) {
          showToast(error?.message || "Failed to rename session", "error");
        }
      }
    },
    { signal: events.signal },
  );

  root.addEventListener(
    "input",
    (event) => {
      const el = event.target;
      if (!el) return;
      if (el.hasAttribute("data-wiz") && state.wizard) {
        const key = el.getAttribute("data-wiz");
        const wasGuarded = shouldShowOriginReuseGuard(state.wizard);
        const wasConfirmed = Boolean(state.wizard.confirmReuseApiKey);
        state.wizard[key] = el.value;
        if (key === "baseUrl" || key === "apiKey") {
          if (key === "baseUrl") {
            state.wizard.confirmReuseApiKey = false;
          }
          const nowGuarded = shouldShowOriginReuseGuard(state.wizard);
          if (nowGuarded !== wasGuarded || (key === "baseUrl" && wasConfirmed)) {
            render();
          }
        }
        return;
      }
      if (el.hasAttribute("data-picker-search") && state.picker) {
        state.picker.query = el.value;
        render();
        return;
      }
      if (el.hasAttribute("data-wb")) {
        const key = el.getAttribute("data-wb");
        state.wb[key] = el.value;
        if (key === "inputText") state.wb.lastAutoFilledThreadId = "";
        return;
      }
      if (el.getAttribute("data-setting") === "titleInstructions") {
        state.settings.titleInstructions = el.value;
        if (titleInstTimer) win.clearTimeout(titleInstTimer);
        titleInstTimer = win.setTimeout(() => {
          void saveSettingsPatch({ titleInstructions: state.settings.titleInstructions }, true);
        }, 450);
      }
    },
    { signal: events.signal },
  );

  root.addEventListener(
    "change",
    async (event) => {
      const el = event.target;
      if (!el) return;
      if (el.getAttribute("data-wiz-check") === "confirmReuseApiKey" && state.wizard) {
        state.wizard.confirmReuseApiKey = Boolean(el.checked);
        render();
        return;
      }
      if (el.hasAttribute("data-setting") && el.getAttribute("data-setting") !== "titleInstructions") {
        const key = el.getAttribute("data-setting");
        await saveSettingsPatch({ [key]: el.value });
        return;
      }
      if (el.hasAttribute("data-num-setting")) {
        const key = el.getAttribute("data-num-setting");
        const parsedNum = Number(el.value);
        if (Number.isFinite(parsedNum)) {
          await saveSettingsPatch({ [key]: parsedNum });
        }
        return;
      }
      if (el.getAttribute("data-wb") === "selectedThreadId") {
        const nextId = el.value;
        const canReplaceInput = !state.wb.inputText.trim() || Boolean(state.wb.lastAutoFilledThreadId);
        state.wb.selectedThreadId = nextId;
        if (!nextId) {
          if (state.wb.lastAutoFilledThreadId) {
            state.wb.inputText = "";
            state.wb.lastAutoFilledThreadId = "";
          }
          render();
          return;
        }
        render();
        const ctxRes = await invokeBackend(api, "session.context", { threadId: nextId }).catch(() => null);
        if (state.wb.selectedThreadId === nextId && ctxRes?.excerpt && canReplaceInput) {
          state.wb.inputText = ctxRes.excerpt;
          state.wb.lastAutoFilledThreadId = nextId;
          render();
        }
      } else if (el.hasAttribute("data-wb")) {
        const key = el.getAttribute("data-wb");
        state.wb[key] = el.value;
        if (key === "gitScope" || key === "baseBranch" || key === "repoPath") {
          state.wb.gitSummary = null;
          render();
        }
      }
    },
    { signal: events.signal },
  );

  // 响应宿主语言、主题与跨端设置同步
  const stopLocale = api.onLocaleChange((nextLocale) => {
    state.locale = nextLocale || "zh-CN";
    render();
  });

  const stopTheme = api.onColorSchemeChange((scheme) => {
    state.colorScheme = scheme || "dark";
    render();
  });

  const stopStorage = api.storage.onChange((nextSettings) => {
    // 宿主 settings.json 仅保存 settingsSchema 声明的标量项，合并保留本地扩展配置中的 routing 等字段
    state.settings = normalizeSettings({
      ...state.settings,
      ...(nextSettings && typeof nextSettings === "object" ? nextSettings : {}),
    });
    if (!state.settings.workbenchEnabled && state.activeTab === "workbench") {
      state.activeTab = "config";
      wbAbort?.abort();
    }
    render();
  });

  const onAbort = () => {
    events.abort();
    wbAbort?.abort();
  };
  api.signal.addEventListener("abort", onAbort, { once: true });

  render();
  await loadAll(false);

  return () => {
    stopLocale?.();
    stopTheme?.();
    stopStorage?.();
    api.signal.removeEventListener("abort", onAbort);
    if (toastTimer) win.clearTimeout(toastTimer);
    if (titleInstTimer) win.clearTimeout(titleInstTimer);
    wbAbort?.abort();
    events.abort();
    root.replaceChildren();
  };
}
