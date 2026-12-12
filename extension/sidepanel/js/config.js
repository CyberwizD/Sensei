export const MANAGED_BACKEND_URL = "https://sensei-i7l0.onrender.com";

export const DEFAULT_SETTINGS = Object.freeze({
  backendUrl: MANAGED_BACKEND_URL,
  sessionToken: "",
  sessionExpiresAt: "",
  installationId: "",
  lang: "en-US",
  voiceURI: "",
  rate: 1.05,
  voiceBargeIn: true,
  autoContext: true,
  autoFrame: true,
  contextDisclosureAccepted: false,
});

const SETTINGS_KEY = "senseiSettings";

export async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get(SETTINGS_KEY);
    const saved = stored[SETTINGS_KEY] || {};
    const merged = { ...DEFAULT_SETTINGS, ...saved };
    const savedBackend = String(saved.backendUrl || "").trim();
    const backendUrl = !savedBackend || isLegacyLocalBackend(savedBackend)
      ? MANAGED_BACKEND_URL
      : savedBackend;
    return {
      backendUrl,
      sessionToken: String(merged.sessionToken || ""),
      sessionExpiresAt: String(merged.sessionExpiresAt || ""),
      installationId: validInstallationId(merged.installationId)
        ? String(merged.installationId)
        : newId(),
      lang: String(merged.lang || DEFAULT_SETTINGS.lang),
      voiceURI: String(merged.voiceURI || ""),
      rate: clampRate(merged.rate),
      voiceBargeIn: Boolean(merged.voiceBargeIn),
      autoContext: Boolean(merged.autoContext),
      autoFrame: Boolean(merged.autoFrame),
      contextDisclosureAccepted: Boolean(merged.contextDisclosureAccepted),
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(settings) {
  const payload = {
    backendUrl: normalizeBackendUrl(settings.backendUrl),
    sessionToken: String(settings.sessionToken || ""),
    sessionExpiresAt: String(settings.sessionExpiresAt || ""),
    installationId: validInstallationId(settings.installationId)
      ? String(settings.installationId)
      : newId(),
    lang: String(settings.lang || DEFAULT_SETTINGS.lang),
    voiceURI: String(settings.voiceURI || ""),
    rate: clampRate(settings.rate),
    voiceBargeIn: Boolean(settings.voiceBargeIn),
    autoContext: Boolean(settings.autoContext),
    autoFrame: Boolean(settings.autoFrame),
    contextDisclosureAccepted: Boolean(settings.contextDisclosureAccepted),
  };
  await chrome.storage.local.set({ [SETTINGS_KEY]: payload });
  return payload;
}

export function isManagedBackendUrl(value) {
  try {
    return normalizeBackendUrl(value) === MANAGED_BACKEND_URL;
  } catch {
    return false;
  }
}

function isLegacyLocalBackend(value) {
  try {
    return normalizeBackendUrl(value) === "http://127.0.0.1:8787";
  } catch {
    return false;
  }
}

function validInstallationId(value) {
  return /^[A-Za-z0-9_-]{8,128}$/.test(String(value || ""));
}

export function normalizeBackendUrl(raw) {
  let value = String(raw || "").trim();
  if (!value) throw new Error("Backend URL is empty.");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `http://${value}`;
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Backend URL is not a valid URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Backend URL must use http:// or https://.");
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${pathname}`;
}

export function clampRate(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_SETTINGS.rate;
  return Math.min(1.6, Math.max(0.7, Math.round(number * 100) / 100));
}

export function newId() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    /* fall through */
  }
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export const LIMITS = Object.freeze({
  maxPageText: 10000,
  maxVisibleText: 4500,
  maxSelection: 4000,
  maxFocusedText: 3000,
  maxRecentTurns: 8,
  maxRecentChars: 6200,
  maxUtteranceChars: 2000,
});
