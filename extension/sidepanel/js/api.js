const CLIENT_NAME = "sensei-extension";

export class BackendError extends Error {
  constructor(message, { status = 0, code = "" } = {}) {
    super(message);
    this.name = "BackendError";
    this.status = status;
    this.code = code;
  }
}

export class SSEParser {
  constructor() {
    this.buffer = "";
  }

  push(chunk) {
    this.buffer += chunk;
    const blocks = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = blocks.pop() ?? "";
    return blocks.map(parseSSEBlock).filter(Boolean);
  }

  flush() {
    const remainder = this.buffer.trim();
    this.buffer = "";
    if (!remainder) return [];
    const event = parseSSEBlock(remainder);
    return event ? [event] : [];
  }
}

export function parseSSEBlock(raw) {
  let eventName = "message";
  const dataLines = [];

  for (const line of String(raw).split(/\r?\n/)) {
    if (!line || line.startsWith(":")) continue;
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    let value = separator === -1 ? "" : line.slice(separator + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") eventName = value || "message";
    else if (field === "data") dataLines.push(value);
  }

  const payload = dataLines.join("\n");
  if (!payload) return null;
  if (payload === "[DONE]") return { event: "done", data: {} };

  let data = payload;
  try {
    data = JSON.parse(payload);
  } catch {
    /* keep raw text */
  }

  return { event: eventName, data };
}

export async function streamTurn(payload, { signal, onMeta, onDelta, onDone } = {}) {
  const response = await fetch(turnUrl(payload.backendUrl), {
    method: "POST",
    headers: requestHeaders(payload.sessionToken),
    body: JSON.stringify(payload.body),
    signal,
    cache: "no-store",
  });

  if (!response.ok) {
    throw await toBackendError(response);
  }

  const contentType = (response.headers.get("content-type") || "").toLowerCase();

  // A non-streaming JSON/text reply is still useful while someone is bringing
  // up their backend. The extension speaks it in one piece.
  if (!contentType.includes("text/event-stream") && !contentType.includes("ndjson")) {
    const text = await response.text();
    const parsed = parseJson(text);
    const reply =
      (parsed && typeof parsed === "object" && (parsed.text || parsed.reply || parsed.output)) ||
      (typeof parsed === "string" ? parsed : text);

    const value = String(reply || "").trim();
    if (!value) throw new BackendError("The backend returned an empty response.");
    onDelta?.(value);
    onDone?.(parsed && typeof parsed === "object" ? parsed : {});
    return;
  }

  if (!response.body) {
    throw new BackendError("The backend response had no readable body.");
  }

  if (contentType.includes("ndjson")) {
    await readNDJSON(response.body, { signal, onMeta, onDelta, onDone });
    return;
  }

  await readSSE(response.body, { signal, onMeta, onDelta, onDone });
}

async function readSSE(body, { signal, onMeta, onDelta, onDone }) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const parser = new SSEParser();
  let doneCalled = false;
  let receivedText = false;

  const finish = (value) => {
    if (doneCalled) return;
    doneCalled = true;
    onDone?.(value || {});
  };

  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const { value, done } = await reader.read();
      if (done) break;
      const events = parser.push(decoder.decode(value, { stream: true }));
      for (const event of events) {
        handleEvent(event);
        if (doneCalled) {
          await reader.cancel().catch(() => {});
          return;
        }
      }
    }

    for (const event of parser.flush()) {
      handleEvent(event);
      if (doneCalled) return;
    }

    if (!receivedText) {
      throw new BackendError("The backend returned an empty response.", { code: "empty_response" });
    }
    finish({});
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }

  function handleEvent(event) {
    const { event: name, data } = event;

    if (name === "meta") {
      onMeta?.(data);
      return;
    }

    if (name === "delta" || name === "message") {
      if (data && typeof data === "object") {
        if (data.error) throw backendEventError(data);
        if (data.done === true) {
          finish(data);
          return;
        }
      }
      const text = extractDelta(data);
      if (text) {
        receivedText = true;
        onDelta?.(text);
      }
      return;
    }

    if (name === "done") {
      finish(data);
      return;
    }

    if (name === "error") {
      throw backendEventError(data);
    }

    // Unknown event names are ignored rather than breaking playback.
  }
}

async function readNDJSON(body, { signal, onMeta, onDelta, onDone }) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let receivedText = false;

  const consume = (line) => {
    const trimmed = line.trim();
    if (!trimmed) return false;
    const data = parseJson(trimmed);
    if (data && typeof data === "object") {
      if (data.event === "meta") {
        onMeta?.(data.data ?? data);
        return false;
      }
      if (data.event === "error" || data.error) throw backendEventError(data.data ?? data);
      if (data.event === "done" || data.done === true) {
        onDone?.(data.data ?? data);
        return true;
      }
      if (data.event === "meta") return false;
    }
    const text = extractDelta(data);
    if (text) {
      receivedText = true;
      onDelta?.(text);
    }
    return false;
  };

  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (consume(line)) return;
      }
    }
    if (buffer.trim() && consume(buffer)) return;
    if (!receivedText) {
      throw new BackendError("The backend returned an empty response.", { code: "empty_response" });
    }
    onDone?.({});
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

export async function checkHealth(settings, timeoutMs = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl(settings.backendUrl)}/health`, {
      method: "GET",
      headers: requestHeaders(settings.sessionToken, false),
      signal: controller.signal,
      cache: "no-store",
    });
    const text = await response.text();
    const body = parseJson(text);
    return {
      ok: response.ok,
      status: response.status,
      body: body ?? text.slice(0, 300),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function provisionSession(settings, timeoutMs = 75000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl(settings.backendUrl)}/v1/session`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Sensei-Client": `${CLIENT_NAME}/${clientVersion()}`,
      },
      body: JSON.stringify({ installationId: settings.installationId || "" }),
      signal: controller.signal,
      cache: "no-store",
    });
    if (!response.ok) throw await toBackendError(response);
    const body = parseJson(await response.text());
    if (!body || typeof body.token !== "string" || !body.token) {
      throw new BackendError("Sensei could not establish a secure device session.", {
        code: "bad_session_response",
      });
    }
    return {
      token: body.token,
      installationId: String(body.installationId || settings.installationId || ""),
      expiresAt: String(body.expiresAt || ""),
    };
  } finally {
    clearTimeout(timer);
  }
}

function turnUrl(rawBase) {
  return `${baseUrl(rawBase)}/v1/turn`;
}

function baseUrl(rawBase) {
  const value = String(rawBase || "").trim().replace(/\/+$/, "");
  if (!value) throw new BackendError("Set your backend URL in Settings.");
  return value;
}

function requestHeaders(token, json = true) {
  const headers = {
    Accept: json ? "text/event-stream, application/json, text/plain" : "application/json",
    "X-Sensei-Client": `${CLIENT_NAME}/${clientVersion()}`,
  };
  if (json) headers["Content-Type"] = "application/json";
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

function clientVersion() {
  try {
    if (typeof chrome !== "undefined" && chrome.runtime?.getManifest) {
      return chrome.runtime.getManifest().version;
    }
  } catch {
    /* fall through */
  }
  return "0.1.0";
}

function extractDelta(data) {
  if (typeof data === "string") return data;
  if (!data || typeof data !== "object") return "";
  const value = data.text ?? data.delta ?? data.content ?? data.token ?? "";
  return typeof value === "string" ? value : "";
}

function backendEventError(data) {
  if (typeof data === "string") return new BackendError(data, { code: "backend_error" });
  const message =
    data?.message ||
    data?.error?.message ||
    (typeof data?.error === "string" ? data.error : "") ||
    "The backend reported an error.";
  return new BackendError(message, {
    status: Number(data?.status) || 0,
    code: data?.code || data?.error?.code || "backend_error",
  });
}

async function toBackendError(response) {
  let text = "";
  try {
    text = await response.text();
  } catch {
    /* ignore */
  }
  const body = parseJson(text);
  const message =
    body?.error?.message ||
    body?.message ||
    (typeof body?.error === "string" ? body.error : "") ||
    text.slice(0, 280) ||
    response.statusText ||
    "Backend request failed.";
  return new BackendError(String(message), {
    status: response.status,
    code: body?.code || body?.error?.code || "",
  });
}

function parseJson(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}
