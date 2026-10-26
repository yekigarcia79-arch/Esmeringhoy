// Fixed-window counters, in D1.
//
// The window is opened by the first request and is NEVER extended by later
// ones. That detail is the whole point of this file: the previous
// implementations in keys.js and otp.js refreshed the expiry on every hit,
// which turns "N per window" into "N per lifetime under steady traffic". The
// row only expires after a full window of complete silence, so a client polling
// every ten seconds climbs to the limit once and is then refused forever —
// each retry re-arming the window that was supposed to release it.
//
// D1 rather than memory: Workers isolates are not shared, so a Map would only
// throttle whichever instance happened to serve the request.

import { readCache, writeCache } from './db.js';

const now = () => Math.floor(Date.now() / 1000);

// Returns { count, over }. A counter that cannot be read or written fails OPEN:
// a broken cache must not lock a working client out of its own account.
export async function hit(env, key, limit, windowSec) {
  const t = now();

  let row = null;
  try {
    row = await readCache(env, key);
  } catch {
    return { count: 0, over: false };
  }

  const live = Boolean(row) && Number(row.expiresAt) > t;
  const count = (live ? Number(row.value) || 0 : 0) + 1;
  const expiresAt = live ? Number(row.expiresAt) : t + windowSec;

  try {
    await writeCache(env, key, count, expiresAt);
  } catch {
    return { count, over: false };
  }

  return { count, over: count > limit };
}

// Drop a counter outright — used when a success should forgive earlier misses.
export async function reset(env, key) {
  try {
    await writeCache(env, key, 0, 0);
  } catch {}
}

// ---- budgets: two limits over one window ------------------------------------
//
// A plain counter can only answer "how many". The audio path needs "how many
// AND how much", because one request can carry a whole track — counting
// requests alone let a script take 740 tracks before anything noticed.
//
// Both numbers live in one row with one window, so the stream path still costs
// a single read and a single write, exactly as it did when only requests were
// counted. The byte total is only known after the response headers arrive, so
// this is deliberately two steps: peek, then commit.

export async function peek(env, key) {
  const t = now();

  let row = null;
  try {
    row = await readCache(env, key);
  } catch {
    return { count: 0, bytes: 0, expiresAt: 0, live: false, failed: true };
  }

  const live = Boolean(row) && Number(row.expiresAt) > t;
  const v = live && row.value && typeof row.value === 'object' ? row.value : {};

  return {
    count: Number(v.n) || 0,
    bytes: Number(v.b) || 0,
    expiresAt: live ? Number(row.expiresAt) : 0,
    live,
    failed: false,
  };
}

// Writes back what was read plus this request. The window carried over from
// peek is kept as-is: extending it here is the bug that made the old limiter
// a lifetime ban, and it would be worse here — a 24-hour window that slid
// forward on every track would never end.
export async function commit(env, key, state, { requests = 1, bytes = 0 } = {}, windowSec) {
  const t = now();
  const expiresAt = state && state.live && state.expiresAt > t ? state.expiresAt : t + windowSec;
  const next = {
    n: (Number(state?.count) || 0) + requests,
    b: (Number(state?.bytes) || 0) + bytes,
  };

  try {
    await writeCache(env, key, next, expiresAt);
  } catch {
    return { ...next, failed: true };
  }
  return { ...next, failed: false };
}
