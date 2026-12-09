/**
 * Sensei — MV3 service worker.
 *
 * Keeps only coordination state here. Audio, speech recognition, display
 * capture, and conversation state live in the side panel document, because
 * MV3 service workers are ephemeral.
 */

const PANEL_COMMAND_TTL_MS = 30_000;

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel
    .setPanelBehavior({ openPanelOnActionClick: true })
    .catch((error) => console.warn("[Sensei] setPanelBehavior failed", error));
});

chrome.sidePanel
  .setPanelBehavior({ openPanelOnActionClick: true })
  .catch(() => {
    /* Chrome < 116; toolbar click will simply not open the panel */
  });

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-listening" && command !== "interrupt-sensei") return;

  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab && tab.windowId != null) {
    try {
      await chrome.sidePanel.open({ windowId: tab.windowId });
    } catch (error) {
      console.warn("[Sensei] Could not open side panel from shortcut", error);
    }
  }

  // The panel may have just been created by sidePanel.open(). Try once the
  // document has had a moment to boot, then leave a note for it to pick up.
  setTimeout(async () => {
    const delivered = await sendToPanel({ type: "SENSEI_COMMAND", command });
    if (!delivered) {
      try {
        await chrome.storage.session.set({
          senseiPendingCommand: command,
          senseiPendingAt: Date.now(),
        });
      } catch {
        /* session storage can be unavailable in rare cases */
      }
    }
  }, 350);
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return;

  if (message.type === "SENSEI_PANEL_READY") {
    handlePanelReady(sendResponse);
    return true;
  }

  if (message.type === "SENSEI_CAPTURE_VISIBLE_TAB") {
    captureVisibleTab(message.windowId ?? sender.tab?.windowId)
      .then((dataUrl) => sendResponse({ ok: true, dataUrl }))
      .catch((error) =>
        sendResponse({ ok: false, error: error instanceof Error ? error.message : String(error) }),
      );
    return true;
  }

  if (message.type === "SENSEI_GET_ACTIVE_TAB") {
    chrome.tabs
      .query({ active: true, lastFocusedWindow: true })
      .then(([tab]) => sendResponse({ ok: true, tab: tab ? publicTab(tab) : null }))
      .catch((error) => sendResponse({ ok: false, error: String(error) }));
    return true;
  }

  if (message.type === "SENSEI_PING") {
    sendResponse({ ok: true, version: chrome.runtime.getManifest().version });
    return;
  }
});

async function handlePanelReady(sendResponse) {
  let command = null;
  try {
    const stored = await chrome.storage.session.get(["senseiPendingCommand", "senseiPendingAt"]);
    if (
      stored.senseiPendingCommand &&
      typeof stored.senseiPendingAt === "number" &&
      Date.now() - stored.senseiPendingAt < PANEL_COMMAND_TTL_MS
    ) {
      command = stored.senseiPendingCommand;
      await chrome.storage.session.remove(["senseiPendingCommand", "senseiPendingAt"]);
    }
  } catch {
    /* ignore */
  }
  sendResponse({ ok: true, command });
}

async function captureVisibleTab(windowId) {
  let targetWindowId = windowId;
  if (targetWindowId == null) {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    targetWindowId = tab?.windowId;
  }
  if (targetWindowId == null) throw new Error("No active browser window.");

  return new Promise((resolve, reject) => {
    chrome.tabs.captureVisibleTab(
      targetWindowId,
      { format: "jpeg", quality: 62 },
      (dataUrl) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message || "Could not capture the visible tab."));
          return;
        }
        if (!dataUrl) {
          reject(new Error("The tab returned an empty snapshot."));
          return;
        }
        resolve(dataUrl);
      },
    );
  });
}

function sendToPanel(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      // Reading lastError prevents "Unchecked runtime.lastError" noise when
      // the side panel is closed.
      const failed = Boolean(chrome.runtime.lastError);
      resolve(!failed && response != null);
    });
  });
}

function publicTab(tab) {
  return {
    id: tab.id,
    windowId: tab.windowId,
    active: tab.active,
    title: tab.title || "",
    url: tab.url || "",
    status: tab.status || "",
  };
}

function notifyActiveTab(tab) {
  if (!tab || !tab.active) return;
  chrome.runtime.sendMessage({ type: "SENSEI_ACTIVE_TAB", tab: publicTab(tab) }, () => {
    void chrome.runtime.lastError;
  });
}

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    notifyActiveTab(await chrome.tabs.get(tabId));
  } catch {
    /* tab may have closed */
  }
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (!tab.active) return;
  if (changeInfo.status === "complete" || changeInfo.title || changeInfo.url) {
    notifyActiveTab(tab);
  }
});
