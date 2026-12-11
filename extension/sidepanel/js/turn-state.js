export const TURN_STATES = Object.freeze([
  "idle",
  "listening",
  "thinking",
  "speaking",
  "interrupted",
]);

const ALLOWED = Object.freeze({
  idle: new Set(["idle", "listening", "thinking", "interrupted"]),
  listening: new Set(["listening", "idle", "thinking", "interrupted"]),
  thinking: new Set(["thinking", "speaking", "idle", "interrupted", "listening"]),
  speaking: new Set(["speaking", "idle", "interrupted", "listening"]),
  interrupted: new Set(["interrupted", "idle", "listening", "thinking"]),
});

export function transitionTurnState(current, next) {
  if (!TURN_STATES.includes(next)) return "idle";
  const from = TURN_STATES.includes(current) ? current : "idle";
  if (!ALLOWED[from].has(next)) {
    throw new Error(`Invalid Sensei state transition: ${from} → ${next}`);
  }
  return next;
}
