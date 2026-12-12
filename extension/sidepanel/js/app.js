import {
  DEFAULT_SETTINGS,
  LIMITS,
  isManagedBackendUrl,
  loadSettings,
  newId,
  normalizeBackendUrl,
  saveSettings,
} from "./config.js";
import { SessionStore } from "./store.js";
import {
  SpeechInput,
  SpeechOutput,
  ensureMicrophoneAccess,
  isInterruptOnly,
  looksLikeEcho,
  microphoneErrorMessage,
  speechRecognitionErrorMessage,
  speechRecognitionNetworkMessage,
  wordTokens,
} from "./speech.js";
import { DisplayCapture, displayCaptureErrorMessage } from "./media.js";
import {
  captureVisibleTab,
  getActiveTab,
  guessDocKind,
  isScriptableUrl,
  readActiveTabContext,
} from "./context.js";
import { BackendError, checkHealth, provisionSession, streamTurn } from "./api.js";
import { contextSourceLabel, summarizeReadingContext } from "./context-review.js";
import { fitCropSize, imagePointFromClient, normalizeCropRect } from "./region-crop.js";
import { transitionTurnState } from "./turn-state.js";

const STATE_LABELS = {
  idle: "Idle",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  interrupted: "Interrupted",
};

const SUBMIT_SILENCE_MS = 1300;
const INTERRUPT_STATE_MS = 650;
const DEFAULT_PLACEHOLDER = "Ask about what you're reading…";

const els = {};
let settings = { ...DEFAULT_SETTINGS };
let store = new SessionStore();
let speaker = null;
let mic = null;
let capture = null;

let appState = "idle";
let activeTab = null;
let currentTurn = null;
let submitTimer = null;
let interruptTimer = null;
let noticeTimer = null;

let manualAttachment = null;
let displayedAttachment = null;
let regionDraft = null;
let micReady = false;
let pttHeld = false;
let queryFinal = "";
let lastInterim = "";
let mockNoticeShown = false;
let initialized = false;
let sessionProvisionPromise = null;

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", init, { once: true });
} else {
  init();
}

async function init() {
  if (initialized) return;
  initialized = true;

  cacheElements();
  settings = await loadSettings();
  store = new SessionStore();
  await store.load();

  speaker = new SpeechOutput({
    onStart: handleSpeechStart,
    onEnd: handleSpeechEnd,
    onSentenceEnd: handleSentenceSpoken,
    onError: (code) => {
      const noVoices = speaker.getVoices().length === 0;
      const message = noVoices
        ? "No working speech voice is available in this browser. Sensei retried the system voice, but the Linux speech engine did not respond. The text remains in the transcript."
        : `Speech playback failed after retrying another voice (${code}). The text is still in the transcript.`;
      showNotice(message, {
        kind: "warn",
        sticky: true,
        actionLabel: "Voice settings",
        onAction: openSettings,
      });
    },
    onVoicesChanged: () => {
      if (els.settingsDialog?.open) renderVoiceOptions();
    },
  });
  speaker.setOptions({ rate: settings.rate, voiceURI: settings.voiceURI });

  mic = new SpeechInput({
    lang: settings.lang,
    onInterim: handleMicInterim,
    onFinal: handleMicFinal,
    onEnd: handleMicEnd,
    onError: handleMicError,
  });

  capture = new DisplayCapture(els.captureVideo, {
    onEnded: handleWatchEnded,
  });

  bindEvents();
  populateSettingsForm();
  renderHistory();
  setState("idle");
  updateWatchUI(false);
  updateContextChip("No page context", "No active page context yet.");
  await refreshMicPermissionState();
  await refreshActiveTab();
  void ensureManagedBackendSession().catch(() => {
    // A sleeping free service or temporary network error is retried on the
    // first question without blocking the rest of the side panel.
  });

  chrome.runtime.onMessage.addListener(onRuntimeMessage);
  chrome.runtime.sendMessage({ type: "SENSEI_PANEL_READY" }, (response) => {
    const error = chrome.runtime.lastError;
    if (error) return;
    if (response?.command) handleCommand(response.command);
  });

  els.textInput.focus();
}

function cacheElements() {
  const ids = [
    "transcript",
    "emptyState",
    "statePill",
    "stateLabel",
    "contextChip",
    "contextChipText",
    "notice",
    "noticeText",
    "noticeAction",
    "noticeClose",
    "attachment",
    "attachmentThumb",
    "attachmentLabel",
    "attachmentMeta",
    "clearAttachment",
    "liveLine",
    "liveText",
    "composer",
    "micBtn",
    "textInput",
    "sendBtn",
    "stopBtn",
    "watchBtn",
    "watchLabel",
    "snapBtn",
    "regionBtn",
    "newSessionBtn",
    "settingsBtn",
    "settingsDialog",
    "settingsForm",
    "closeSettingsBtn",
    "backendUrl",
    "sessionToken",
    "voiceSelect",
    "rateInput",
    "rateValue",
    "langSelect",
    "voiceBargeIn",
    "autoContext",
    "autoFrame",
    "testBackendBtn",
    "healthStatus",
    "clearSessionBtn",
    "contextDialog",
    "contextDialogTitle",
    "contextDialogIntro",
    "closeContextBtn",
    "contextSource",
    "contextTitle",
    "contextTextSize",
    "contextImageStatus",
    "contextTextPreviewWrap",
    "contextTextPreview",
    "contextImagePreviewWrap",
    "contextImagePreview",
    "rememberContextWrap",
    "rememberContextConsent",
    "cancelContextBtn",
    "approveContextBtn",
    "regionDialog",
    "closeRegionBtn",
    "regionCanvas",
    "regionHint",
    "cancelRegionBtn",
    "useRegionBtn",
    "captureVideo",
  ];

  for (const id of ids) {
    els[id] = document.getElementById(id);
  }
}

function bindEvents() {
  els.micBtn.addEventListener("click", () => {
    void onMicClick();
  });
  els.stopBtn.addEventListener("click", () => {
    void handleStop();
  });
  els.watchBtn.addEventListener("click", () => {
    void toggleWatch();
  });
  els.snapBtn.addEventListener("click", () => {
    void takeSnapshot();
  });
  els.regionBtn.addEventListener("click", () => {
    void startRegionCapture();
  });
  els.clearAttachment.addEventListener("click", clearManualAttachment);
  els.noticeClose.addEventListener("click", hideNotice);
  els.contextChip.addEventListener("click", () => {
    void inspectReadingContext();
  });
  els.closeContextBtn.addEventListener("click", () => els.contextDialog.close("cancel"));
  els.cancelContextBtn.addEventListener("click", () => els.contextDialog.close("cancel"));
  els.approveContextBtn.addEventListener("click", () => els.contextDialog.close("approve"));
  els.closeRegionBtn.addEventListener("click", cancelRegionCapture);
  els.cancelRegionBtn.addEventListener("click", cancelRegionCapture);
  els.useRegionBtn.addEventListener("click", useSelectedRegion);
  els.regionCanvas.addEventListener("pointerdown", handleRegionPointerDown);
  els.regionCanvas.addEventListener("pointermove", handleRegionPointerMove);
  els.regionCanvas.addEventListener("pointerup", handleRegionPointerUp);
  els.regionCanvas.addEventListener("pointercancel", handleRegionPointerCancel);
  els.regionDialog.addEventListener("close", clearRegionDraft);

  els.composer.addEventListener("submit", (event) => {
    event.preventDefault();
    const value = els.textInput.value.trim();
    if (!value) return;
    els.textInput.value = "";
    void ask(value);
  });

  els.transcript.addEventListener("click", (event) => {
    const button = event.target.closest?.("[data-prompt]");
    if (button) void ask(button.dataset.prompt || "");
  });

  els.newSessionBtn.addEventListener("click", () => {
    void startNewSession({ confirmFirst: true });
  });
  els.settingsBtn.addEventListener("click", openSettings);
  els.closeSettingsBtn.addEventListener("click", () => els.settingsDialog.close());
  els.settingsForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void saveSettingsFromForm();
  });
  els.testBackendBtn.addEventListener("click", () => {
    void testBackend();
  });
  els.clearSessionBtn.addEventListener("click", () => {
    void startNewSession({ confirmFirst: true, fromSettings: true });
  });
  els.rateInput.addEventListener("input", () => {
    els.rateValue.textContent = `${Number(els.rateInput.value).toFixed(2)}×`;
  });

  document.addEventListener("keydown", handleKeyDown);
  document.addEventListener("keyup", handleKeyUp);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden && mic?.mode === "barge") mic.abort();
  });

  window.addEventListener("beforeunload", () => {
    try {
      speaker?.cancel();
      mic?.abort();
      capture?.stop();
    } catch {
      /* ignore */
    }
  });
}

/* ------------------------------------------------------------------ *
 * State / UI
 * ------------------------------------------------------------------ */

function setState(next) {
  const value = STATE_LABELS[next] ? next : "idle";
  appState = transitionTurnState(appState, value);
  els.statePill.dataset.state = value;
  els.stateLabel.textContent = STATE_LABELS[value];
  document.body.dataset.state = value;

  const listening = value === "listening";
  els.micBtn.setAttribute("aria-pressed", String(listening));
  els.micBtn.setAttribute("aria-label", listening ? "Stop listening and send" : "Start listening");
  els.micBtn.title = listening
    ? "Stop listening and send (click, or release Space)"
    : "Talk (click or hold Space)";
  els.stopBtn.disabled = !(listening || value === "thinking" || value === "speaking");
  els.textInput.placeholder = listening ? "Listening — speak now, or type instead…" : DEFAULT_PLACEHOLDER;
}

function showNotice(
  text,
  { kind = "info", sticky = false, ttl = 5000, actionLabel = "", onAction = null } = {},
) {
  clearTimeout(noticeTimer);
  els.notice.hidden = false;
  els.notice.dataset.kind = kind;
  els.noticeText.textContent = text;

  if (actionLabel && typeof onAction === "function") {
    els.noticeAction.hidden = false;
    els.noticeAction.textContent = actionLabel;
    els.noticeAction.onclick = () => {
      hideNotice();
      onAction();
    };
  } else {
    els.noticeAction.hidden = true;
    els.noticeAction.onclick = null;
  }

  if (!sticky) {
    noticeTimer = setTimeout(hideNotice, ttl);
  }
}

function hideNotice() {
  clearTimeout(noticeTimer);
  els.notice.hidden = true;
  els.noticeAction.hidden = true;
  els.noticeAction.onclick = null;
}

function showLive(text) {
  els.liveLine.hidden = false;
  els.liveText.textContent = text || "Listening…";
}

function hideLive() {
  els.liveLine.hidden = true;
  els.liveText.textContent = "";
}

function updateContextChip(text, title) {
  els.contextChipText.textContent = text;
  els.contextChip.title = title || text;
}

function setContextChipFromCollection({ context, image, imageLabel }) {
  if (context?.source === "window") {
    updateContextChip("External window", context.title || "Shared window");
    return;
  }
  if (context?.selection) {
    updateContextChip(
      `Selection · ${formatNumber(context.selection.length)} chars`,
      `${context.title || "Selection"}\nSelected text: ${formatNumber(context.selection.length)} characters`,
    );
    return;
  }
  if (context?.focusedText) {
    updateContextChip(
      `Focus · ${formatNumber(context.focusedText.length)} chars`,
      `${context.title || "Focused passage"}\nParagraph near the center of the viewport`,
    );
    return;
  }
  const textLength = (context?.visibleText || context?.pageText || "").length;
  if (textLength > 0) {
    updateContextChip(
      `Page · ${formatNumber(textLength)} chars`,
      `${context.title || "Active page"}\n${context.url || ""}`,
    );
    return;
  }
  if (image) {
    updateContextChip("Frame attached", imageLabel || "A frame will be sent with the question.");
    return;
  }
  updateContextChip("No page text", context?.title || "No readable page text was found.");
}

async function inspectReadingContext() {
  if (els.contextDialog.open) return;
  try {
    const collected = currentTurn?.collected || (await collectReadingContext());
    await showContextReview(collected, { consent: false });
  } catch (error) {
    showNotice(
      `Couldn't inspect the reading context (${error instanceof Error ? error.message : String(error)}).`,
      { kind: "warn", ttl: 5000 },
    );
  }
}

function showContextReview(collected, { consent = false } = {}) {
  const summary = summarizeReadingContext(collected);
  els.contextDialogTitle.textContent = consent ? "Before Sensei sends context" : "Reading context";
  els.contextDialogIntro.textContent = consent
    ? "Review what will accompany this question. Nothing is sent until you continue."
    : "This is what Sensei would use for a question right now.";
  els.contextSource.textContent = contextSourceLabel(summary.source);
  els.contextTitle.textContent = summary.title;
  els.contextTextSize.textContent = summary.totalTextChars
    ? `${formatNumber(summary.totalTextChars)} characters total` +
      (summary.selectionChars
        ? ` · ${formatNumber(summary.selectionChars)} selected`
        : summary.focusedChars
          ? ` · ${formatNumber(summary.focusedChars)} focused`
          : "")
    : "No readable text";
  els.contextImageStatus.textContent = summary.hasImage ? summary.imageLabel : "No frame";

  els.contextTextPreviewWrap.hidden = !summary.previewText;
  els.contextTextPreview.textContent = summary.previewText
    ? `${summary.previewText}${summary.previewTruncated ? "\n…" : ""}`
    : "";
  els.contextImagePreviewWrap.hidden = !summary.hasImage;
  if (summary.hasImage) {
    els.contextImagePreview.src = collected.image;
  } else {
    els.contextImagePreview.removeAttribute("src");
  }

  els.rememberContextWrap.hidden = !consent;
  els.rememberContextConsent.checked = true;
  els.cancelContextBtn.hidden = !consent;
  els.approveContextBtn.textContent = consent ? "Continue and send" : "Done";
  els.contextDialog.returnValue = "";
  els.contextDialog.showModal();

  return new Promise((resolve) => {
    els.contextDialog.addEventListener(
      "close",
      () => {
        resolve({
          approved: !consent || els.contextDialog.returnValue === "approve",
          remember: consent && els.rememberContextConsent.checked,
        });
      },
      { once: true },
    );
  });
}

function updateWatchUI(active) {
  els.watchBtn.setAttribute("aria-pressed", String(active));
  els.watchLabel.textContent = active ? "Watching" : "Watch window";
  els.watchBtn.title = active
    ? "Stop sharing the selected window"
    : "Share a PDF, Word, or slide window";
}

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

function populateSettingsForm() {
  els.backendUrl.value = settings.backendUrl;
  els.sessionToken.value = settings.sessionToken;
  els.rateInput.value = String(settings.rate);
  els.rateValue.textContent = `${settings.rate.toFixed(2)}×`;
  els.voiceBargeIn.checked = Boolean(settings.voiceBargeIn);
  els.autoContext.checked = Boolean(settings.autoContext);
  els.autoFrame.checked = Boolean(settings.autoFrame);

  if (![...els.langSelect.options].some((option) => option.value === settings.lang)) {
    els.langSelect.add(new Option(settings.lang, settings.lang));
  }
  els.langSelect.value = settings.lang;

  renderVoiceOptions();
  els.healthStatus.hidden = true;
}

function renderVoiceOptions() {
  if (!speaker) return;
  const voices = speaker.getVoices();
  const selected = els.voiceSelect.value || settings.voiceURI || "";

  els.voiceSelect.replaceChildren(new Option("System default (Chrome decides)", ""));
  for (const voice of voices) {
    const suffix = voice.localService ? " · offline" : "";
    els.voiceSelect.add(new Option(`${voice.name} — ${voice.lang}${suffix}`, voice.voiceURI));
  }

  const exists = voices.some((voice) => voice.voiceURI === selected);
  els.voiceSelect.value = exists ? selected : "";
}

function openSettings() {
  populateSettingsForm();
  if (!els.settingsDialog.open) els.settingsDialog.showModal();
  els.voiceSelect.focus();
}

async function ensureManagedBackendSession({ force = false } = {}) {
  if (!isManagedBackendUrl(settings.backendUrl)) return;
  const expiresAt = Date.parse(settings.sessionExpiresAt || "");
  const fresh = settings.sessionToken && Number.isFinite(expiresAt) && expiresAt > Date.now() + 86400000;
  if (!force && fresh) return;
  if (sessionProvisionPromise) return sessionProvisionPromise;

  sessionProvisionPromise = (async () => {
    const session = await provisionSession({
      backendUrl: settings.backendUrl,
      installationId: settings.installationId || newId(),
    });
    settings = await saveSettings({
      ...settings,
      sessionToken: session.token,
      sessionExpiresAt: session.expiresAt,
      installationId: session.installationId,
    });
    if (els.settingsDialog?.open) populateSettingsForm();
  })();

  try {
    await sessionProvisionPromise;
  } finally {
    sessionProvisionPromise = null;
  }
}

async function saveSettingsFromForm() {
  try {
    const next = await saveSettings({
      backendUrl: els.backendUrl.value,
      sessionToken: els.sessionToken.value.trim(),
      lang: els.langSelect.value,
      voiceURI: els.voiceSelect.value,
      rate: Number(els.rateInput.value),
      voiceBargeIn: els.voiceBargeIn.checked,
      autoContext: els.autoContext.checked,
      autoFrame: els.autoFrame.checked,
      contextDisclosureAccepted: settings.contextDisclosureAccepted,
    });

    settings = next;
    speaker.setOptions({ rate: settings.rate, voiceURI: settings.voiceURI });
    mic.setLang(settings.lang);
    if (!settings.voiceBargeIn && mic.mode === "barge") mic.abort();

    populateSettingsForm();
    els.settingsDialog.close();
    showNotice("Settings saved.", { kind: "success", ttl: 3000 });
  } catch (error) {
    setHealthStatus(
      error instanceof Error ? error.message : String(error),
      false,
    );
  }
}

async function testBackend() {
  let backendUrl;
  try {
    backendUrl = normalizeBackendUrl(els.backendUrl.value);
  } catch (error) {
    setHealthStatus(error instanceof Error ? error.message : String(error), false);
    return;
  }

  els.testBackendBtn.disabled = true;
  setHealthStatus(`Testing ${backendUrl}…`, null);

  try {
    const result = await checkHealth({
      backendUrl,
      sessionToken: els.sessionToken.value.trim(),
    });
    if (result.ok) {
      const mock = result.body && typeof result.body === "object" && result.body.mock;
      setHealthStatus(
        `Connected${mock ? " — mock backend (canned replies)" : ""} · HTTP ${result.status}`,
        true,
      );
    } else {
      setHealthStatus(
        `Backend responded with HTTP ${result.status}. Check the URL and server logs.`,
        false,
      );
    }
  } catch (error) {
    setHealthStatus(
      `Could not reach ${backendUrl}. Start the Go server, then test again. (${
        error instanceof Error ? error.message : String(error)
      })`,
      false,
    );
  } finally {
    els.testBackendBtn.disabled = false;
  }
}

function setHealthStatus(text, ok) {
  els.healthStatus.hidden = false;
  els.healthStatus.textContent = text;
  if (ok === null) {
    delete els.healthStatus.dataset.ok;
  } else {
    els.healthStatus.dataset.ok = String(ok);
  }
}

/* ------------------------------------------------------------------ *
 * History rendering
 * ------------------------------------------------------------------ */

function renderHistory() {
  for (const node of els.transcript.querySelectorAll(".msg")) node.remove();
  els.emptyState.hidden = store.messages.length > 0;
  for (const message of store.messages) {
    els.transcript.appendChild(createMessageNode(message));
  }
  scrollToLatest(true);
}

function createMessageNode(message) {
  const article = document.createElement("article");
  article.className = `msg ${message.role}`;
  article.dataset.id = message.id;

  const head = document.createElement("div");
  head.className = "msg-head";
  const who = document.createElement("span");
  who.className = "who";
  who.textContent = message.role === "user" ? "You" : "Sensei";
  const time = document.createElement("time");
  time.dateTime = new Date(message.at).toISOString();
  time.textContent = formatTime(message.at);
  head.append(who, time);

  const body = document.createElement("p");
  body.className = "msg-body";
  article.append(head, body);

  refreshMessageNode(message, article);
  return article;
}

function appendMessage(message) {
  els.emptyState.hidden = true;
  const node = createMessageNode(message);
  els.transcript.appendChild(node);
  scrollToLatest(true);
  return node;
}

function refreshMessageNode(message, node = null) {
  const article =
    node || els.transcript.querySelector(`[data-id="${cssEscape(message.id)}"]`);
  if (!article) return;

  const body = article.querySelector(".msg-body");
  if (body) body.textContent = message.content || "";
  article.classList.toggle("streaming", Boolean(message.streaming));
  article.classList.toggle("interrupted", Boolean(message.interrupted));

  let meta = article.querySelector(".msg-meta");
  if (message.interrupted) {
    if (!meta) {
      meta = document.createElement("div");
      meta.className = "msg-meta";
      article.appendChild(meta);
    }
    meta.textContent = "Interrupted — ask a follow-up, or continue reading.";
  } else if (meta) {
    meta.remove();
  }
}

function removeMessageNode(id) {
  const node = els.transcript.querySelector(`[data-id="${cssEscape(id)}"]`);
  node?.remove();
  toggleEmptyState();
}

function toggleEmptyState() {
  els.emptyState.hidden = store.messages.length > 0;
}

function scrollToLatest(force = false) {
  const element = els.transcript;
  if (!element) return;
  const nearBottom =
    element.scrollHeight - element.scrollTop - element.clientHeight < 110;
  if (force || nearBottom) {
    element.scrollTop = element.scrollHeight;
  }
}

function formatTime(at) {
  try {
    return new Intl.DateTimeFormat(undefined, {
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(at));
  } catch {
    return "";
  }
}

function formatNumber(value) {
  const number = Number(value) || 0;
  return number.toLocaleString();
}

function cssEscape(value) {
  if (globalThis.CSS?.escape) return CSS.escape(value);
  return String(value).replace(/["\\]/g, "\\$&");
}

/* ------------------------------------------------------------------ *
 * Context / attachments
 * ------------------------------------------------------------------ */

async function refreshActiveTab() {
  activeTab = await getActiveTab();
  if (capture?.active) return;
  if (!activeTab) {
    updateContextChip("No active tab", "Open a page in this window.");
    return;
  }
  updateContextChip(
    compact(activeTab.title || "Untitled page", 36),
    `${activeTab.title || "Untitled page"}\n${activeTab.url || ""}`,
  );
}

async function collectReadingContext() {
  let image = manualAttachment?.dataUrl || null;
  let imageLabel = manualAttachment?.label || "Attached frame";
  let imageKind = manualAttachment ? manualAttachment.kind || "manual" : null;

  if (manualAttachment?.source === "window") {
    return {
      context: {
        source: "window",
        title: manualAttachment.title || "Shared window",
        url: "",
        selection: "",
        selectionVerbatim: "",
        focusedText: "",
        focusedVerbatim: "",
        focusKind: "none",
        visibleText: "",
        pageText: "",
        docKind: "window",
        headings: [],
      },
      image,
      imageLabel,
      imageKind,
    };
  }

  // A manual snapshot freezes the user's chosen moment. Only grab a fresh
  // Watch-window frame when there is no manual attachment waiting.
  if (capture.active && !manualAttachment) {
    try {
      const frame = await capture.grabFrame();
      return {
        context: {
          source: "window",
          title: frame.label || "Shared window",
          url: "",
          selection: "",
          selectionVerbatim: "",
          focusedText: "",
          focusedVerbatim: "",
          focusKind: "none",
          visibleText: "",
          pageText: "",
          docKind: "window",
          headings: [],
        },
        image: frame.dataUrl,
        imageLabel: `External window · ${compact(frame.label, 34)}`,
        imageKind: "window",
      };
    } catch (error) {
      showNotice(
        `Couldn't grab the shared window (${error instanceof Error ? error.message : String(error)}). Falling back to the active tab.`,
        { kind: "warn", ttl: 6000 },
      );
    }
  }

  const tab = (await getActiveTab()) || activeTab;
  activeTab = tab;

  let context = {
    source: "none",
    title: tab?.title || "",
    url: tab?.url || "",
    selection: "",
    selectionVerbatim: "",
    focusedText: "",
    focusedVerbatim: "",
    focusKind: "none",
    visibleText: "",
    pageText: "",
    docKind: guessDocKind(tab?.url || ""),
    headings: [],
  };

  if (settings.autoContext && tab) {
    const page = await readActiveTabContext(tab);
    if (page.ok) {
      context = {
        source: page.selection ? "selection" : "tab",
        title: page.title || tab.title || "",
        url: page.url || tab.url || "",
        selection: page.selection || "",
        selectionVerbatim: page.selectionVerbatim || "",
        focusedText: page.focusedText || "",
        focusedVerbatim: page.focusedVerbatim || "",
        focusKind: page.focusKind || "none",
        visibleText: page.visibleText || "",
        pageText: page.pageText || "",
        docKind: page.docKind || context.docKind,
        headings: page.headings || [],
      };
    } else {
      context.docKind = page.docKind || context.docKind;
    }
  }

  const text = `${context.selection || ""}${context.focusedText || ""}${context.visibleText || ""}${context.pageText || ""}`;
  const hasText = text.trim().length > 120;

  if (!image && settings.autoContext && settings.autoFrame && tab && !hasText) {
    try {
      image = await captureVisibleTab(tab.windowId);
      imageLabel = "Page snapshot";
      imageKind = "tab";
    } catch (error) {
      if (isScriptableUrl(tab.url || "")) {
        showNotice(
          `Couldn't snapshot this tab (${error instanceof Error ? error.message : String(error)}).`,
          { kind: "warn", ttl: 5000 },
        );
      }
    }
  }

  return { context, image, imageLabel, imageKind };
}

function setAttachmentPreview(dataUrl, label, metaText = "") {
  displayedAttachment = { dataUrl, label };
  els.attachmentThumb.src = dataUrl;
  els.attachmentLabel.textContent = label || "Frame attached";
  els.attachmentMeta.textContent = metaText || "Sent with your next question";
  els.attachment.hidden = false;
}

function clearAttachmentPreview() {
  displayedAttachment = null;
  els.attachment.hidden = true;
  els.attachmentThumb.removeAttribute("src");
}

function clearManualAttachment() {
  manualAttachment = null;
  clearAttachmentPreview();
}

function clearTurnAttachment() {
  if (!manualAttachment) clearAttachmentPreview();
}

async function takeSnapshot() {
  try {
    let dataUrl;
    let label;
    let source;
    let title;

    if (capture.active) {
      const frame = await capture.grabFrame();
      dataUrl = frame.dataUrl;
      label = `External window · ${compact(frame.label, 34)}`;
      source = "window";
      title = frame.label || "Shared window";
    } else {
      const tab = (await getActiveTab()) || activeTab;
      if (!tab || tab.id == null) throw new Error("No active tab to capture.");
      dataUrl = await captureVisibleTab(tab.windowId);
      label = `Page · ${compact(tab.title || "active tab", 30)}`;
      source = "tab";
      title = tab.title || "Active tab";
    }

    manualAttachment = { dataUrl, label, source, title, kind: "manual" };
    setAttachmentPreview(dataUrl, label, "Sent with your next question");
    showNotice("Frame attached. Ask your question whenever you're ready.", {
      kind: "info",
      ttl: 3500,
    });
  } catch (error) {
    showNotice(`Snapshot failed: ${error instanceof Error ? error.message : String(error)}`, {
      kind: "error",
      ttl: 6000,
    });
  }
}

async function startRegionCapture() {
  if (currentTurn || appState !== "idle") {
    showNotice("Finish or stop the current voice turn before selecting a new region.", {
      kind: "info",
      ttl: 4000,
    });
    return;
  }

  els.regionBtn.disabled = true;
  try {
    const frame = await captureFrameForAttachment();
    const image = await loadImage(frame.dataUrl);
    regionDraft = {
      ...frame,
      image,
      start: null,
      end: null,
      rect: null,
      pointerId: null,
    };

    els.regionCanvas.width = image.naturalWidth || image.width;
    els.regionCanvas.height = image.naturalHeight || image.height;
    els.regionHint.textContent = "Click and drag to draw a selection.";
    els.useRegionBtn.disabled = true;
    els.regionDialog.showModal();
    drawRegionDraft();
  } catch (error) {
    showNotice(`Region capture failed: ${error instanceof Error ? error.message : String(error)}`, {
      kind: "error",
      ttl: 6000,
    });
  } finally {
    els.regionBtn.disabled = false;
  }
}

async function captureFrameForAttachment() {
  if (capture.active) {
    const frame = await capture.grabFrame();
    return {
      dataUrl: frame.dataUrl,
      source: "window",
      title: frame.label || "Shared window",
    };
  }

  const tab = (await getActiveTab()) || activeTab;
  if (!tab || tab.id == null) throw new Error("No active tab to capture.");
  return {
    dataUrl: await captureVisibleTab(tab.windowId),
    source: "tab",
    title: tab.title || "Active tab",
  };
}

function handleRegionPointerDown(event) {
  if (!regionDraft || event.button !== 0) return;
  event.preventDefault();
  regionDraft.pointerId = event.pointerId;
  regionDraft.start = regionPoint(event);
  regionDraft.end = regionDraft.start;
  regionDraft.rect = null;
  els.useRegionBtn.disabled = true;
  els.regionHint.textContent = "Drag to cover the area you want Sensei to inspect.";
  try {
    els.regionCanvas.setPointerCapture(event.pointerId);
  } catch {
    /* pointer capture is best effort */
  }
  drawRegionDraft();
}

function handleRegionPointerMove(event) {
  if (!regionDraft || regionDraft.pointerId !== event.pointerId || !regionDraft.start) return;
  event.preventDefault();
  regionDraft.end = regionPoint(event);
  regionDraft.rect = normalizeCropRect(
    regionDraft.start,
    regionDraft.end,
    { width: els.regionCanvas.width, height: els.regionCanvas.height },
    1,
  );
  drawRegionDraft();
}

function handleRegionPointerUp(event) {
  if (!regionDraft || regionDraft.pointerId !== event.pointerId || !regionDraft.start) return;
  event.preventDefault();
  regionDraft.end = regionPoint(event);
  regionDraft.pointerId = null;
  regionDraft.rect = normalizeCropRect(
    regionDraft.start,
    regionDraft.end,
    { width: els.regionCanvas.width, height: els.regionCanvas.height },
  );
  els.useRegionBtn.disabled = !regionDraft.rect;
  els.regionHint.textContent = regionDraft.rect
    ? `${Math.round(regionDraft.rect.width)} × ${Math.round(regionDraft.rect.height)} px selected. Drag again to adjust.`
    : "That region is too small. Drag a larger area.";
  drawRegionDraft();
}

function handleRegionPointerCancel(event) {
  if (!regionDraft || regionDraft.pointerId !== event.pointerId) return;
  regionDraft.pointerId = null;
  regionDraft.start = null;
  regionDraft.end = null;
  regionDraft.rect = null;
  els.useRegionBtn.disabled = true;
  els.regionHint.textContent = "Selection cancelled. Click and drag to try again.";
  drawRegionDraft();
}

function regionPoint(event) {
  return imagePointFromClient(
    event.clientX,
    event.clientY,
    els.regionCanvas.getBoundingClientRect(),
    els.regionCanvas.width,
    els.regionCanvas.height,
  );
}

function drawRegionDraft() {
  if (!regionDraft) return;
  const canvas = els.regionCanvas;
  const context = canvas.getContext("2d");
  if (!context) return;
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.drawImage(regionDraft.image, 0, 0, canvas.width, canvas.height);

  const rect = regionDraft.rect;
  if (!rect) return;
  context.fillStyle = "rgba(4, 6, 10, 0.58)";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(
    regionDraft.image,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
  );
  context.strokeStyle = "#f06a3b";
  context.lineWidth = Math.max(2, Math.round(canvas.width / 700));
  context.strokeRect(rect.x, rect.y, rect.width, rect.height);
}

function useSelectedRegion() {
  if (!regionDraft?.rect) return;
  const draft = regionDraft;
  const rect = {
    x: Math.max(0, Math.floor(draft.rect.x)),
    y: Math.max(0, Math.floor(draft.rect.y)),
    width: Math.max(
      1,
      Math.min(els.regionCanvas.width - Math.floor(draft.rect.x), Math.ceil(draft.rect.width)),
    ),
    height: Math.max(
      1,
      Math.min(els.regionCanvas.height - Math.floor(draft.rect.y), Math.ceil(draft.rect.height)),
    ),
  };
  const output = fitCropSize(rect.width, rect.height);
  const canvas = document.createElement("canvas");
  canvas.width = output.width;
  canvas.height = output.height;
  const context = canvas.getContext("2d");
  if (!context) {
    showNotice("Could not prepare the selected region.", { kind: "error", ttl: 5000 });
    return;
  }
  context.drawImage(
    draft.image,
    rect.x,
    rect.y,
    rect.width,
    rect.height,
    0,
    0,
    output.width,
    output.height,
  );
  const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
  const label = `Region · ${compact(draft.title, 30)}`;
  manualAttachment = {
    dataUrl,
    label,
    source: draft.source,
    title: draft.title,
    kind: "region",
  };
  els.regionDialog.close("attach");
  setAttachmentPreview(dataUrl, label, `Selected region · ${output.width} × ${output.height} px`);
  showNotice("Region attached. Ask your question whenever you're ready.", {
    kind: "success",
    ttl: 3500,
  });
}

function cancelRegionCapture() {
  if (els.regionDialog.open) els.regionDialog.close("cancel");
}

function clearRegionDraft() {
  regionDraft = null;
  els.regionCanvas.width = 1;
  els.regionCanvas.height = 1;
  els.useRegionBtn.disabled = true;
}

function loadImage(dataUrl) {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("The captured frame could not be opened."));
    image.src = dataUrl;
  });
}

async function toggleWatch() {
  if (capture.active) {
    capture.stop();
    updateWatchUI(false);
    await refreshActiveTab();
    showNotice("Stopped watching the shared window.", { kind: "info", ttl: 2500 });
    return;
  }

  try {
    const info = await capture.start();
    updateWatchUI(true);
    const surface = info.surface === "monitor" ? "screen" : "window";
    updateContextChip(`Watching ${compact(info.label, 26)}`, info.label);
    showNotice(
      `Watching ${surface}: ${info.label}. Each question uses a fresh frame.`,
      { kind: "success", ttl: 4500 },
    );
  } catch (error) {
    capture.stop();
    updateWatchUI(false);
    showNotice(displayCaptureErrorMessage(error), { kind: "warn", ttl: 6000 });
  }
}

function handleWatchEnded() {
  updateWatchUI(false);
  void refreshActiveTab();
  showNotice("Window sharing ended. Turn on Watch window again to keep using it.", {
    kind: "info",
    ttl: 5000,
  });
}

/* ------------------------------------------------------------------ *
 * Microphone / speech input
 * ------------------------------------------------------------------ */

async function refreshMicPermissionState() {
  try {
    const permission = await navigator.permissions.query({ name: "microphone" });
    micReady = permission.state === "granted";
    permission.onchange = () => {
      micReady = permission.state === "granted";
    };
  } catch {
    micReady = false;
  }
}

async function ensureMic() {
  if (micReady) return true;
  if (!mic.supported) {
    showNotice(speechRecognitionErrorMessage("unsupported"), { kind: "error", sticky: true });
    els.textInput.focus();
    return false;
  }
  try {
    await ensureMicrophoneAccess();
    micReady = true;
    return true;
  } catch (error) {
    showNotice(microphoneErrorMessage(error), { kind: "error", sticky: true });
    return false;
  }
}

async function onMicClick() {
  if (appState === "listening" && mic.mode === "query") {
    finishQuery();
    return;
  }

  if (appState === "speaking" || appState === "thinking" || appState === "interrupted") {
    interruptTurn({ keepMic: false, quiet: true });
  }

  await startQueryListening();
}

async function startQueryListening() {
  if (!mic.supported) {
    showNotice(speechRecognitionErrorMessage("unsupported"), { kind: "error", sticky: true });
    els.textInput.focus();
    return false;
  }
  if (!(await ensureMic())) return false;

  clearTimeout(submitTimer);
  queryFinal = "";
  lastInterim = "";

  if (mic.active) {
    if (mic.mode === "barge") {
      mic.setMode("query");
      mic.resetTranscript();
    } else {
      mic.stop();
      mic.resetTranscript();
    }
  }

  if (!mic.active) {
    if (!(await ensureLocalSpeechModel())) return false;
    const started = mic.start({ mode: "query" });
    if (!started) return false;
  }

  setState("listening");
  showLive("Listening…");
  return true;
}

async function ensureLocalSpeechModel() {
  // Brave has no working cloud transcription, so a plain start() there only
  // produces a misleading "network" error. On Brave 1.100+ the on-device API
  // can prompt for the one-time model download from this user gesture.
  // Everywhere else this is a no-op and the browser default is used.
  const prep = await mic.prepareLocalRecognition();
  if (prep.status === "not-brave" || prep.status === "unsupported") return true;
  if (prep.ready) return true;

  if (prep.needsInstall) {
    showNotice(
      "Downloading Brave's on-device speech model (about 700 MB, one time). After this, speech is processed on this computer.",
      { kind: "info", sticky: true },
    );
    showLive("Downloading speech model…");
    const installed = await mic.installLocalRecognition();
    hideLive();
    if (installed.ready) {
      showNotice("Speech model ready. You can talk now.", { kind: "success", ttl: 4000 });
      return true;
    }
  }

  showNotice(speechRecognitionNetworkMessage(), { kind: "error", sticky: true });
  els.textInput.focus();
  return false;
}

function finishQuery() {
  if (appState !== "listening" || mic.mode !== "query") return;

  clearTimeout(submitTimer);
  const text = mergeTranscript(queryFinal, lastInterim).trim();

  mic.stop();
  queryFinal = "";
  lastInterim = "";
  hideLive();

  if (!text) {
    setState("idle");
    return;
  }

  setState("thinking");
  void ask(text, { source: "voice" });
}

function scheduleSilenceSubmit() {
  clearTimeout(submitTimer);
  submitTimer = setTimeout(() => {
    if (appState === "listening" && mic.mode === "query") finishQuery();
  }, SUBMIT_SILENCE_MS);
}

function handleMicInterim(interim, _finalText, mode) {
  if (!interim) return;

  if (mode === "barge") {
    maybeBargeIn(interim);
    return;
  }

  lastInterim = interim;
  showLive(mergeTranscript(queryFinal, interim));
  scheduleSilenceSubmit();
}

function handleMicFinal(delta, full, mode) {
  const text = String(delta || "").trim();
  if (!text && !full) return;

  if (mode === "barge") {
    maybeBargeIn(text || full);
    return;
  }

  queryFinal = mergeTranscript(queryFinal, text);
  lastInterim = "";
  showLive(queryFinal || full || "Listening…");
  scheduleSilenceSubmit();
}

function handleMicEnd(mode, finalText) {
  if (mode !== "query") return;
  if (appState !== "listening" || mic.mode !== "query") return;

  clearTimeout(submitTimer);
  const text = mergeTranscript(queryFinal, lastInterim) || finalText || "";
  queryFinal = "";
  lastInterim = "";
  hideLive();

  if (!text.trim()) {
    setState("idle");
    return;
  }

  setState("thinking");
  void ask(text.trim(), { source: "voice" });
}

function handleMicError(code, message) {
  if (code === "aborted" || code === "no-speech") return;

  if (code === "not-allowed" || code === "service-not-allowed" || code === "audio-capture") {
    micReady = false;
    if (appState === "listening") setState("idle");
    hideLive();
    showNotice(speechRecognitionErrorMessage(code), { kind: "error", sticky: true });
    return;
  }

  if (code === "network") {
    if (appState === "listening") setState("idle");
    hideLive();
    showNotice(speechRecognitionNetworkMessage(), { kind: "error", sticky: true });
    return;
  }

  if (appState === "listening") setState("idle");
  hideLive();
  showNotice(message || speechRecognitionErrorMessage(code), {
    kind: "error",
    sticky: true,
  });
}

function maybeBargeIn(text) {
  if (!settings.voiceBargeIn) return;
  if (appState !== "speaking" && appState !== "thinking") return;
  if (!currentTurn) return;

  const words = wordTokens(text);
  if (words.length === 0) return;
  if (looksLikeEcho(text, speaker.recentText)) return;
  if (!isInterruptOnly(text) && words.length < 2) return;

  triggerBargeIn(text);
}

function triggerBargeIn(text) {
  const onlyInterrupt = isInterruptOnly(text);
  const question = onlyInterrupt ? "" : stripInterruptPrefix(text);

  interruptTurn({ keepMic: true, quiet: true });

  mic.setMode("query");
  mic.resetTranscript();
  queryFinal = question;
  lastInterim = "";
  setState("listening");

  if (!question) {
    clearTimeout(submitTimer);
    showLive("Go ahead — I'm listening.");
  } else {
    showLive(question);
    scheduleSilenceSubmit();
  }
}

async function startBargeListening() {
  if (!settings.voiceBargeIn || !micReady || !mic.supported) return;
  if (!currentTurn || mic.active) return;

  // Never start a doomed cloud recognizer in Brave: if the on-device model
  // is not ready yet, voice barge-in waits until the user clicks the mic once
  // (which offers the model download). Stop/Esc still interrupt reliably.
  const prep = await mic.prepareLocalRecognition();
  if (prep.needsInstall || prep.status === "unavailable" || prep.status === "error") return;
  if (!currentTurn || mic.active) return;

  mic.resetTranscript();
  mic.start({ mode: "barge" });
}

function handleSpeechStart() {
  if (!currentTurn) return;
  setState("speaking");
  void startBargeListening();
}

function handleSentenceSpoken(sentence) {
  if (!currentTurn || currentTurn.aborted) return;
  currentTurn.spokenText = mergeTranscript(currentTurn.spokenText, sentence);
}

function handleSpeechEnd() {
  if (currentTurn) {
    currentTurn.audioDone = true;
    maybeFinalizeTurn(currentTurn);
    return;
  }

  if (appState === "speaking") setState("idle");
  stopBargeMic();
}

function stopBargeMic() {
  if (mic?.mode === "barge" && mic.active) mic.abort();
}

/* ------------------------------------------------------------------ *
 * Turns
 * ------------------------------------------------------------------ */

async function ask(rawText, { source = "typed" } = {}) {
  const utterance = String(rawText || "").trim().slice(0, LIMITS.maxUtteranceChars);
  if (!utterance) return;

  if (els.regionDialog.open) els.regionDialog.close("cancel");
  if (els.contextDialog.open) els.contextDialog.close("cancel");
  if (currentTurn) interruptTurn({ keepMic: false, quiet: true });
  clearTimeout(submitTimer);
  if (mic.active) mic.stop();
  queryFinal = "";
  lastInterim = "";
  hideLive();

  const history = store.recentTurns(LIMITS.maxRecentTurns, LIMITS.maxRecentChars);
  const userMessage = store.add("user", utterance);
  store.persist();
  appendMessage(userMessage);

  setState("thinking");

  const turn = {
    id: newId(),
    utterance,
    source,
    controller: new AbortController(),
    userMessage,
    assistantMessage: null,
    text: "",
    spokenText: "",
    done: false,
    finalized: false,
    aborted: false,
    audioDone: false,
    meta: null,
  };
  currentTurn = turn;

  let collected = {
    context: {
      source: "none",
      title: activeTab?.title || "",
      url: activeTab?.url || "",
      selection: "",
      selectionVerbatim: "",
      focusedText: "",
      focusedVerbatim: "",
      focusKind: "none",
      visibleText: "",
      pageText: "",
      docKind: guessDocKind(activeTab?.url || ""),
      headings: [],
    },
    image: manualAttachment?.dataUrl || null,
    imageLabel: manualAttachment?.label || "",
    imageKind: manualAttachment ? manualAttachment.kind || "manual" : null,
  };

  try {
    collected = await collectReadingContext();
  } catch (error) {
    console.warn("[Sensei] context collection failed", error);
  }

  if (turn.aborted || currentTurn !== turn) return;
  turn.collected = collected;

  if (!settings.contextDisclosureAccepted) {
    const review = await showContextReview(collected, { consent: true });
    if (turn.aborted || currentTurn !== turn) return;
    if (!review.approved) {
      cancelPreparedTurn(turn);
      return;
    }
    if (review.remember) {
      settings = { ...settings, contextDisclosureAccepted: true };
      try {
        settings = await saveSettings(settings);
      } catch {
        // Consent still applies for this panel session if storage is unavailable.
      }
    }
  }

  try {
    await ensureManagedBackendSession();
  } catch (error) {
    handleTurnError(turn, error);
    return;
  }

  // A manual snapshot is consumed by this turn; its preview stays visible
  // until the answer finishes so the user can see what Sensei looked at.
  manualAttachment = null;
  setContextChipFromCollection(collected);
  if (collected.image) {
    setAttachmentPreview(
      collected.image,
      collected.imageLabel,
      collected.imageKind === "window"
        ? "Frame from the shared window"
        : collected.imageKind === "tab"
          ? "Automatic page snapshot"
          : "Sent with this question",
    );
  }

  const assistantMessage = store.add("assistant", "", { streaming: true });
  turn.assistantMessage = assistantMessage;
  store.persist();
  appendMessage(assistantMessage);

  speaker.begin();
  speaker.setOptions({ rate: settings.rate, voiceURI: settings.voiceURI });

  const payload = {
    backendUrl: settings.backendUrl,
    sessionToken: settings.sessionToken,
    body: {
      sessionId: store.sessionId,
      turnId: turn.id,
      utterance,
      mode: "auto",
      context: collected.context,
      image: collected.image || null,
      imageMeta: collected.image
        ? { kind: collected.imageKind || "unknown", label: collected.imageLabel || "" }
        : null,
      recentTurns: history,
      client: {
        name: "sensei-extension",
        version: chrome.runtime.getManifest().version,
      },
    },
  };

  const streamHandlers = {
    signal: turn.controller.signal,
    onMeta: (meta) => {
      if (turn.aborted) return;
      turn.meta = meta;
      speaker.setResponseMode(meta?.responseMode);
      if (meta?.mock && !mockNoticeShown) {
        mockNoticeShown = true;
        showNotice(
          "Mock backend connected — replies are canned. Replace backend/ with your Go service for real answers.",
          { kind: "info", ttl: 9000 },
        );
      }
    },
    onDelta: (delta) => {
      if (turn.aborted || currentTurn !== turn) return;
      turn.text += delta;
      const message = store.update(assistantMessage.id, { content: turn.text });
      if (message) refreshMessageNode(message);
      if (appState !== "speaking") setState("speaking");
      speaker.enqueue(delta);
      scrollToLatest(false);
    },
    onDone: (meta) => {
      if (turn.aborted || currentTurn !== turn) return;
      turn.done = true;
      turn.usage = meta?.usage || null;
      speaker.flush();
      maybeFinalizeTurn(turn);
    },
  };

  try {
    try {
      await streamTurn(payload, streamHandlers);
    } catch (error) {
      const sessionRejected =
        error instanceof BackendError &&
        (error.status === 401 || error.status === 403) &&
        isManagedBackendUrl(settings.backendUrl) &&
        !turn.text;
      if (!sessionRejected) throw error;

      await ensureManagedBackendSession({ force: true });
      payload.sessionToken = settings.sessionToken;
      await streamTurn(payload, streamHandlers);
    }

    if (turn.aborted || currentTurn !== turn) return;
    turn.done = true;
    speaker.flush();
    maybeFinalizeTurn(turn);
  } catch (error) {
    if (turn.aborted || error?.name === "AbortError") return;
    handleTurnError(turn, error);
  }
}

function cancelPreparedTurn(turn) {
  if (!turn || currentTurn !== turn) return;
  turn.aborted = true;
  turn.finalized = true;
  currentTurn = null;
  store.remove(turn.userMessage.id);
  removeMessageNode(turn.userMessage.id);
  store.persist();
  if (!els.textInput.value.trim()) els.textInput.value = turn.utterance;
  setState("idle");
  els.textInput.focus();
}

function maybeFinalizeTurn(turn) {
  if (!turn || turn.finalized || !turn.done) return;
  if (speaker?.speaking) return;

  turn.finalized = true;
  if (currentTurn === turn) currentTurn = null;

  const text = turn.text.trim();
  if (!text) {
    if (turn.assistantMessage) {
      store.remove(turn.assistantMessage.id);
      removeMessageNode(turn.assistantMessage.id);
    }
    store.persist();
    stopBargeMic();
    setState("idle");
    showNotice(
      "Sensei returned an empty answer. Check the backend response format (SSE delta events), then try again.",
      { kind: "error", sticky: true },
    );
    return;
  }

  if (turn.assistantMessage) {
    const message = store.update(turn.assistantMessage.id, {
      content: text,
      streaming: false,
    });
    if (message) refreshMessageNode(message);
  }
  store.persist();
  clearTurnAttachment();
  stopBargeMic();
  if (appState === "speaking" || appState === "thinking") setState("idle");
  scrollToLatest(false);
}

function handleTurnError(turn, error) {
  if (!turn || turn.finalized) return;
  turn.finalized = true;
  turn.aborted = true;
  if (currentTurn === turn) currentTurn = null;

  speaker.cancel();
  stopBargeMic();
  setState("idle");

  const partial = turn.text.trim();
  const message = turn.assistantMessage;

  if (message) {
    if (partial) {
      const updated = store.update(message.id, {
        content: partial,
        interrupted: true,
        spokenContent: turn.spokenText,
        streaming: false,
      });
      if (updated) refreshMessageNode(updated);
    } else {
      store.remove(message.id);
      removeMessageNode(message.id);
    }
  }

  let restoredInput = false;
  if (!partial) {
    store.remove(turn.userMessage.id);
    removeMessageNode(turn.userMessage.id);
    if (!els.textInput.value.trim()) {
      els.textInput.value = turn.utterance;
      restoredInput = true;
    }
  }

  store.persist();
  clearTurnAttachment();

  const text = friendlyBackendError(error);
  showNotice(restoredInput ? `${text} Your question is back in the box.` : text, {
    kind: "error",
    sticky: true,
  });
  els.textInput.focus();
}

function friendlyBackendError(error) {
  if (error instanceof BackendError) {
    if (error.status === 401 || error.status === 403) {
      return isManagedBackendUrl(settings.backendUrl)
        ? "Sensei could not establish a secure session. Please try again."
        : `The backend rejected the session (HTTP ${error.status}). Check the session token in Advanced settings.`;
    }
    if (error.status === 429) {
      return "The backend's rate limit or budget cap was reached. Wait a moment, then try again.";
    }
    if (error.status === 404) {
      return `The backend endpoint was not found at ${settings.backendUrl}. Check the URL and that /v1/turn exists.`;
    }
    if (error.status >= 500) {
      return `Backend error ${error.status}: ${error.message}`;
    }
    return `Backend error${error.status ? ` ${error.status}` : ""}: ${error.message}`;
  }

  if (error instanceof TypeError) {
    return `Can't reach Sensei at ${settings.backendUrl}. Start your Go backend, check the URL in Settings, then try again.`;
  }

  return error instanceof Error ? error.message : String(error || "Something went wrong.");
}

function interruptTurn({ keepMic = false, quiet = false } = {}) {
  clearTimeout(submitTimer);
  clearTimeout(interruptTimer);

  const turn = currentTurn;
  if (turn) {
    turn.aborted = true;
    turn.finalized = true;
    try {
      turn.controller.abort();
    } catch {
      /* ignore */
    }

    const message = turn.assistantMessage;
    const content = String(turn.text || message?.content || "").trim();
    if (message) {
      if (content) {
        const updated = store.update(message.id, {
          content,
          interrupted: true,
          spokenContent: turn.spokenText,
          streaming: false,
        });
        if (updated) refreshMessageNode(updated);
      } else {
        store.remove(message.id);
        removeMessageNode(message.id);
      }
      store.persist();
    }

    currentTurn = null;
  }

  speaker?.cancel();
  // If the interrupted turn had a frame preview, it is stale now. Manual
  // snapshots are also consumed at ask() time, so clear that too.
  clearTurnAttachment();

  if (!keepMic) {
    if (mic?.active) mic.stop();
    hideLive();
  }

  setState("interrupted");
  if (!quiet) {
    /* The state pill is the feedback; no toast is needed. */
  }

  interruptTimer = setTimeout(() => {
    if (appState === "interrupted") setState("idle");
  }, INTERRUPT_STATE_MS);
}

/* ------------------------------------------------------------------ *
 * Stop / shortcuts / commands
 * ------------------------------------------------------------------ */

async function handleStop() {
  if (appState === "listening") {
    clearTimeout(submitTimer);
    if (mic.active) mic.abort();
    queryFinal = "";
    lastInterim = "";
    hideLive();
    setState("idle");
    return;
  }

  if (
    currentTurn ||
    appState === "speaking" ||
    appState === "thinking" ||
    appState === "interrupted"
  ) {
    interruptTurn({ keepMic: false, quiet: true });
    const listening = await startQueryListening();
    if (!listening) setState("idle");
    return;
  }

  els.textInput.focus();
}

function handleKeyDown(event) {
  if (event.key === "Escape") {
    if (els.regionDialog.open) {
      event.preventDefault();
      els.regionDialog.close("cancel");
      return;
    }
    if (els.contextDialog.open) {
      event.preventDefault();
      els.contextDialog.close("cancel");
      return;
    }
    if (els.settingsDialog.open) {
      els.settingsDialog.close();
      return;
    }
    if (appState !== "idle") {
      event.preventDefault();
      void handleStop();
    }
    return;
  }

  if (event.code !== "Space" || event.repeat || event.metaKey || event.ctrlKey || event.altKey) {
    return;
  }
  if (els.settingsDialog.open || els.contextDialog.open || els.regionDialog.open) return;
  if (isInteractiveTarget(event.target)) return;

  event.preventDefault();
  pttHeld = true;
  void beginPushToTalk();
}

function handleKeyUp(event) {
  if (event.code !== "Space" || !pttHeld) return;
  event.preventDefault();
  pttHeld = false;
  if (appState === "listening" && mic.mode === "query") finishQuery();
}

async function beginPushToTalk() {
  if (appState === "listening" && mic.mode === "query") return;

  if (appState === "speaking" || appState === "thinking" || appState === "interrupted") {
    if (mic.active && mic.mode === "barge") {
      interruptTurn({ keepMic: true, quiet: true });
      mic.setMode("query");
      mic.resetTranscript();
      queryFinal = "";
      lastInterim = "";
      setState("listening");
      showLive("Listening…");
      return;
    }
    interruptTurn({ keepMic: false, quiet: true });
  }

  await startQueryListening();

  // The key may have been released while the mic permission check was in
  // flight. In that case, finish immediately instead of leaving it open.
  if (!pttHeld && appState === "listening" && mic.mode === "query") finishQuery();
}

function isInteractiveTarget(target) {
  if (!(target instanceof Element)) return false;
  return Boolean(
    target.closest("input, textarea, select, button, a, [contenteditable='true'], dialog"),
  );
}

function onRuntimeMessage(message, _sender, sendResponse) {
  if (!message || typeof message.type !== "string") return;

  if (message.type === "SENSEI_COMMAND") {
    handleCommand(message.command);
    // A response tells the service worker the command was delivered, so it
    // does not replay it when the panel next boots.
    sendResponse?.({ ok: true });
    return;
  }

  if (message.type === "SENSEI_ACTIVE_TAB") {
    activeTab = message.tab || activeTab;
    if (!capture?.active && !currentTurn) {
      updateContextChip(
        compact(activeTab?.title || "Untitled page", 36),
        `${activeTab?.title || ""}\n${activeTab?.url || ""}`,
      );
    }
  }
}

function handleCommand(command) {
  if (command === "interrupt-sensei") {
    void handleStop();
    return;
  }

  if (command === "toggle-listening") {
    if (appState === "listening") {
      finishQuery();
      return;
    }
    if (appState === "speaking" || appState === "thinking" || appState === "interrupted") {
      interruptTurn({ keepMic: false, quiet: true });
    }
    void startQueryListening();
  }
}

/* ------------------------------------------------------------------ *
 * Sessions
 * ------------------------------------------------------------------ */

async function startNewSession({ confirmFirst = false, fromSettings = false } = {}) {
  if (
    confirmFirst &&
    store.messages.length > 0 &&
    !window.confirm("Start a new session? The transcript and short-term memory will be cleared.")
  ) {
    return;
  }

  if (fromSettings && els.settingsDialog.open) els.settingsDialog.close();
  if (els.regionDialog.open) els.regionDialog.close("cancel");

  interruptTurn({ keepMic: false, quiet: true });
  clearTimeout(interruptTimer);

  if (mic.active) mic.abort();
  speaker?.cancel();
  capture?.stop();
  updateWatchUI(false);

  manualAttachment = null;
  clearAttachmentPreview();
  hideLive();
  hideNotice();

  await store.reset();
  renderHistory();

  setState("idle");
  await refreshActiveTab();
  showNotice("New session started.", { kind: "success", ttl: 2500 });
  els.textInput.focus();
}

function mergeTranscript(base, addition) {
  const left = String(base || "").trim();
  let right = String(addition || "").trim();
  if (!left) return right;
  if (!right) return left;

  const cleanRight = stripInterruptPrefix(right) || right;
  const leftFlat = flatten(left);
  const rightFlat = flatten(cleanRight);

  if (leftFlat.endsWith(rightFlat)) return left;
  if (rightFlat.includes(leftFlat)) return cleanRight;
  if (leftFlat.includes(rightFlat)) return left;
  return `${left} ${cleanRight}`.trim();
}

function stripInterruptPrefix(text) {
  return String(text || "")
    .replace(/^(wait|stop|hold on|hang on|pause|not now|no)[,.!?\s]+/i, "")
    .trim();
}

function flatten(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f]+/gi, " ")
    .trim();
}

function compact(text, maxLength) {
  const value = String(text || "").replace(/\s+/g, " ").trim();
  if (value.length <= maxLength) return value;
  return `${value.slice(0, Math.max(0, maxLength - 1))}…`;
}
