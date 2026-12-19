export function splitBullets(s) {
  return String(s || '')
    .split(' \u2022 ')
    .map((p) => p.trim())
    .filter((p, i, arr) => p.length > 0 || i === arr.length - 1);
}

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

export function normWord(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[\s\u00a0]+/g, ' ')
    .trim();
}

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

export function tracksPerArtist(n) {
  if (!n) return 0;
  return Math.max(3, Math.min(20, Math.floor(60 / n)));
}

export function mixTotalEstimate(n) {
  return tracksPerArtist(n) * n;
}

export function cleanPlaylistName(raw) {
  const o = String(raw || '').replace(/\s+/g, ' ').trim();
  return (o.length > 60 ? o.slice(0, 60) : o) || 'New playlist';
}

let _plCounter = 0;
export function newPlaylistId() {
  const rand = Math.floor(Math.random() * 0xffffff);
  return `pl_${Math.floor(Date.now() / 1000)}_${((_plCounter++ + rand) & 0xffffff).toString(16)}`;
}

export function cleanQueryTitle(title) {
  const o = songBase(title).trim();
  return o || String(title || '');
}

// YouTube's auto-generated channels sign their uploads "The Boyfriends -
// Topic", and every lyric catalogue indexes the band as "The Boyfriends". The
// suffix is a channel artefact, never part of the name.
export function cleanQueryArtist(artist) {
  const o = String(artist || '')
    .replace(/\s*[-–—]\s*topic\s*$/i, '')
    .replace(/\s*-\s*vevo\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  return o || String(artist || '');
}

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
  if (/^\d+(\.\d+)?$/.test(v)) return parseFloat(v);
  const parts = v.split(':').map(Number);
  if (parts.some((n) => Number.isNaN(n))) return -1;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return -1;
}

export function lrcCovers(raw, lines) {
  const src = String(raw || '').split(/\r?\n/).filter((l) => l.trim()).length;
  return src > 0 && lines.length * 2 >= src;
}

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

export const LOUDNESS_TARGET = -14.0;
export function trackGain(loudnessDb) {
  if (!Number.isFinite(loudnessDb)) return 1;
  const g = Math.pow(10, (LOUDNESS_TARGET - loudnessDb) / 20);
  return Math.min(4, Math.max(0.1, g));
}

export function dealPass(n, exclude) {
  const left = [];
  for (let i = 0; i < n; i++) if (i !== exclude) left.push(i);
  for (let k = left.length; k > 1; k--) {
    const j = Math.floor(Math.random() * k);
    [left[k - 1], left[j]] = [left[j], left[k - 1]];
  }
  return left;
}
