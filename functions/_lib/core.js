// Pure helpers ported from bouth/src/core/music_core.h.
//
// Nothing here touches the network or the state object: these are the same
// text/algorithm primitives the C++ player uses, kept dependency-free so the
// mechanics stay recognisably the same.

// "Artist • Album • 3:46" -> ["Artist", "Album", "3:46"]
export function splitBullets(s) {
  return String(s || '')
    .split(' \u2022 ')
    .map((p) => p.trim())
    .filter((p, i, arr) => p.length > 0 || i === arr.length - 1);
}

// "3:46" / "1:02:03" -> seconds. 0 when it does not look like a time, which is
// how a caller tells a duration apart from an album name.
export function parseDuration(s) {
  const m3 = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(String(s || '').trim());
  if (m3) return +m3[1] * 3600 + +m3[2] * 60 + +m3[3];
  const m2 = /^(\d+):(\d{1,2})$/.exec(String(s || '').trim());
  if (m2) return +m2[1] * 60 + +m2[2];
  return 0;
}

export function formatDuration(sec) {
  if (!sec || sec <= 0) return '--:--';
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

// Lowercase + collapse whitespace. Used by the song-identity key.
export function normWord(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\u00a0]+/g, ' ')
    .trim();
}

// Strip (...) / [...] / {...} qualifier groups from a title.
export function songBase(title) {
  let depth = 0;
  let out = '';
  for (const ch of String(title || '')) {
    if (ch === '(' || ch === '[' || ch === '{') { depth++; continue; }
    if ((ch === ')' || ch === ']' || ch === '}') && depth > 0) { depth--; continue; }
    if (depth === 0) out += ch;
  }
  return out;
}

// The whole point: YouTube carries the official video, the Topic auto-upload
// and lyric videos for ONE recording, under near-identical titles with the
// same art. videoId dedupe never merges those. Key = artist + base title +
// a ~5 s duration bucket, so re-uploads collapse but different songs that
// share a name survive.
export function songKey(t) {
  const bucket = t.durationSec > 0 ? Math.floor(t.durationSec / 5) : -1;
  return `${normWord(t.artist)}|${normWord(songBase(t.title))}|${bucket}`;
}

export function sameSong(a, b) {
  if (!a || !b) return false;
  if (a.videoId && a.videoId === b.videoId) return true;
  if (!a.artist || !b.artist) return false;
  return songKey(a) === songKey(b);
}

// Round-robin across per-artist lists: artist 1's first track, then artist 2's
// first, then artist 3's first, then back to artist 1's second. Grouping by
// artist was the first implementation and it is exactly what was not wanted.
export function interleave(perArtist) {
  const out = [];
  let longest = 0;
  for (const v of perArtist) longest = Math.max(longest, v.length);
  for (let round = 0; round < longest; round++) {
    for (const list of perArtist) {
      if (round >= list.length) continue;
      const t = list[round];
      if (!t || !t.videoId) continue;
      if (out.some((e) => sameSong(e, t))) continue;
      out.push(t);
    }
  }
  return out;
}

// Reference is 3 artists x 20 tracks = 60. More artists keep the total near
// that instead of letting the list grow: 4 get 15, 5 get 12, 12 get 5,
// 20 get 3. Never below 3, so no artist becomes a single token entry.
export function tracksPerArtist(n) {
  if (!n) return 0;
  return Math.max(3, Math.min(20, Math.floor(60 / n)));
}

export function mixTotalEstimate(n) {
  return tracksPerArtist(n) * n;
}

// Trim, collapse whitespace, cap length, default name.
export function cleanPlaylistName(raw) {
  const o = String(raw || '').replace(/\s+/g, ' ').trim();
  return (o.length > 60 ? o.slice(0, 60) : o) || 'New playlist';
}

let _plCounter = 0;
export function newPlaylistId() {
  const rand = Math.floor(Math.random() * 0xffffff);
  return `pl_${Math.floor(Date.now() / 1000)}_${((_plCounter++ + rand) & 0xffffff).toString(16)}`;
}

// Lyrics: strip qualifier groups before querying a lyrics provider.
export function cleanQueryTitle(title) {
  const o = songBase(title).trim();
  return o || String(title || '');
}

// LRC: [mm:ss.xx] lines, multiple tags per line allowed.
export function parseLrc(text) {
  const lines = [];
  const re = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const stamps = [];
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(raw))) {
      const frac = m[3] ? parseInt(m[3].padEnd(3, '0'), 10) / 1000 : 0;
      stamps.push(+m[1] * 60 + +m[2] + frac);
    }
    if (!stamps.length) continue;
    const body = raw.replace(re, '').trim();
    if (!body) continue;
    for (const t of stamps) lines.push({ t, text: body });
  }
  lines.sort((a, b) => a.t - b.t);
  return lines;
}

// TTML (Apple Music / Boidu): <p begin="12.345" end="...">text<br/>more</p>
export function parseTtml(xml) {
  const lines = [];
  const re = /<p\b[^>]*\bbegin="([\d:.]+)"[^>]*>([\s\S]*?)<\/p>/g;
  let m;
  while ((m = re.exec(String(xml || '')))) {
    const t = parseTtmlTime(m[1]);
    if (!(t >= 0)) continue;
    const text = m[2]
      .replace(/<br\s*\/?>/gi, ' ')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;|&apos;/g, "'")
      .replace(/\s+/g, ' ')
      .trim();
    if (text) lines.push({ t, text });
  }
  lines.sort((a, b) => a.t - b.t);
  return lines;
}

function parseTtmlTime(s) {
  const v = String(s || '').trim();
  if (/^\d+(\.\d+)?$/.test(v)) return parseFloat(v); // seconds
  const parts = v.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return -1;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return -1;
}

// Fraction of non-empty source lines that produced timestamps. Guards the
// upgrade path: LRC-shaped text that barely parses is prose, not lyrics.
export function lrcCovers(raw, lines) {
  const src = String(raw || '').split(/\r?\n/).filter((l) => l.trim()).length;
  return src > 0 && lines.length * 2 >= src;
}

// 2 = synced, 1 = plain, 0 = nothing usable. `expectSynced` sources never
// degrade to plain: timestamp garbage must not masquerade as lyrics.
export function classifyLyrics(raw, expectSynced) {
  const t = String(raw || '').trim();
  if (!t) return { kind: 0, lines: [], plain: '' };
  const isXml = t.includes('</p>') || (t.includes('<p') && t.includes('begin='));
  if (isXml) {
    const lines = parseTtml(t);
    return lines.length ? { kind: 2, lines, plain: '' } : { kind: 0, lines: [], plain: '' };
  }
  const lines = parseLrc(t);
  if (lines.length && (expectSynced || lrcCovers(t, lines))) {
    return { kind: 2, lines, plain: '' };
  }
  if (expectSynced) return { kind: 0, lines: [], plain: '' };
  return { kind: 1, lines: [], plain: t };
}

// Closest length within ±5 s wins; unknown lengths rank last but usable;
// with no length on our side the first hit stands.
export function bestDurationIdx(ours, cands) {
  if (!cands.length) return -1;
  if (!(ours > 0)) return 0;
  let best = -1;
  let firstUnknown = -1;
  let bestD = Infinity;
  cands.forEach((c, i) => {
    if (!(c >= 0)) { if (firstUnknown < 0) firstUnknown = i; return; }
    const d = Math.abs(c - ours);
    if (d <= 5 && d < bestD) { bestD = d; best = i; }
  });
  return best >= 0 ? best : firstUnknown;
}

// Loudness normalisation, same target and clamp as the C++ player. The web
// build can actually apply gain above unity (Web Audio), which the MFPlay
// version could not because SetVolume caps at 1.0.
export const LOUDNESS_TARGET = -14.0;
export function trackGain(loudnessDb) {
  if (!Number.isFinite(loudnessDb)) return 1;
  const g = Math.pow(10, (LOUDNESS_TARGET - loudnessDb) / 20);
  return Math.min(4, Math.max(0.1, g));
}

// Deterministic shuffle pass (Fisher-Yates), excluding the current index.
export function dealPass(n, exclude) {
  const left = [];
  for (let i = 0; i < n; i++) if (i !== exclude) left.push(i);
  for (let k = left.length; k > 1; k--) {
    const j = Math.floor(Math.random() * k);
    [left[k - 1], left[j]] = [left[j], left[k - 1]];
  }
  return left;
}
