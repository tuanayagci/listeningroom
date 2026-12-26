export const MAX_DRIFT = 1; // seconds

// Where the song should be right now, in seconds.
export function targetPosition(state, localNow, offset) {
  if (!state.playing) return state.position;
  return state.position + Math.max(0, localNow + offset - state.updatedAt) / 1000;
}

export const needsSeek = (actual, target) => Math.abs(actual - target) > MAX_DRIFT;

// Milliseconds to add to the local clock to get the server's. The quickest reply is the most accurate.
export function bestOffset(samples) {
  if (!samples.length) return 0;
  const s = samples.reduce((a, b) => (b.received - b.sent < a.received - a.sent ? b : a));
  return s.server - (s.sent + s.received) / 2;
}
