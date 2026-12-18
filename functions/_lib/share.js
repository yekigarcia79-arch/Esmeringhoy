/**
 * One track, by id, for a link somebody pasted somewhere else.
 *
 * A share URL is the only thing the recipient has, so the page behind it has
 * to answer without a session: title, artist and a picture, from the same
 * innertube call the player already makes. Cached for a day per id — the
 * answer for one video never changes.
 */
import { player } from './innertube.js';
import { readCache, writeCache } from './db.js';

const ID = /^[A-Za-z0-9_-]{11}$/;

export const isTrackId = (id) => ID.test(String(id || ''));

export const thumbFor = (videoId) => `https://i.ytimg.com/vi/${videoId}/maxresdefault.jpg`;

export async function sharedTrack(env, videoId) {
  if (!isTrackId(videoId)) return null;

  const cached = await readCache(env, `share:${videoId}`).catch(() => null);
  if (cached?.value?.title) return cached.value;

  const info = await player(videoId).catch(() => null);
  if (!info || info.error || !info.title) return null;

  const track = {
    videoId,
    title: String(info.title),
    artist: String(info.author || ''),
    duration: Number(info.durationSec || 0),
    thumb: thumbFor(videoId),
  };
  await writeCache(env, `share:${videoId}`, track, Math.floor(Date.now() / 1000) + 86400).catch(() => {});
  return track;
}
