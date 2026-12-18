// Spotify playlist import without the Web API.
//
// Spotify closed its Web API to new apps, so there is no official way to
// read a playlist without Extended Access. The public embed page
// (open.spotify.com/embed/playlist/{id}) needs no login and carries the
// full track list in its __NEXT_DATA__ JSON state. This is unofficial and
// could break if Spotify changes the page — the exported-CSV import stays
// as the fallback.
//
// Only genuinely readable data is used: title, artist (subtitle) and
// duration. Matching those rows to playable tracks happens in /import/match.

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function spotifyEntityId(url) {
  const raw = String(url || '').trim();
  if (!raw) return null;

  const uri = /^spotify:(playlist|album):([A-Za-z0-9]{22})$/.exec(raw);
  if (uri) return { type: uri[1], id: uri[2] };

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== 'open.spotify.com' && host !== 'embed.spotify.com') return null;
  const m = /^\/(playlist|album)\/([A-Za-z0-9]{22})/.exec(parsed.pathname);
  if (!m) return null;
  return { type: m[1], id: m[2] };
}

// Parse the __NEXT_DATA__ JSON out of an embed page.
export function parseSpotifyEmbed(html) {
  const text = String(html || '');
  const marker = text.indexOf('__NEXT_DATA__');
  if (marker < 0) throw new Error('could not read that playlist page');
  const open = text.indexOf('>', marker);
  const close = text.indexOf('</script>', open);
  if (open < 0 || close < 0) throw new Error('could not read that playlist page');

  let data;
  try {
    data = JSON.parse(text.slice(open + 1, close));
  } catch {
    throw new Error('could not read that playlist page');
  }

  const entity = data?.props?.pageProps?.state?.data?.entity;
  const list = Array.isArray(entity?.trackList) ? entity.trackList : null;
  if (!list) throw new Error('could not read that playlist page');

  const seen = new Set();
  const rows = [];
  for (const t of list) {
    const title = String(t?.title || '').trim();
    if (!title) continue;
    const artist = String(t?.subtitle || '').trim();
    const key = `${title.toLowerCase()}|${artist.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({
      title,
      artist,
      album: '',
      dur: Math.max(0, Math.round(Number(t?.duration || 0) / 1000)),
    });
    if (rows.length >= 500) break;
  }
  if (!rows.length) throw new Error('no tracks found in that playlist');

  // The playlist's own picture, so an import looks like the thing it came
  // from instead of a generic list icon. Spotify nests it two different ways
  // depending on which page shape the embed served.
  const cover = String(
    entity?.coverArt?.sources?.[0]?.url ||
      entity?.visualIdentity?.image?.[0]?.url ||
      entity?.images?.[0]?.url ||
      '',
  ).trim();

  return {
    name: String(entity?.title || entity?.name || 'From Spotify').trim().slice(0, 60) || 'From Spotify',
    rows,
    cover: /^https:\/\//.test(cover) ? cover.slice(0, 500) : '',
  };
}

export async function fetchSpotifyPlaylist(url, fetchImpl = fetch) {
  const entity = spotifyEntityId(url);
  if (!entity) throw new Error('paste a Spotify playlist or album link');

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15000);
  let res;
  try {
    res = await fetchImpl(`https://open.spotify.com/embed/${entity.type}/${entity.id}`, {
      headers: { 'user-agent': UA },
      redirect: 'follow',
      signal: controller.signal,
    });
  } catch (e) {
    throw new Error(`could not reach Spotify (${e?.name === 'AbortError' ? 'timed out' : 'network error'})`);
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 404) throw new Error('that playlist was not found (it may be private)');
  if (!res.ok) throw new Error(`Spotify answered HTTP ${res.status}`);
  const html = await res.text();
  return parseSpotifyEmbed(html);
}
