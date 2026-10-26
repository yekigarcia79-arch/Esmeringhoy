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
