import { readCache, writeCache } from './db.js';

const now = () => Math.floor(Date.now() / 1000);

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

export async function reset(env, key) {
  try {
    await writeCache(env, key, 0, 0);
  } catch {}
}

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
