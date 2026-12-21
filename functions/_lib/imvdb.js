// IMVDb is a catalogue of music videos: every entry is a video, with the
// artist, the song and the upload it lives on. YouTube search only guesses —
// it ranks lyric re-uploads and covers above the real thing — so the video is
// looked up here first, and search is only the fallback.
//
// The public site is plain HTML and needs no key: /search?search_term= lists
// /video/<artist>/<title> pages, and each of those embeds the YouTube id.

const BASE = 'https://imvdb.com';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const norm = (s) =>
  String(s || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const ENTITIES = { amp: '&', apos: "'", quot: '"', nbsp: ' ', lt: '<', gt: '>', '#39': "'" };

function text(html) {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#?\w+);/g, (m, e) => ENTITIES[e] ?? m)
    .replace(/\s+/g, ' ')
    .trim();
}

async function page(url) {
  const res = await fetch(url, {
    headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) return '';
  return res.text();
}

// The same video is listed twice — once as the top result, once in the grid —
// with the same href, so the href is the key. The year is not part of the name.
export function parseSearch(html) {
  const out = [];
  const seen = new Set();
  const re = /<a class="sr(?:Top|Video)" href="(https:\/\/imvdb\.com\/video\/[^"]+)">([\s\S]*?)<\/a>/g;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const url = m[1];
    if (seen.has(url)) continue;
    seen.add(url);
    const body = m[2];
    const title = text((body.match(/class="sr(?:Top)?Title"[^>]*>([\s\S]*?)<\/strong>/) || [])[1] || '')
      .replace(/\s*\(\d{4}\)\s*$/, '');
    const artist = text((body.match(/class="sr(?:Top)?Sub"[^>]*>([\s\S]*?)<\/span>/) || [])[1] || '');
    out.push({ url, title, artist });
  }
  return out;
}

// The song's own name has to be the entry's name — "Out of Time" is not
// "Time" — and the artist breaks the tie between two artists who share a
// title. The title is worth ten times the artist so a wrong name can never be
// rescued by a right artist.
export function scoreResult(result, title, artist) {
  const wantTitle = norm(title);
  const wantArtist = norm(artist);
  const gotTitle = norm(result?.title);
  const gotArtist = norm(result?.artist);
  if (!wantTitle || !gotTitle) return 0;

  let t = 0;
  if (gotTitle === wantTitle) t = 3;
  else if (gotTitle.startsWith(wantTitle) || gotTitle.endsWith(wantTitle)) t = 2;
  else if (gotTitle.includes(wantTitle)) t = 1;

  let a = 0;
  if (wantArtist && gotArtist) {
    if (gotArtist === wantArtist) a = 2;
    else if (gotArtist.includes(wantArtist) || wantArtist.includes(gotArtist)) a = 1;
  }
  return t * 10 + a;
}

// The page carries the upload in three places; any of them is the id.
export function youTubeId(html) {
  const m = String(html || '').match(/(?:youtube\.com\/(?:v\/|embed\/|watch\?v=)|youtu\.be\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : '';
}

// IMVDb numbers alternate versions "/2", "/3"; the unnumbered page is the
// song's main video, so it wins a tie.
const canonical = (url) => (/\/\d+$/.test(String(url || '')) ? 0 : 1);

export function pickBest(results, title, artist) {
  let best = null;
  let bestScore = 0;
  let bestCanon = -1;
  for (const r of results) {
    const s = scoreResult(r, title, artist);
    const c = canonical(r.url);
    if (s > bestScore || (s === bestScore && c > bestCanon)) {
      best = r;
      bestScore = s;
      bestCanon = c;
    }
  }
  // A title that only shares a word is not the song.
  return bestScore >= 20 ? best : null;
}

export async function findOnImvdb(title, artist) {
  const q = `${String(title || '').trim()} ${String(artist || '').trim()}`.trim();
  if (!q) return null;

  let results = [];
  try {
    results = parseSearch(await page(`${BASE}/search?search_term=${encodeURIComponent(q)}`));
  } catch {
    return null;
  }

  const best = pickBest(results, title, artist);
  if (!best) return null;

  let html = '';
  try {
    html = await page(best.url);
  } catch {
    return null;
  }
  const videoId = youTubeId(html);
  if (!videoId) return null;

  return { videoId, title: best.title, artist: best.artist, url: best.url };
}
