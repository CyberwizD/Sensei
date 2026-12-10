import test from "node:test";
import assert from "node:assert/strict";

import { SessionStore } from "../extension/sidepanel/js/store.js";

test("interrupted history includes only audio that actually completed", () => {
  const store = new SessionStore();
  store.add("user", "Explain this.");
  store.add("assistant", "One. Two. Three.", {
    interrupted: true,
    spokenContent: "One.",
  });

  assert.deepEqual(store.recentTurns(), [
    { role: "user", content: "Explain this." },
    {
      role: "assistant",
      content: "One.\n[The user interrupted this answer.]",
    },
  ]);
});

test("an interrupted answer with no completed audio is omitted from history", () => {
  const store = new SessionStore();
  store.add("user", "Explain this.");
  store.add("assistant", "Generated but never heard.", {
    interrupted: true,
    spokenContent: "",
  });

  assert.deepEqual(store.recentTurns(), [{ role: "user", content: "Explain this." }]);
});
