const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WEB_REMIX = { name: 'WEB_REMIX', version: '1.20241120.01.00', id: 67 };
const VISIONOS = { name: 'VISIONOS', version: '1.02.00', id: 101 };

const SONG_FILTER = 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D';

const ITAG_OPUS_FIRST = [251, 250, 249, 140, 139];
const ITAG_AAC_FIRST = [140, 139, 251, 250, 249];

let _visitorData = null;
let _gl = 'US';

export function setRegion(code) {
  if (code && /^[A-Z]{2}$/.test(code)) _gl = code;
}

function context(client, extra = {}, gl = _gl) {
  return {
    client: {
      clientName: client.name,
      clientVersion: client.version,
      hl: 'en',
      gl,
      ...extra,
    },
  };
}

async function api(path, body, client, extraHeaders = {}) {
  const res = await fetch(`https://music.youtube.com/youtubei/v1/${path}?prettyPrint=false`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'user-agent': UA,
      'x-youtube-client-name': String(client.id),
      'x-youtube-client-version': client.version,
      ...extraHeaders,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`InnerTube ${path} -> HTTP ${res.status}`);
  return res.json();
}

export function collect(node, key, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const v of node) collect(v, key, out);
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (k === key) out.push(v);
    collect(v, key, out);
  }
  return out;
}

function firstString(node, key) {
  const hits = collect(node, key);
  return hits.length ? String(hits[0] ?? '') : '';
}

function textOf(node) {
  if (!node) return '';
  if (Array.isArray(node.runs)) return node.runs.map((r) => r.text || '').join('');
  const arrays = collect(node, 'runs');
  let out = '';
  for (const arr of arrays) {
    if (!Array.isArray(arr)) continue;
    for (const r of arr) out += r.text || '';
  }
  if (!out) out = firstString(node, 'simpleText');
  return out;
}

function largestThumb(node) {
  const arrays = collect(node, 'thumbnails');
  let best = '';
  let bestW = -1;
  for (const arr of arrays) {
    if (!Array.isArray(arr)) continue;
    for (const t of arr) {
      const w = Number(t?.width ?? 0);
      if (w >= bestW && t?.url) { bestW = w; best = String(t.url); }
    }
  }
  return best;
}

function splitBullets(s) {
  return String(s || '').split(' \u2022 ').map((p) => p.trim());
}

function parseDuration(s) {
  const m3 = /^(\d+):(\d{1,2}):(\d{1,2})$/.exec(String(s || '').trim());
  if (m3) return +m3[1] * 3600 + +m3[2] * 60 + +m3[3];
  const m2 = /^(\d+):(\d{1,2})$/.exec(String(s || '').trim());
  if (m2) return +m2[1] * 60 + +m2[2];
  return 0;
}

function trackFromRenderer(r, fromRadio) {
  const t = {
    videoId: '',
    title: '',
    artist: '',
    album: '',
    plays: '',
    thumb: '',
    durationSec: 0,
    radio: !!fromRadio,
  };

  t.videoId = r?.playlistItemData?.videoId || r?.videoId || '';
  if (!t.videoId) return null;

  const cols = Array.isArray(r.flexColumns) ? r.flexColumns : [];
  if (cols.length) t.title = textOf(cols[0]);
  if (!t.title) t.title = textOf(r.title);

  const subtitle =
    (cols.length > 1 ? textOf(cols[1]) : '') ||
    textOf(r.longBylineText) ||
    textOf(r.shortBylineText);
  if (subtitle) {
    const parts = splitBullets(subtitle);
    if (parts[0]) t.artist = parts[0];
    const pm = /^([\d.,]+\s*[KMB]?)\s+plays?$/i.exec(parts[1] || '');
    if (pm) t.plays = `${pm[1]} plays`;
    else if (parts[1]) t.album = parts[1];
    t.durationSec = parseDuration(parts[parts.length - 1]);
  }

  const lenText = textOf(r.lengthText);
  if (lenText) {
    const d = parseDuration(lenText);
    if (d > 0) t.durationSec = d;
  }

  t.thumb = largestThumb(r);
  if (!t.title) return null;
  return t;
}

export function extractTracks(root, fromRadio = false) {
  const nodes = [...collect(root, 'musicResponsiveListItemRenderer'), ...collect(root, 'playlistPanelVideoRenderer')];
  const out = [];
  const seen = new Set();
  for (const n of nodes) {
    const t = trackFromRenderer(n, fromRadio);
    if (!t || seen.has(t.videoId)) continue;
    seen.add(t.videoId);
    out.push(t);
  }
  return out;
}

export function extractArtists(root) {
  const nodes = collect(root, 'musicResponsiveListItemRenderer');
  const out = [];
  const seen = new Set();
  for (const n of nodes) {
    if (n?.playlistItemData?.videoId || n?.videoId) continue;
    const cols = Array.isArray(n.flexColumns) ? n.flexColumns : [];
    const name = cols.length ? textOf(cols[0]) : textOf(n.title);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const browseIds = collect(n, 'browseEndpoint');
    out.push({
      name,
      thumb: largestThumb(n),
      browseId: browseIds.find((b) => b?.browseId)?.browseId || '',
    });
  }
  return out;
}

export async function visitorData() {
  if (_visitorData) return _visitorData;
  const body = { context: context(WEB_REMIX), query: 'music' };
  const data = await api('search', body, WEB_REMIX);
  const vd = firstString(data, 'visitorData');
  if (vd) _visitorData = vd;
  return vd;
}

export async function search(query) {
  const body = {
    context: context(WEB_REMIX),
    query: String(query || ''),
    params: SONG_FILTER,
  };
  const data = await api('search', body, WEB_REMIX);
  return extractTracks(data);
}

export async function radio(videoId) {
  const body = {
    context: context(WEB_REMIX),
    videoId,
    playlistId: `RDAMVM${videoId}`,
  };
  const data = await api('next', body, WEB_REMIX);
  return extractTracks(data, true);
}

export async function homeFeed(gl) {
  const body = { context: context(WEB_REMIX, {}, gl), browseId: 'FEmusic_home' };
  const data = await api('browse', body, WEB_REMIX);
  return extractTracks(data);
}

export async function chartArtists(gl) {
  const body = { context: context(WEB_REMIX, {}, gl), browseId: 'FEmusic_charts' };
  const data = await api('browse', body, WEB_REMIX);
  return extractArtists(data);
}

export async function player(videoId, { preferOpus = true } = {}) {
  const vd = await visitorData();
  if (!vd) return { error: 'could not obtain visitorData' };

  const body = {
    context: context(VISIONOS, { visitorData: vd }),
    videoId,
    contentCheckOk: true,
    racyCheckOk: true,
  };

  let data;
  try {
    data = await api('player', body, VISIONOS, { 'x-goog-visitor-id': vd });
  } catch (e) {
    return { error: e.message };
  }

  const status = data?.playabilityStatus?.status;
  if (status !== 'OK') {
    const reason = data?.playabilityStatus?.reason || '';
    return { error: `playabilityStatus=${status || '(none)'}${reason ? ' - ' + reason : ''}` };
  }

  const formats = data?.streamingData?.adaptiveFormats || [];
  const order = preferOpus ? ITAG_OPUS_FIRST : ITAG_AAC_FIRST;
  for (const want of order) {
    const f = formats.find((x) => x.itag === want && x.url);
    if (!f) continue;
    return {
      url: f.url,
      itag: want,
      mime: String(f.mimeType || 'audio/webm').split(';')[0],
      length: Number(f.contentLength || 0),
      loudness: data?.playerConfig?.audioConfig?.loudnessDb,
      durationSec: Number(data?.videoDetails?.lengthSeconds || 0),
      title: String(data?.videoDetails?.title || ''),
      author: String(data?.videoDetails?.author || ''),
    };
  }
  return { error: 'no unenciphered audio format found' };
}

export async function kworbNames(max = 50) {
  try {
    const res = await fetch('https://kworb.net/spotify/artists.html', {
      headers: { 'user-agent': UA },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const needle = '/spotify/artist/';
    const out = [];
    const seen = new Set();
    let pos = 0;
    while ((pos = html.indexOf(needle, pos)) !== -1) {
      const gt = html.indexOf('>', pos);
      if (gt === -1) break;
      const lt = html.indexOf('<', gt + 1);
      if (lt === -1 || lt - gt > 120) { pos = gt + 1; continue; }
      const name = html.slice(gt + 1, lt).replace(/&amp;/g, '&').replace(/&#039;|&#39;/g, "'").trim();
      pos = lt + 1;
      if (!name || name.length > 60 || seen.has(name)) continue;
      seen.add(name);
      out.push(name);
      if (out.length >= max) break;
    }
    return out;
  } catch {
    return [];
  }
}

const normName = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
const sameName = (a, b) => {
  const x = normName(a);
  const y = normName(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
};

export async function artistArt(name) {
  const clean = String(name || '').trim();
  if (!clean) return '';

  try {
    const res = await fetch(
      `https://api.deezer.com/search/artist?q=${encodeURIComponent(clean)}&limit=1`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (res.ok) {
      const d = await res.json();
      const a = d?.data?.[0];
      if (a?.picture_medium && sameName(a.name, clean)) {
        return String(a.picture_medium).replace('/250x250-', '/500x500-');
      }
    }
  } catch {}

  try {
    const res = await fetch(
      `https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&media=music&entity=song&limit=1`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (res.ok) {
      const d = await res.json();
      const art = d?.results?.[0]?.artworkUrl100;
      if (art) return String(art).replace('100x100', '300x300');
    }
  } catch {}

  return '';
}

export const FALLBACK_ARTISTS = [
  'Taylor Swift', 'Drake', 'Justin Bieber', 'Ariana Grande', 'Ed Sheeran',
  'BTS', 'BLACKPINK', 'The Weeknd', 'Billie Eilish', 'Bruno Mars',
  'Rihanna', 'Eminem', 'Coldplay', 'Dua Lipa', 'Olivia Rodrigo',
  'Travis Scott', 'Kendrick Lamar', 'SZA', 'Bad Bunny', 'Karol G',
];
