// A drag-the-piece gate, shown before the site.
//
// The artwork is generated per challenge from a random seed, so every popup is a
// different picture with the notch in a different place - there is nothing to
// memorise and nothing to replay.
//
// The notch position is visible in the image by necessity (that is how a person
// aims at it), so the secret is not the position: it is that solving requires a
// plausible pointer path, one use per challenge, and a short expiry. A script
// that simply posts a coordinate is rejected by the behavioural checks.

import { readCache, writeCache } from './db.js';

export const W = 320;
export const H = 180;
export const PIECE = 56;
const TOLERANCE = 7;      // px either side of the notch
const TTL = 180;          // seconds a challenge stays valid
const MIN_MOVES = 6;      // fewer than this is not a drag
const MIN_MS = 250;

const now = () => Math.floor(Date.now() / 1000);

// Small deterministic PRNG so the same seed renders the same art twice (once
// full-size, once for the piece) without shipping the shapes to the client.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function art(r) {
  const out = [];

  // Soft light pools. The range has to be wide: if the art stays near-black the
  // notch and the piece look identical and there is nothing to aim at.
  const n = 6 + Math.floor(r() * 4);
  for (let i = 0; i < n; i++) {
    const cx = (r() * W).toFixed(1);
    const cy = (r() * H).toFixed(1);
    const rad = (24 + r() * 86).toFixed(1);
    const l = 34 + Math.floor(r() * 148);
    const o = (0.45 + r() * 0.45).toFixed(2);
    out.push(`<circle cx="${cx}" cy="${cy}" r="${rad}" fill="rgb(${l},${l},${l})" opacity="${o}"/>`);
  }

  // Hard edges, so the notch has something to sit against.
  for (let i = 0; i < 4; i++) {
    const x = (r() * W).toFixed(1);
    const y = (r() * H).toFixed(1);
    const w = (18 + r() * 130).toFixed(1);
    const h = (5 + r() * 24).toFixed(1);
    const l = 150 + Math.floor(r() * 105);
    out.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="rgb(${l},${l},${l})" opacity="0.2"/>`);
  }

  return out.join('');
}

const encode = (svg) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

function backgroundSvg(shapes, x, y) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs><filter id="b" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="7"/></filter></defs>
<rect width="${W}" height="${H}" fill="#161616"/>
<g filter="url(#b)">${shapes}</g>
<rect x="${x}" y="${y}" width="${PIECE}" height="${PIECE}" rx="9" fill="#050505" stroke="rgba(255,255,255,0.5)" stroke-width="1.5"/>
</svg>`;
}

// The piece is the same art, translated so the notch region fills the tile.
function pieceSvg(shapes, x, y) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${PIECE}" height="${PIECE}" viewBox="0 0 ${PIECE} ${PIECE}">
<defs>
<filter id="b" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="7"/></filter>
<clipPath id="c"><rect width="${PIECE}" height="${PIECE}" rx="9"/></clipPath>
</defs>
<g clip-path="url(#c)">
<rect width="${PIECE}" height="${PIECE}" fill="#161616"/>
<g transform="translate(${-x} ${-y})"><g filter="url(#b)">${shapes}</g></g>
</g>
<rect x="0.75" y="0.75" width="${PIECE - 1.5}" height="${PIECE - 1.5}" rx="8.5" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="1.5"/>
</svg>`;
}

export async function newChallenge(env, ip) {
  const seed = crypto.getRandomValues(new Uint32Array(1))[0];
  const r = rng(seed);

  const x = 48 + Math.floor(r() * (W - PIECE - 66));
  const y = 16 + Math.floor(r() * (H - PIECE - 30));
  const shapes = art(r);

  const id = crypto.randomUUID();
  await writeCache(env, `captcha:${id}`, { x, y, ip }, now() + TTL);

  return {
    id,
    bg: encode(backgroundSvg(shapes, x, y)),
    piece: encode(pieceSvg(shapes, x, y)),
    y,
    w: PIECE,
    h: PIECE,
    fullW: W,
    fullH: H,
    tolerance: TOLERANCE,
  };
}

// Returns { ok, reason }. The challenge is burned on every attempt, right or
// wrong, so a wrong answer costs a fresh image rather than a retry loop.
export async function verifyChallenge(env, id, x, moves, ms, ip) {
  if (!id) return { ok: false, reason: 'missing' };

  const row = await readCache(env, `captcha:${id}`);
  if (!row || row.expiresAt <= now()) return { ok: false, reason: 'expired' };

  await writeCache(env, `captcha:${id}`, { used: true }, 0); // single use

  const c = row.value || {};
  if (c.ip !== ip) return { ok: false, reason: 'ip' };
  if (!Number.isFinite(x) || !Number.isFinite(moves) || !Number.isFinite(ms)) return { ok: false, reason: 'bad' };
  if (moves < MIN_MOVES || ms < MIN_MS) return { ok: false, reason: 'human' };
  if (Math.abs(x - c.x) > TOLERANCE) return { ok: false, reason: 'position' };

  return { ok: true };
}
