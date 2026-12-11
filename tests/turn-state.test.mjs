import test from "node:test";
import assert from "node:assert/strict";

import { transitionTurnState } from "../extension/sidepanel/js/turn-state.js";

test("typed and voice turn state sequences are valid", () => {
  let state = "idle";
  for (const next of ["thinking", "speaking", "idle", "listening", "thinking", "speaking", "idle"]) {
    state = transitionTurnState(state, next);
  }
  assert.equal(state, "idle");
});

test("interruption can move into listening or a replacement turn", () => {
  assert.equal(transitionTurnState("speaking", "interrupted"), "interrupted");
  assert.equal(transitionTurnState("interrupted", "listening"), "listening");
  assert.equal(transitionTurnState("interrupted", "thinking"), "thinking");
});

test("illegal lifecycle jumps are rejected", () => {
  assert.throws(() => transitionTurnState("speaking", "thinking"), /Invalid Sensei state/);
  assert.throws(() => transitionTurnState("listening", "speaking"), /Invalid Sensei state/);
});
