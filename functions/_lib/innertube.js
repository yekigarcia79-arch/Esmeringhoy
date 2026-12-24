const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const WEB_REMIX = { name: 'WEB_REMIX', version: '1.20241120.01.00', id: 67 };
const VISIONOS = { name: 'VISIONOS', version: '1.02.00', id: 101 };

const SONG_FILTER = 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D';
const ARTIST_FILTER = 'EgWKAQIgAWoKEAkQChAFEAMQBA%3D%3D';
const VIDEO_FILTER = 'EgWKAQIQAWoKEAkQChAFEAMQBA%3D%3D';

const ITAG_OPUS_FIRST = [251, 250, 249, 140, 139];
const ITAG_AAC_FIRST = [140, 139, 251, 250, 249];

// No client returns a muxed stream any more, so video is resolved alongside
// the audio and played muted against it.
//
// Resolution first, codec second: 1080p in whatever container exists before
// dropping to 720p. The old order put 480p and 360p ahead of 1080p, so a video
// with no 720p stream came out at 360p — which is what "ugly" looked like.
const ITAG_VIDEO_FIRST = [137, 248, 399, 136, 247, 135, 244, 134];
// A 52px preview in the player bar does not need 1080p, and a second 1080p
// stream would double the bytes for a thumbnail.
const ITAG_VIDEO_LOW = [134, 135, 244, 136];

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

// YouTube's JSON endpoints answer a bare request from a datacenter with a 403
// "Sorry..." page. The home page hands out the cookies, the current client
// version, the API key and a visitor id; a request carrying them is served.
let _session = null;

async function webSession() {
  if (_session && Date.now() - _session.at < 30 * 60_000) return _session;
  try {
    const res = await fetch('https://music.youtube.com/', {
      headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' },
      signal: AbortSignal.timeout(15000),
    });
    const html = await res.text();
    const pick = (re) => { const m = html.match(re); return m ? m[1] : ''; };
    const cookies = (res.headers.getSetCookie ? res.headers.getSetCookie() : [])
      .map((c) => c.split(';')[0])
      .filter(Boolean)
      .join('; ');
    const version = pick(/"INNERTUBE_CLIENT_VERSION":"([^"]+)"/);
    const key = pick(/"INNERTUBE_API_KEY":"([^"]+)"/);
    const visitor = pick(/"VISITOR_DATA":"([^"]+)"/);
    if (version || key || cookies) {
      _session = { at: Date.now(), version, key, visitor, cookie: cookies };
    }
  } catch {
    // A dead home page is not a dead search: the old client still answers.
  }
  return _session;
}

async function api(path, body, client, extraHeaders = {}) {
  const headers = {
    'content-type': 'application/json',
    'user-agent': UA,
    'x-youtube-client-name': String(client.id),
    'x-youtube-client-version': client.version,
    ...extraHeaders,
  };
  let url = `https://music.youtube.com/youtubei/v1/${path}?prettyPrint=false`;
  if (client === WEB_REMIX) {
    const s = await webSession();
    if (s) {
      if (s.version) {
        headers['x-youtube-client-version'] = s.version;
        if (body?.context?.client) body.context.client.clientVersion = s.version;
      }
      if (s.visitor) {
        headers['x-goog-visitor-id'] = s.visitor;
        if (body?.context?.client && !body.context.client.visitorData) body.context.client.visitorData = s.visitor;
      }
      if (s.cookie) headers.cookie = s.cookie;
      if (s.key) url += `&key=${encodeURIComponent(s.key)}`;
    }
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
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

// "5.2M views", "1,234 views", "3.2M plays". Video rows carry this where a song
// row carries the album, and it is the popularity signal used to break ties
// between two uploads that both look right.
const VIEW_COUNT = /^([\d.,]+)\s*([KMB])?\s+(?:views?|plays?)$/i;

// What the web search page puts in front of a row: "Song • Artist".
const ROW_KINDS = new Set([
  'song', 'video', 'episode', 'album', 'single', 'playlist', 'artist', 'podcast',
  'profile', 'mix', 'upload', 'audiobook', 'show', 'channel', 'live',
]);

export function viewCount(s) {
  const m = VIEW_COUNT.exec(String(s || '').trim());
  if (!m) return 0;
  const n = Number(String(m[1]).replace(/,/g, ''));
  if (!Number.isFinite(n) || n <= 0) return 0;
  const scale = { K: 1e3, M: 1e6, B: 1e9 }[String(m[2] || '').toUpperCase()] || 1;
  return Math.round(n * scale);
}

function trackFromRenderer(r, fromRadio) {
  const t = {
    videoId: '',
    title: '',
    artist: '',
    album: '',
    plays: '',
    views: 0,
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
    // The web search page prefixes the row with what it is: "Song • Artist",
    // "Video • Artist • 5.2M views". The kind is not the artist.
    if (parts.length > 1 && ROW_KINDS.has(parts[0].toLowerCase())) parts.shift();
    if (parts[0]) t.artist = parts[0];

    // A video row reads "Artist • 5.2M views". The count is not an album name,
    // and it used to land in `album`, where the Now view would print it.
    let viewAt = -1;
    for (let i = 1; i < parts.length; i++) {
      if (VIEW_COUNT.test(parts[i])) { viewAt = i; break; }
    }
    if (viewAt > 0) {
      t.views = viewCount(parts[viewAt]);
      t.plays = parts[viewAt];
    }

    if (parts[1] && viewAt !== 1) t.album = parts[1];
    t.durationSec = parseDuration(parts[parts.length - 1]);
  }

  // The web search page puts the count in its own third column.
  const extraCol = cols.length > 2 ? textOf(cols[2]) : '';
  if (extraCol) {
    if (VIEW_COUNT.test(extraCol)) {
      t.views = viewCount(extraCol);
      t.plays = extraCol;
    } else {
      const d = parseDuration(extraCol);
      if (d > 0) t.durationSec = d;
    }
  }

  const lenText = textOf(r.lengthText);
  if (lenText) {
    const d = parseDuration(lenText);
    if (d > 0) t.durationSec = d;
  }

  // Album and artist rows put the running time in a fixed column instead
  // of lengthText, so it was being dropped and the row showed no time.
  if (!t.durationSec) {
    for (const col of Array.isArray(r.fixedColumns) ? r.fixedColumns : []) {
      const d = parseDuration(textOf(col));
      if (d > 0) { t.durationSec = d; break; }
    }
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

// The fallback when the JSON endpoint refuses: the site's own search page
// still renders. It embeds its data as JS string literals, so the blobs are
// unescaped and parsed here and the same extractors run on them.
function unescapeJs(s) {
  return String(s).replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|.)/g, (m, e) => {
    if (e[0] === 'x' || e[0] === 'u') return String.fromCharCode(parseInt(e.slice(1), 16));
    return { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', '0': '\0' }[e] ?? e;
  });
}

export function initialDataFromHtml(html) {
  const out = [];
  const re = /data:\s*'((?:[^'\\]|\\.)*)'/g;
  let m;
  while ((m = re.exec(String(html || '')))) {
    try {
      const parsed = JSON.parse(unescapeJs(m[1]));
      if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {
      // One unreadable blob is not a dead page.
    }
  }
  return out;
}

async function searchPage(query, params = '') {
  const u = `https://music.youtube.com/search?q=${encodeURIComponent(String(query || ''))}&hl=en&gl=${encodeURIComponent(_gl)}${params ? `&params=${params}` : ''}`;
  const res = await fetch(u, {
    headers: { 'user-agent': UA, 'accept-language': 'en-US,en;q=0.9' },
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`YouTube Music search page -> HTTP ${res.status}`);
  return initialDataFromHtml(await res.text());
}

function tracksFrom(blobs) {
  const out = [];
  const seen = new Set();
  for (const blob of blobs) {
    for (const t of extractTracks(blob)) {
      if (!t.videoId || seen.has(t.videoId)) continue;
      seen.add(t.videoId);
      out.push(t);
    }
  }
  return out;
}

export async function visitorData() {
  if (_visitorData) return _visitorData;
  const s = await webSession();
  if (s?.visitor) {
    _visitorData = s.visitor;
    return _visitorData;
  }
  const body = { context: context(WEB_REMIX), videoId: 'dQw4w9WgXcQ', playlistId: 'RDAMVMdQw4w9WgXcQ' };
  const data = await api('next', body, WEB_REMIX);
  const vd = firstString(data, 'visitorData');
  if (vd) _visitorData = vd;
  return vd;
}

export async function search(query) {
  try {
    const body = { context: context(WEB_REMIX), query: String(query || ''), params: SONG_FILTER };
    return extractTracks(await api('search', body, WEB_REMIX));
  } catch {
    // The JSON endpoint refused; the site's own search page still renders.
    return tracksFrom(await searchPage(query, SONG_FILTER));
  }
}

// --------------------------------------------------------------- ranking
// YouTube Music answers with what it thinks is relevant, which is not the same
// as what was typed: a search for "the cure olivia rodrigo" comes back with an
// unrelated track by a third artist in the top five. The ordering below is the
// part the API leaves to the client.

const NOISE = new Set([
  'the', 'a', 'an', 'of', 'and', 'in', 'on', 'for', 'to', 'by', 'with', 'from',
  'feat', 'ft', 'vs', 'remix', 'version', 'edit', 'live', 'official', 'audio',
  'video', 'hd', 'lyrics', 'album',
]);

/** Case, accents and punctuation off, so "Beyoncé" and "beyonce" compare. */
function normalize(text) {
  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * A title without its decorations: "(feat. X)", "[Remix]", "- Remastered".
 * "The Cure (80s Mix)" has to compare equal to a search for "the cure".
 */
function tidyTitle(title) {
  return normalize(
    String(title || '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/\s+-\s+.*$/, ' '),
  );
}

/**
 * A search row is a title, not a description: "HongKong1 | OFFICIAL VIDEO"
 * and "Snooze (Official Audio)" are how YouTube files the upload, and the
 * decoration is what the list was truncating to. Only suffixed noise goes —
 * "(feat. 王菲)" and "- Part 2" are part of the name.
 */
const UPLOAD_NOISE = [
  /\s*[|｜]\s*(?:official\s*(?:music\s*)?(?:video|audio)|lyric\s*video|music\s*video|visuali[sz]er|lyrics?|audio|mv|m\/v|video)\s*$/i,
  /\s*[\(\[]\s*(?:official\s*(?:music\s*)?(?:video|audio)|lyric\s*video|music\s*video|visuali[sz]er|lyrics?|audio|mv|m\/v)\s*[\)\]]\s*$/i,
  /\s+-\s+(?:official\s*(?:music\s*)?(?:video|audio)|lyric\s*video|music\s*video|visuali[sz]er|lyrics?)\s*$/i,
  // "(4K)" sits after "(Official Video)" often enough that it hides the one
  // in front of it.
  /\s*[\(\[]\s*(?:4k|8k|uhd|hd|hq|1080p|720p)\s*[\)\]]\s*$/i,
];

// One pipe segment that is nothing but the upload's own label.
const NOISE_SEGMENT =
  /^(?:official\s*(?:music\s*)?(?:video|audio|mv|visuali[sz]er)|lyric\s*video|music\s*video|visuali[sz]er|lyrics?|audio|hd|hq|4k|8k|m\/v|mv)$/i;

/** "1.2M views" — the count that makes a track's place in the list legible. */
export function viewsLabel(n) {
  const views = Number(n) || 0;
  if (views <= 0) return '';
  if (views >= 1e9) return `${(views / 1e9).toFixed(views >= 1e10 ? 0 : 1)}B views`;
  if (views >= 1e6) return `${(views / 1e6).toFixed(views >= 1e7 ? 0 : 1)}M views`;
  if (views >= 1e3) return `${Math.round(views / 1e3)}K views`;
  return `${views} views`;
}

export function displayTitle(title, artist = '') {
  const raw = String(title || '');
  let out = raw;
  for (let round = 0; round < 3; round++) {
    const before = out;
    for (const pattern of UPLOAD_NOISE) out = out.replace(pattern, '');
    if (out === before) break;
  }

  // "HongKong1 | OFFICIAL MV | Plan B" is a title plus two labels; the row
  // already prints the artist, so what is left of a piped title is the name.
  if (/[|｜]/.test(out)) {
    const parts = out.split(/[|｜]/).map((part) => part.trim()).filter(Boolean);
    const keep = parts.filter((part) => !NOISE_SEGMENT.test(part));
    const want = normalize(artist);
    while (keep.length > 1 && want && normalize(keep[keep.length - 1]).includes(want)) keep.pop();
    if (keep.length) out = keep[0];
  }

  out = out.replace(/\s{2,}/g, ' ').trim();
  return out || raw.trim();
}

function relevance(track, wanted, phrase, artistHint) {
  const title = normalize(track.title);
  const clean = tidyTitle(track.title);
  const artist = normalize(track.artist);
  const album = normalize(track.album);
  if (!clean && !title) return 0;

  // The title as typed, versus the title plus decorations. "(Lullaby
  // Version)" is the same words and a different recording, so it must not
  // score as the track that was named — otherwise a cover sits where the
  // song belongs and the radio never gets a look in.
  const exact = title === phrase;
  const variant = !exact && clean === phrase;

  // "the cure by olivia rodrigo" names both halves; that pair is the answer.
  if (artistHint) {
    if (exact && artist.includes(artistHint)) return 140;
    if (variant && artist.includes(artistHint)) return 120;
    if (exact && album.includes(artistHint)) return 135;
    if (exact) return 115;
    if (variant) return 100;
  }
  if (exact) return 110;
  if (variant) return 100;
  if (clean.startsWith(`${phrase} `)) return 90;
  if (artist === phrase) return 85;
  if (clean.includes(phrase)) return 75;
  if (phrase.includes(clean) && clean.length > 2) return 70;
  if (artist.includes(phrase)) return 65;

  // "hongkong" and "Hong Kong" are the same two words with the space missing,
  // and the popular recordings are filed with it. Compared with the spaces
  // gone only once the query is long enough that a match means something.
  const squash = phrase.replace(/ /g, '');
  if (squash.length >= 4 && `${clean} ${artist}`.replace(/ /g, '').includes(squash)) return 60;

  const hay = `${clean} ${artist} ${album}`;
  let hits = 0;
  for (const token of wanted) if (hay.includes(token)) hits += 1;
  const coverage = hits / wanted.length;
  if (coverage === 1) return 50;
  if (coverage >= 0.75) return 35;
  if (coverage >= 0.5) return 20;
  // A single word in common is how the unrelated ones used to get in.
  return 0;
}

/**
 * Exact match first, then tracks by that artist, then anything that shares the
 * words that were typed. Results with nothing in common are dropped; the view
 * count breaks ties when YouTube sends one (it does for videos, not songs, so
 * otherwise the server's own order — which already leans popular — stands).
 */
export function rankSearch(query, tracks) {
  return scoreSearch(query, tracks).map((entry) => entry.track);
}

/** The same ordering, with the score kept so callers can tell a real match
 *  (the track that was named) from a track that merely shares a word. */
export function scoreSearch(query, tracks) {
  const list = Array.isArray(tracks) ? tracks : [];
  if (list.length < 2) return list.map((track) => ({ track, score: 0 }));

  const text = String(query || '').trim();
  // "the cure by olivia rodrigo" and "the cure - olivia rodrigo" both name a
  // song and who sings it; the title half is what has to match exactly.
  let artistHint = '';
  let phrase = normalize(text);
  for (const pattern of [/\s+(?:by|from)\s+(\S.*)$/i, /\s+-\s+(\S.*)$/]) {
    const hit = pattern.exec(text);
    if (!hit) continue;
    const head = normalize(text.slice(0, hit.index));
    if (!head) continue;
    artistHint = normalize(hit[1]);
    phrase = head;
    break;
  }
  if (!phrase) return list;

  const words = phrase.split(' ').filter(Boolean);
  const significant = words.filter((word) => !NOISE.has(word));
  const wanted = significant.length ? significant : words;

  const scored = list.map((track, index) => ({
    track,
    index,
    score: relevance(track, wanted, phrase, artistHint),
  }));
  const relevant = scored.filter((entry) => entry.score > 0);
  if (!relevant.length) return list.map((track) => ({ track, score: 0 }));

  relevant.sort(
    (a, b) =>
      b.score - a.score ||
      (Number(b.track.views) || 0) - (Number(a.track.views) || 0) ||
      a.index - b.index,
  );
  return relevant;
}

export async function searchRanked(query) {
  return rankSearch(query, await search(query));
}

/**
 * Fifty tracks that sound like the one that was searched.
 *
 * A title search answers "which recordings are called this"; what people
 * actually want is "play me more of this". The first two or three results are
 * the ones that match what was typed, and the rest come from YouTube Music's
 * own radio for the best of them — the same graph the desktop app's radio
 * uses, so the mood and the era line up instead of the words.
 */
/**
 * The artist behind the track that was matched.
 *
 * The artist card used to be a second name search, so typing a song title
 * offered whichever artist happened to share those words — "the cure" put the
 * band at the top of a page whose first result is Olivia Rodrigo's song. The
 * card now belongs to the track that won, which is who the listener is
 * actually asking about.
 */
export async function artistFor(track) {
  const raw = String(track?.artist || '')
    .split(/\s*(?:&|,|feat\.?|ft\.?|x)\s*/i)[0]
    .trim();
  if (!raw) return null;
  const found = await searchArtists(raw).catch(() => []);
  if (!found.length) return null;
  const want = normalize(raw);
  return found.find((artist) => normalize(artist.name) === want) || found[0];
}

export async function searchSimilar(query, limit = 50) {
  const scored = scoreSearch(query, await search(query));
  const out = [];
  const seen = new Set();
  const push = (track) => {
    if (!track || !track.videoId || seen.has(track.videoId)) return;
    seen.add(track.videoId);
    out.push(track);
  };

  // What was typed, first and unmissable — but only the real thing. A
  // "lullaby version" of the title shares its words and none of its mood, and
  // this block exists so the named track is on top, not so covers of it are.
  scored.filter((entry) => entry.score >= 105).slice(0, 3).forEach((entry) => push(entry.track));

  const seed = scored[0];
  if (seed && seed.score >= 50) {
    const similar = await radio(seed.track.videoId).catch(() => []);
    similar.forEach(push);
  }

  // Whatever else matched stays at the end, behind the songs in the same lane.
  scored.forEach((entry) => push(entry.track));
  return out.slice(0, limit);
}

/**
 * The whole answer a search screen needs: the tracks and the artist they
 * belong to. The artist lookup runs alongside the radio, not after it, so the
 * card costs nothing extra.
 */
/** Title and artist with the decorations off, so a song row and the video row
 *  of the same recording compare equal even though YouTube files them under
 *  different ids. */
function trackKey(track) {
  const title = tidyTitle(track?.title);
  if (!title) return '';
  return `${title}|${normalize(primaryArtist(track?.artist))}`;
}

/**
 * What the radio is built from: the match at the top of the list.
 *
 * It used to be the most-viewed match, which read as popularity until a
 * search for "hongkong" found a Vietnamese upload with more views than the
 * Hong Kong one and filled thirty rows with Vietnamese ballads. The list is
 * already ordered by views within the same match, so the first entry is both
 * the closest match and the popular one.
 */
function seedTracks(scored) {
  const first = scored[0];
  if (!first || first.score < 50) return [];
  return [first.track];
}

export async function searchFeed(query, limit = 50, taste = [], played = []) {
  // Song rows are art tracks: album audio carrying no view count, so the
  // popularity YouTube already knows never reached the ranking and a query
  // that is not a song title led with whichever obscure track shared the
  // spelling. The video rows for the same query do carry views; they are
  // fetched alongside the songs, their counts joined on title and artist, and
  // any popular track the song index never offered is added from there.
  const [songRows, videoRows] = await Promise.all([
    search(query),
    searchVideos(query).catch(() => []),
  ]);

  const views = new Map();
  for (const row of videoRows) {
    const key = trackKey(row);
    if (!key) continue;
    if ((Number(row.views) || 0) > (views.get(key) || 0)) views.set(key, Number(row.views) || 0);
  }

  const pool = [];
  const byKey = new Map();
  const seen = new Set();
  for (const row of songRows) {
    if (!row.videoId || seen.has(row.videoId)) continue;
    seen.add(row.videoId);
    const key = trackKey(row);
    if (key && byKey.has(key)) continue;
    if (key) byKey.set(key, pool.length);
    pool.push({ ...row, views: Number(row.views) || views.get(key) || 0 });
  }
  // A video row is only a song some of the time: "Hong Kong 4K Drone" and
  // "Hong Kong — A Symphony of Lights" are travel footage filmed where
  // somebody typed a word. Every video lends its count to the song it matches,
  // and one joins the list itself only when its title reads like the name of a
  // track — which is how "HongKong1" gets in with its hundred million views
  // while the drone film stays out.
  const phrase = normalize(query).replace(/ /g, '');
  const looksLikeTrack = (title) => {
    const words = normalize(title).split(' ').filter(Boolean);
    if (!words.length || words.length > 3) return false;
    return words.join('').includes(phrase);
  };
  for (const row of videoRows) {
    if (!row.videoId) continue;
    const key = trackKey(row);
    const at = key ? byKey.get(key) : undefined;
    if (at !== undefined) {
      // The song entry plays the album audio and stays; the video only lends
      // it the count that says how popular it is.
      if (!pool[at].views) pool[at].views = Number(row.views) || 0;
      continue;
    }
    if (!looksLikeTrack(displayTitle(row.title, row.artist))) continue;
    if (seen.has(row.videoId)) continue;
    seen.add(row.videoId);
    if (key) byKey.set(key, pool.length);
    pool.push(row);
  }

  // Views first, then how well the words match: asked for "hongkong", the
  // answer people want is the recordings of it that are actually being
  // streamed, not whichever obscure upload spells the name exactly. A query
  // with nothing but grammar in it ("the") has no match to rank, so it keeps
  // the order the catalogue sent.
  // A row whose "artist" is the track's own name is a channel wearing the
  // title — "euphoria — euphoria", sixty million views and no song under it.
  // YouTube's own page never lists those as a result, and they were taking
  // the top spot and seeding the radio with their scene.
  const isChannel = (track) => {
    const name = normalize(primaryArtist(track?.artist));
    if (!name) return true;
    return name === tidyTitle(track?.title);
  };

  // The order is YouTube's own, because that is the order its search page
  // shows and the one people compare against: "euphoria" puts Kendrick Lamar
  // first, and re-sorting by view count was what pushed him out of his own
  // answer. Scoring decides which rows belong at all, not which comes first.
  const scored = scoreSearch(query, pool)
    .filter((entry) => !isChannel(entry.track))
    .sort((a, b) => a.index - b.index);
  const seeds = seedTracks(scored);

  const [similar, artist] = await Promise.all([
    seeds.length ? radio(seeds[0].videoId).catch(() => []) : Promise.resolve([]),
    seeds.length ? artistFor(seeds[0]) : Promise.resolve(null),
  ]);

  const out = [];
  const added = new Set();
  const push = (track) => {
    if (!track || !track.videoId || added.has(track.videoId)) return;
    added.add(track.videoId);
    out.push(track);
  };

  // Two rows that carry the name — the one being asked about, and the next
  // most streamed recording of it — and then the music it belongs to. Fifty
  // uploads that all spell the word is not an answer to "play me this"; the
  // rest of the page is what that track sounds like, from its own radio, with
  // the market's chart closing the list.
  const named = scored.length > 0 && scored[0].score >= 50;
  scored.slice(0, 2).forEach((entry) => push(entry.track));
  // The chart closes the list, so the radio leaves it room: the radio used to
  // fill every row and the taste tracks were sliced off the end.
  const chart = (Array.isArray(taste) ? taste : []).filter(Boolean);
  const room = Math.max(0, limit - out.length - chart.length);
  similar.slice(0, room).forEach(push);
  chart.forEach(push);

  const tracks = out.slice(0, limit).map((track) => ({
    ...track,
    title: displayTitle(track.title, track.artist),
    // A chart row already carries its own label ("#3 on Spotify"); the view
    // count only fills the rows that have nothing of the sort.
    plays: track.plays || viewsLabel(track.views),
  }));

  // The card belongs to the track the words named. A search that only turned
  // up a spelling has no artist to offer — the chart rows are a dozen
  // different artists.
  return { tracks, artist: named ? artist || null : null };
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

// Searching songs gives tracks only, so an artist name never resolves to the
// artist. This asks the same endpoint with the artist filter instead.
export async function searchArtists(query) {
  let blobs;
  try {
    const body = { context: context(WEB_REMIX), query: String(query || ''), params: ARTIST_FILTER };
    blobs = [await api('search', body, WEB_REMIX)];
  } catch {
    blobs = await searchPage(query, ARTIST_FILTER);
  }

  const out = [];
  const seen = new Set();
  for (const data of blobs) {
    for (const n of collect(data, 'musicResponsiveListItemRenderer')) {
      const cols = Array.isArray(n.flexColumns) ? n.flexColumns : [];
      const name = cols.length ? textOf(cols[0]) : '';
      const browseId = collect(n, 'browseEndpoint').find((b) => b?.browseId)?.browseId || '';
      if (!name || !browseId || seen.has(browseId)) continue;
      // A song row's browse endpoint is the song's album, not the artist.
      if (n?.playlistItemData?.videoId || n?.videoId) continue;
      seen.add(browseId);
      const meta = splitBullets(textOf(cols[1]) || '').filter((p) => p && p !== 'Artist' && p !== '•');
      out.push({ name, browseId, thumb: largestThumb(n), note: meta.join(' · ') });
    }
  }
  return out;
}

// An artist page is one header plus a run of shelves: "Top songs" is a list of
// tracks, and the rest are carousels of albums, singles, videos, playlists and
// related artists. Only the first two are useful here.
export async function artistPage(browseId) {
  const data = await api('browse', { context: context(WEB_REMIX), browseId }, WEB_REMIX);

  const head = collect(data, 'musicImmersiveHeaderRenderer')[0]
    || collect(data, 'musicVisualHeaderRenderer')[0];

  let tracks = [];
  for (const shelf of collect(data, 'musicShelfRenderer')) {
    if (/song/i.test(textOf(shelf.title))) {
      tracks = extractTracks(shelf);
      if (tracks.length) break;
    }
  }

  const albums = [];
  const videos = [];
  const seenAlbum = new Set();
  const seenVideo = new Set();

  for (const car of collect(data, 'musicCarouselShelfRenderer')) {
    const h = collect(car, 'musicCarouselShelfBasicHeaderRenderer')[0];
    const section = h ? textOf(h.title) : '';

    // Videos are two-row items too, but they carry a watchEndpoint instead of
    // a browseEndpoint, and their artwork is 16:9 rather than square.
    if (/video/i.test(section)) {
      for (const n of collect(car, 'musicTwoRowItemRenderer')) {
        const videoId = collect(n, 'watchEndpoint').map((w) => w?.videoId).find(Boolean) || '';
        const title = textOf(n.title);
        if (!videoId || !title || seenVideo.has(videoId)) continue;
        seenVideo.add(videoId);

        const parts = splitBullets(textOf(n.subtitle) || '');
        const plays = parts.find((p) => /views?$/i.test(p)) || '';
        videos.push({
          videoId,
          title,
          artist: parts.filter((p) => p && p !== plays).join(' '),
          plays,
          thumb: largestThumb(n),
          album: '',
          durationSec: 0,
          radio: false,
          video: true,
        });
      }
      continue;
    }

    if (!/album|single|\bEP\b/i.test(section)) continue;

    for (const n of collect(car, 'musicTwoRowItemRenderer')) {
      const id = collect(n, 'browseEndpoint').find((b) => b?.browseId)?.browseId || '';
      const title = textOf(n.title);
      if (!id || !title || seenAlbum.has(id)) continue;
      seenAlbum.add(id);
      albums.push({ id, title, year: textOf(n.subtitle), thumb: largestThumb(n), section });
    }
  }

  return {
    id: browseId,
    name: head ? textOf(head.title) : '',
    description: head ? textOf(head.description) : '',
    thumb: head ? largestThumb(head) : '',
    tracks,
    albums,
    videos,
  };
}

// Most "songs" on YouTube Music are art tracks: the album cover encoded as a
// still video. Asking for the song's own id therefore shows a photo, not a
// music video — the real one is a different upload, found with the video
// filter.
export async function searchVideos(query) {
  let rows;
  try {
    const body = { context: context(WEB_REMIX), query: String(query || ''), params: VIDEO_FILTER };
    rows = extractTracks(await api('search', body, WEB_REMIX));
  } catch {
    rows = tracksFrom(await searchPage(query, VIDEO_FILTER));
  }
  return rows.map((t) => ({ ...t, video: true }));
}

const loose = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

// The same song is credited "Kendrick Lamar & SZA", "Kendrick Lamar, SZA",
// "Kendrick Lamar ft. SZA" or just "Kendrick Lamar", and its title arrives with
// "(Lyrics)", "[Official Video]" or a channel name glued on. Comparing whole
// strings misses most of those, so names are compared as word sets.
const STOP_WORDS = new Set([
  'the', 'and', 'feat', 'ft', 'with', 'vs', 'official', 'video', 'videos',
  'music', 'lyrics', 'lyric', 'audio', 'hd', 'hq', 'mv',
]);

function words(s) {
  return new Set(
    String(s || '')
      .toLowerCase()
      .replace(/\([^)]*\)|\[[^\]]*\]/g, ' ')
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !STOP_WORDS.has(w)),
  );
}

// Overlap measured against the smaller set: "Drake" against "Drake, Don Toliver
// & Yebba" is a full match, "Rap Samurai" against "Kendrick Lamar & SZA" is
// none at all.
function covers(want, got) {
  if (!want.size || !got.size) return false;
  let hit = 0;
  for (const w of want) if (got.has(w)) hit++;
  return hit / Math.min(want.size, got.size) >= 0.6;
}

// A lyric video, a cover, a sped-up edit or an "(Audio)" upload is not the music
// video, even when the artist field looks right.
const NOISY = /\b(lyrics?|sped\s*up|slowed|reverb|nightcore|8d|cover|remix|instrumental|karaoke|type\s*beat|reaction|tutorial|lesson|chords?|drum\s*cover|audio|live|acoustic|demo|extended|mashup|medley|hour|loop|bass\s*boosted|edit)\b/i;

// The song's own name, with the upload's decorations taken off: "(Official
// Video)", "[4K]", "| Lyric Video", "- Remastered". Two uploads of the same
// song then compare equal, and "Sana All" no longer passes for "Sana".
function coreTitle(title) {
  let text = String(title || '');
  for (const re of UPLOAD_NOISE) text = text.replace(re, ' ');
  return tidyTitle(text).replace(/\s+/g, ' ').trim();
}

// The same title with its decorations gone but its words kept, so an
// "Artist - Song" upload can still be recognised by what it ends with.
function rawTitle(title) {
  let text = String(title || '');
  for (const re of UPLOAD_NOISE) text = text.replace(re, ' ');
  return normalize(text).replace(/\s+/g, ' ').trim();
}

// A music video runs a little longer than the song — an intro, a spoken outro —
// but not three times as long. Anything far outside that window is a loop, a
// live medley or a different song wearing the title.
function fitsLength(duration, want) {
  if (!(want > 0) || !(duration > 0)) return true;
  return duration >= want * 0.55 && duration <= Math.max(want * 2.2, want + 180);
}

// Two uploads can both be "the right video", and the search payload cannot say
// which one has a moving picture: the song's own upload and its music video are
// often the same length and the same title. Audience is what separates them —
// an upload with several times the views of the alternative is the one people
// mean, even when it is not the longer one.
const VIEWS_DOMINATE = 3;

// Video results are polluted with lyric re-uploads, so a candidate has to match
// both the artist and the title. The artist field on a video result is the
// channel, which for an official video is the artist.
// Which of two candidates is the upload someone means, in order: the one that
// names both the song and the artist; the one whose title is not a lyric, a
// cover or an audio upload; the one from the artist's own channel; the one with
// several times the audience; the one that is actually longer than the song;
// then plain popularity; and only then the longer or closer one.
export function outranks(a, b, preferLonger, want) {
  if (a.score !== b.score) return a.score > b.score;
  if (a.clean !== b.clean) return a.clean;
  if (a.exact !== b.exact) return a.exact;
  // A wrong-length upload is a wrong upload, however many views it has.
  if (a.fits !== b.fits) return a.fits;

  if (a.views > 0 && b.views > 0 && a.views !== b.views) {
    const hi = Math.max(a.views, b.views);
    const lo = Math.min(a.views, b.views);
    if (hi >= lo * VIEWS_DOMINATE) return a.views > b.views;
  }

  if (a.videoish !== b.videoish) return a.videoish;

  // Song rows carry no view count, so this only decides between two videos.
  if (a.views > 0 && b.views > 0 && a.views !== b.views) return a.views > b.views;

  if (!preferLonger && want > 0 && a.duration > 0 && b.duration > 0) {
    return Math.abs(a.duration - want) < Math.abs(b.duration - want);
  }
  return preferLonger ? a.duration > b.duration : a.duration < b.duration;
}

// Everything that decides between two candidates, in one comparable shape.
// Exported so test-video.mjs can pin the order without the network.
export function rankCandidate(t, title, artist, preferLonger, wantDur = 0) {
  const wantT = loose(title);
  const wantA = loose(artist);
  const ta = loose(t.artist);
  const tt = loose(t.title);

  const artistHit = wantA && ta && (ta.includes(wantA) || wantA.includes(ta))
    ? true
    : covers(words(artist), words(t.artist));
  // The candidate's own name has to be the song's name: equal once the
  // decorations are off, or the song's name at the end of an "Artist - Song"
  // title. "Time" is not "Out of Time", and "Sana All" is not "Sana".
  const wantCore = coreTitle(title);
  const gotCore = coreTitle(t.title);
  // A multi-word name may sit at the end of an "Artist - Song" upload; a single
  // word may not, or "Autumn Leaves" would pass for "Leaves".
  const multiWord = wantCore.split(' ').length >= 2;
  // A name in brackets is a subtitle: "Rawstarr 'Til I Die (Batang Pasaway)"
  // is that song, while "Sana All" is not "Sana".
  const bracketed = (String(t.title || '').match(/[(\[][^)\]]+[)\]]/g) || [])
    .some((part) => coreTitle(part) === wantCore);
  const titleHit = !!wantCore && !!gotCore
    && (gotCore === wantCore
      || bracketed
      || (multiWord && rawTitle(t.title).endsWith(' ' + wantCore)));

  const duration = Number(t.durationSec) || 0;
  const want = Number(wantDur) || 0;

  return {
    score: (artistHit ? 2 : 0) + (titleHit ? 1 : 0),
    clean: !NOISY.test(String(t.title || '')),
    fits: fitsLength(duration, want),
    // A real music video runs longer than the song it belongs to; the song's
    // own upload is the same length and shows a still cover.
    videoish: preferLonger && want > 0 && duration >= want + 15,
    exact: !!wantA && !!ta && ta === wantA,
    views: Number(t.views) || 0,
    duration,
  };
}

export function bestMatch(found, title, artist, preferLonger, wantDur = 0) {
  const want = Number(wantDur) || 0;

  let best = null;
  let bestRank = null;

  for (const t of found) {
    const rank = rankCandidate(t, title, artist, preferLonger, want);

    // A lyric re-upload, a sped-up edit or a piano tutorial is not the music
    // video. When those are the only candidates, there is no video — which is
    // better than handing back the wrong one.
    if (preferLonger && !rank.clean) continue;

    if (!best || outranks(rank, bestRank, preferLonger, want)) {
      best = t;
      bestRank = rank;
    }
  }

  return bestRank && bestRank.score >= 3 ? best : null;
}

// Search is noisy enough that the official video is often not on the first
// page: the video filter ranks third-party lyric and cover uploads above it,
// and an "&" in the artist string can push the real one off the page entirely.
// So the query is narrowed until something matches.
function primaryArtist(artist) {
  return String(artist || '')
    .split(/\s*(?:&|,|\/|\bfeat\b\.?|\bft\b\.?|\bwith\b|\bx\b|\band\b)\s*/i)[0]
    .trim();
}

function queryVariants(title, artist, suffix) {
  const t = String(title || '').trim();
  const a = String(artist || '').trim();
  const p = primaryArtist(a);
  const out = [];
  const add = (q) => {
    q = q.replace(/\s+/g, ' ').trim();
    if (q && !out.includes(q)) out.push(q);
  };
  if (t && a) add(`${t} ${a}`);
  if (t && p && p.toLowerCase() !== a.toLowerCase()) add(`${t} ${p}`);
  if (suffix && t) add(`${t} ${suffix}`);
  return out;
}

async function findAcross(queries, title, artist, preferLonger, wantDur, fetchRows, excludeId = '') {
  const seen = new Set();
  const pool = [];

  const take = (rows) => {
    for (const r of rows || []) {
      if (!r?.videoId || seen.has(r.videoId)) continue;
      seen.add(r.videoId);
      // The song's own id is its art track: the cover encoded as a still. It is
      // never the answer to "show me the video".
      if (excludeId && r.videoId === excludeId) continue;
      pool.push(r);
    }
  };
  const grab = async (q) => {
    try {
      take(await fetchRows(q));
    } catch {
      // One dead query is not a dead lookup.
    }
  };

  if (preferLonger) {
    // A music video is often not on the first page of the first query, so every
    // variant is asked and the whole pool is scored once. Scoring query by query
    // and keeping the winner is how a 1.9-billion-view official video lost to a
    // longer upload that merely turned up later.
    await Promise.all(queries.slice(0, 2).map(grab));
    for (const q of queries.slice(2)) await grab(q);
    return bestMatch(pool, title, artist, preferLonger, wantDur);
  }

  for (const q of queries) {
    await grab(q);
    const hit = bestMatch(pool, title, artist, preferLonger, wantDur);
    if (hit) return hit;
  }
  return null;
}

export function findMusicVideo(title, artist, excludeId = '', wantDur = 0) {
  if (!String(title || '').trim()) return null;
  return findAcross(
    queryVariants(title, artist, 'official video'),
    title, artist, true, Number(wantDur) || 0, searchVideos, excludeId,
  );
}

// The other direction: a video opened straight from an artist's shelf has no
// song recorded for it, so Audio has to go and find one. The duration is the
// tie-break that picks the album version over a live take or a remix.
export function findSongVersion(title, artist, wantDur = 0) {
  if (!String(title || '').trim()) return null;
  return findAcross(
    queryVariants(title, artist, ''),
    title, artist, false, Number(wantDur) || 0, search,
  );
}

export async function __probeAlbumRows(browseId) {
  const data = await api('browse', { context: context(WEB_REMIX), browseId }, WEB_REMIX);
  const rows = collect(data, 'musicResponsiveListItemRenderer');
  return rows.map((r) => {
    const items = r?.menu?.menuRenderer?.items || [];
    let credits = '';
    for (const it of items) {
      const nav = it.menuNavigationItemRenderer;
      if (!nav) continue;
      const id = nav.navigationEndpoint?.browseEndpoint?.browseId || '';
      if (id.startsWith('MPTC')) { credits = id; break; }
    }
    return { title: textOf(r.flexColumns?.[0]), videoId: r.playlistItemData?.videoId || '', credits };
  });
}

export async function __probeSearch(q) {
  const data = await api('search', { context: context(WEB_REMIX), query: q, params: SONG_FILTER }, WEB_REMIX);
  const rows = collect(data, 'musicResponsiveListItemRenderer');
  return rows.slice(0, 6).map((r) => ({
    c0: textOf(r.flexColumns?.[0]),
    c1: textOf(r.flexColumns?.[1]),
    c2: textOf(r.flexColumns?.[2]),
    runs1: (r.flexColumns?.[1]?.musicResponsiveListItemFlexColumnRenderer?.text?.runs || []).map((x) => x.text),
    thumb: largestThumb(r),
    videoId: r.playlistItemData?.videoId || '',
  }));
}

export async function __probeQueue(playlistId, videoId, params) {
  const out = {};
  const clients = [
    { name: 'ANDROID_MUSIC', version: '7.27.52', id: 21, extra: { androidSdkVersion: 30, osName: 'Android', osVersion: '11' }, ua: 'com.google.android.apps.youtube.music/7.27.52 (Linux; U; Android 11; en_US; Pixel 5; Build/RQ3A.211001.001) gzip' },
    { name: 'IOS', version: '7.27.0', id: 26, extra: { deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '17.5.1.21F90' }, ua: 'com.google.ios.youtube/7.27.0 (iPhone16,2; U; CPU iOS 17_5_1 like Mac OS X;)' },
  ];
  for (const c of clients) {
    try {
      const d = await api('browse', { context: context(c, c.extra), browseId: playlistId }, c, { 'user-agent': c.ua });
      const rows = collect(d, 'musicResponsiveListItemRenderer');
      const kinds = new Set();
      (function walk(o) {
        if (!o || typeof o !== 'object') return;
        if (Array.isArray(o)) { o.forEach(walk); return; }
        for (const k of Object.keys(o)) { if (/Renderer$/.test(k)) kinds.add(k); walk(o[k]); }
      })(d);
      const shelf = collect(d, 'musicShelfRenderer')[0];
      out[c.name] = {
        keys: Object.keys(d).slice(0, 10),
        kinds: [...kinds].slice(0, 30),
        shelfKeys: shelf ? Object.keys(shelf) : [],
        shelfContents: shelf && shelf.contents ? shelf.contents.slice(0, 2) : [],
        raw: c.name === 'ANDROID_MUSIC' ? d : undefined,
        rows: rows.slice(0, 4).map((r) => ({
          c0: textOf(r.flexColumns?.[0]),
          c1: textOf(r.flexColumns?.[1]),
          c2: textOf(r.flexColumns?.[2]),
          thumb: largestThumb(r),
          fixed: textOf(r.fixedColumns?.[0]),
        })),
      };
    } catch (e) { out[c.name] = { error: e.message }; }
  }
  try {
    const body = { context: context(WEB_REMIX), playlistId, videoId, isAudioOnly: true };
    if (params) body.params = params;
    const data = await api('next', body, WEB_REMIX);
    const items = collect(data, 'playlistPanelVideoRenderer');
    out.queue = {
      count: items.length,
      items: items.slice(0, 4).map((it) => ({
        title: textOf(it.title),
        byline: textOf(it.longBylineText),
        runs: (it.longBylineText?.runs || []).map((r) => r.text),
        thumb: largestThumb(it),
        len: textOf(it.lengthText),
        videoId: it.videoId,
      })),
    };
  } catch (e) { out.queue = { error: e.message }; }
  try {
    const vd = await visitorData();
    const pd = await api('player', { context: context(VISIONOS, { visitorData: vd }), videoId, contentCheckOk: true, racyCheckOk: true }, VISIONOS, { 'x-goog-visitor-id': vd });
    const v = pd?.videoDetails || {};
    const mf = pd?.microformat?.playerMicroformatRenderer || {};
    out.player = {
      title: v.title, author: v.author, channelId: v.channelId,
      vdKeys: Object.keys(v),
      mfKeys: Object.keys(mf),
      ownerChannelName: mf.ownerChannelName,
      description: String(v.shortDescription || '').slice(0, 600),
      thumb: (v.thumbnail?.thumbnails || []).slice(-1)[0]?.url,
    };
  } catch (e) { out.player = { error: e.message }; }
  return out;
}

export async function albumPage(browseId) {
  const data = await api('browse', { context: context(WEB_REMIX), browseId }, WEB_REMIX);

  const head = collect(data, 'musicResponsiveHeaderRenderer')[0]
    || collect(data, 'musicDetailHeaderRenderer')[0];

  let tracks = [];
  for (const shelf of collect(data, 'musicShelfRenderer')) {
    const found = extractTracks(shelf);
    if (found.length) { tracks = found; break; }
  }
  if (!tracks.length) tracks = extractTracks(data);

  const title = head ? textOf(head.title) : '';
  // The artist is not in the subtitle ("Album • 2018"): it is the
  // strapline above the title, the same line the page shows as a link.
  const artist = head ? textOf(head.straplineTextOne) : '';
  const thumb = head ? largestThumb(head) : '';

  // The album page's rows carry only the title, the play count and the
  // running time: the artist is the album's, the picture is the cover,
  // and the row has no thumbnail of its own. Filling them here means
  // every client shows a complete track instead of "Unknown artist"
  // and a letter tile.
  tracks = tracks.map((t) => ({
    ...t,
    artist: t.artist || artist,
    album: t.album || title,
    thumb: t.thumb || thumb,
  }));

  return {
    id: browseId,
    title,
    subtitle: head ? textOf(head.subtitle) : '',
    meta: head ? textOf(head.secondSubtitle) : '',
    thumb,
    artist,
    tracks,
  };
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

  // Resolved here rather than in a second call: one player request answers
  // both "what does this sound like" and "is there a picture".
  const vf = ITAG_VIDEO_FIRST
    .map((want) => formats.find((x) => x.itag === want && x.url))
    .find(Boolean);

  const vl = ITAG_VIDEO_LOW
    .map((want) => formats.find((x) => x.itag === want && x.url))
    .find(Boolean);

  const order = preferOpus ? ITAG_OPUS_FIRST : ITAG_AAC_FIRST;
  for (const want of order) {
    const f = formats.find((x) => x.itag === want && x.url);
    if (!f) continue;
    return {
      url: f.url,
      itag: want,
      mime: String(f.mimeType || 'audio/webm').split(';')[0],
      videoUrl: vf ? vf.url : '',
      videoItag: vf ? vf.itag : 0,
      videoMime: vf ? String(vf.mimeType || 'video/mp4').split(';')[0] : '',
      videoLowUrl: vl ? vl.url : '',
      videoLowItag: vl ? vl.itag : 0,
      videoLowMime: vl ? String(vl.mimeType || 'video/mp4').split(';')[0] : '',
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
