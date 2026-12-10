import { newId } from "./config.js";

const STORAGE_KEY = "senseiSession";
const MAX_MESSAGES = 40;
const MAX_STORED_CHARS = 120_000;

/**
 * A small, bounded transcript + conversation store.
 *
 * Page text and images are deliberately never written here: only the dialogue
 * (and the session id) survive a side-panel reload for the current browser
 * session. Nothing is persisted across browser restarts.
 */
export class SessionStore {
  constructor() {
    this.sessionId = newId();
    this.messages = [];
  }

  async load() {
    try {
      const stored = await chrome.storage.session.get(STORAGE_KEY);
      const session = stored[STORAGE_KEY];
      if (!session || typeof session !== "object") return;
      if (typeof session.sessionId === "string" && session.sessionId) {
        this.sessionId = session.sessionId;
      }
      if (Array.isArray(session.messages)) {
        this.messages = session.messages
          .filter(
            (message) =>
              message &&
              typeof message.id === "string" &&
              (message.role === "user" || message.role === "assistant") &&
              typeof message.content === "string",
          )
          .slice(-MAX_MESSAGES)
          .map((message) => ({
            id: message.id,
            role: message.role,
            content: message.content,
            at: Number(message.at) || Date.now(),
            interrupted: Boolean(message.interrupted),
            ...(typeof message.spokenContent === "string"
              ? { spokenContent: message.spokenContent }
              : {}),
            error: Boolean(message.error),
          }));
      }
    } catch {
      /* storage.session may be unavailable; in-memory session still works */
    }
  }

  reset() {
    this.sessionId = newId();
    this.messages = [];
    return this.persist();
  }

  add(role, content = "", meta = {}) {
    const message = {
      id: newId(),
      role,
      content,
      at: Date.now(),
      ...meta,
    };
    this.messages.push(message);
    this.trim();
    return message;
  }

  update(id, patch) {
    const message = this.messages.find((item) => item.id === id);
    if (!message) return null;
    Object.assign(message, patch);
    return message;
  }

  remove(id) {
    const index = this.messages.findIndex((item) => item.id === id);
    if (index >= 0) this.messages.splice(index, 1);
  }

  recentTurns(maxTurns = 8, maxChars = 6200) {
    const usable = this.messages.filter(
      (message) =>
        (message.role === "user" || message.role === "assistant") &&
        !message.error &&
        typeof message.content === "string" &&
        message.content.trim().length > 0,
    );

    const turns = [];
    let totalChars = 0;

    for (let index = usable.length - 1; index >= 0 && turns.length < maxTurns; index -= 1) {
      const message = usable[index];
      let content =
        message.interrupted && typeof message.spokenContent === "string"
          ? message.spokenContent.trim()
          : message.content.trim();
      // Do not tell the model the user heard queued audio that never played.
      if (!content) continue;
      if (message.interrupted) content = `${content}\n[The user interrupted this answer.]`;
      if (content.length > 1400) content = `${content.slice(0, 1400)}…`;
      if (totalChars + content.length > maxChars) break;
      turns.unshift({ role: message.role, content });
      totalChars += content.length;
    }

    return turns;
  }

  async persist() {
    this.trim();
    try {
      await chrome.storage.session.set({
        [STORAGE_KEY]: {
          sessionId: this.sessionId,
          messages: this.messages.map(
            ({ id, role, content, at, interrupted, spokenContent, error }) => ({
              id,
              role,
              content,
              at,
              interrupted: Boolean(interrupted),
              ...(typeof spokenContent === "string" ? { spokenContent } : {}),
              error: Boolean(error),
            }),
          ),
        },
      });
    } catch {
      /* best effort */
    }
  }

  trim() {
    if (this.messages.length > MAX_MESSAGES) {
      this.messages = this.messages.slice(-MAX_MESSAGES);
    }
    let total = 0;
    for (let index = this.messages.length - 1; index >= 0; index -= 1) {
      total += this.messages[index].content.length;
      if (total > MAX_STORED_CHARS) {
        this.messages = this.messages.slice(index + 1);
        break;
      }
    }
  }
}
