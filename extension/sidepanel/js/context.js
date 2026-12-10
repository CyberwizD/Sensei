import { LIMITS } from "./config.js";

const SCRIPTABLE_PROTOCOLS = new Set(["http:", "https:", "file:"]);

export function isScriptableUrl(url) {
  try {
    return SCRIPTABLE_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

export async function getActiveTab() {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs[0] || null;
  } catch {
    return null;
  }
}

export async function readActiveTabContext(existingTab = null) {
  const tab = existingTab || (await getActiveTab());
  if (!tab || tab.id == null) {
    return { ok: false, error: "No active tab.", restricted: false, isPdf: false };
  }

  const url = tab.url || "";
  const base = {
    title: tab.title || "",
    url,
    docKind: guessDocKind(url),
    isPdf: guessDocKind(url) === "pdf",
  };

  if (!isScriptableUrl(url)) {
    return {
      ...base,
      ok: false,
      restricted: true,
      error: "This page is not available to extensions.",
    };
  }

  try {
    let response;
    try {
      response = await sendToTab(tab.id, { type: "SENSEI_READ_CONTEXT" });
    } catch {
      // No content script yet (tab was open before the extension loaded, or
      // the script was just reloaded). Inject once and retry.
      response = null;
    }
    if (!response) {
      await injectReader(tab.id);
      response = await sendToTab(tab.id, { type: "SENSEI_READ_CONTEXT" });
    }
    if (!response?.ok) {
      return {
        ...base,
        ok: false,
        error: response?.error || "The page did not return any readable text.",
      };
    }

    return {
      ...base,
      ok: true,
      title: response.title || base.title,
      url: response.url || base.url,
      selection: String(response.selection || "").slice(0, LIMITS.maxSelection),
      selectionVerbatim: String(response.selectionVerbatim || "").slice(
        0,
        LIMITS.maxSelection,
      ),
      focusedText: String(response.focusedText || "").slice(0, LIMITS.maxFocusedText),
      focusedVerbatim: String(response.focusedVerbatim || "").slice(
        0,
        LIMITS.maxFocusedText,
      ),
      focusKind: String(response.focusKind || "none"),
      visibleText: String(response.visibleText || "").slice(0, LIMITS.maxVisibleText),
      pageText: String(response.pageText || "").slice(0, LIMITS.maxPageText),
      docKind: response.docKind || base.docKind,
      headings: Array.isArray(response.headings) ? response.headings.slice(0, 12) : [],
      wordCount: Number(response.wordCount) || 0,
      language: response.language || "",
    };
  } catch (error) {
    return {
      ...base,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      restricted: /cannot be scripted|chrome:\/\/|extension:\/\//i.test(String(error)),
    };
  }
}

async function sendToTab(tabId, message, timeoutMs = 1800) {
  return withTimeout(chrome.tabs.sendMessage(tabId, message), timeoutMs, "Page did not respond.");
}

async function injectReader(tabId) {
  try {
    await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        files: ["content/reader-context.js"],
      }),
      2500,
      "Could not inject the reader.",
    );
  } catch (error) {
    throw new Error(
      `Could not read this page (${error instanceof Error ? error.message : String(error)}). Try Snapshot instead.`,
    );
  }
}

export async function captureVisibleTab(windowId = null, timeoutMs = 8000) {
  const response = await withTimeout(
    chrome.runtime.sendMessage({
      type: "SENSEI_CAPTURE_VISIBLE_TAB",
      windowId,
    }),
    timeoutMs,
    "The snapshot timed out.",
  );

  if (!response?.ok || !response.dataUrl) {
    throw new Error(response?.error || "Could not capture the visible tab.");
  }
  if (!String(response.dataUrl).startsWith("data:image/")) {
    throw new Error("The snapshot came back in an unexpected format.");
  }
  return response.dataUrl;
}

export function guessDocKind(url) {
  const value = String(url || "").toLowerCase();
  if (value.endsWith(".pdf") || value.includes(".pdf?") || value.includes(".pdf#")) return "pdf";
  if (value.includes("docs.google.com/document/")) return "gdoc";
  if (value.includes("docs.google.com/presentation/")) return "slides";
  if (value.includes("docs.google.com/spreadsheets/")) return "sheet";
  if (/\.(pptx?|key)(\?|#|$)/.test(value)) return "slides";
  if (/\.(docx?|rtf|odt)(\?|#|$)/.test(value)) return "document";
  return "web";
}

export function withTimeout(promise, timeoutMs, message) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), timeoutMs);
    }),
  ]);
}
