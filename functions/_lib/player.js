// One player per account, built fresh from its stored document on every request.
//
// This is the JS port of the controller half of music_core.h: queue, playlist
// mode, the next-track cascade, shuffle/repeat, taste profile and the mix
// builder.
//
// The difference from a long-running server: Workers have no memory between
// requests, so there is no singleton and no debounced save. Each command loads
// the document, mutates it, and the caller writes it back. Work that outlives
// the response (radio, mix building) is tracked in `pending()` so the caller can
// hand it to waitUntil and save once it settles.

import * as core from './core.js';
import * as it from './innertube.js';
import { DEFAULT_ORDER, SOURCES, sanitizeSources } from './lyrics.js';

export const REPEAT_OFF = 0;
export const REPEAT_ALL = 1;
export const REPEAT_ONE = 2;

function freshState() {
  return {
    // Monotonic revision. The client polls while commands are in flight, so a
    // poll that started before a command can return an older snapshot and
    // overwrite the newer one. Every snapshot carries this number and the
    // client ignores anything older than what it already has.
    rev: 0,
    view: 'home',
    status: 'Ready',
    transport: 'idle',
    shuffle: false,
    repeat: REPEAT_OFF,
    volume: 0.7,

    results: [],
    queue: [],
    history: [],
    current: null,
    hasCurrent: false,

    playlists: [],
    selectedArtists: [],

    mix: [],
    mixArtists: [],
    mixLoading: false,
    mixStartedAt: 0,

    homePicks: [],
    homePicksSource: 0,

    lyricOffsets: {},
    // Ordered lyrics providers. Whatever order this holds is the order the
    // chain tries, so the picker is the setting.
    lyricSources: DEFAULT_ORDER.slice(),
    taste: {},
    playlistCtx: { active: false, id: '', index: 0, shuffleLeft: [], shufflePassLive: false },

    searchBusy: false,
    radioBusy: false,
    artistGate: true,
    gateSkipped: false,

    error: '',
  };
}

const validTrack = (t) =>
  t && typeof t === 'object' && typeof t.videoId === 'string' && t.videoId.length > 0;

const validPlaylist = (p) =>
  p && typeof p === 'object' && typeof p.id === 'string' && p.id.length > 0 && Array.isArray(p.tracks);

export function createPlayer({ initial, trending = [], regionName = 'Worldwide' }) {
  const S = freshState();

  // Async work started by a command that must finish after the response.
  const inflight = new Set();
  let autoplayArmed = false;

  function background(promise) {
    const p = promise.catch(() => {}).finally(() => inflight.delete(p));
    inflight.add(p);
    return p;
  }

  function pending() {
    return Promise.allSettled([...inflight]);
  }

  function hydrate(blob) {
    if (!blob || typeof blob !== 'object') {
      S.artistGate = true;
      return;
    }
    if (Number.isFinite(blob.volume)) S.volume = Math.min(1, Math.max(0, blob.volume));
    if (Number.isFinite(blob.rev)) S.rev = blob.rev;
    if (['idle', 'loading', 'playing', 'paused'].includes(blob.transport)) S.transport = blob.transport;
    S.shuffle = !!blob.shuffle;
    if ([0, 1, 2].includes(blob.repeat)) S.repeat = blob.repeat;
    if (Array.isArray(blob.queue)) S.queue = blob.queue.filter(validTrack).slice(0, 200);
    if (Array.isArray(blob.history)) S.history = blob.history.filter(validTrack).slice(-100);
    if (Array.isArray(blob.artists)) S.selectedArtists = blob.artists.filter((x) => typeof x === 'string').slice(0, 40);
    if (Array.isArray(blob.playlists)) S.playlists = blob.playlists.filter(validPlaylist).slice(0, 200);
    if (blob.lyricOffsets && typeof blob.lyricOffsets === 'object') S.lyricOffsets = blob.lyricOffsets;
    if (Array.isArray(blob.lyricSources)) S.lyricSources = sanitizeSources(blob.lyricSources);
    if (blob.taste && typeof blob.taste === 'object') S.taste = blob.taste;
    S.gateSkipped = !!blob.gateSkipped;
    if (blob.playlistCtx && typeof blob.playlistCtx === 'object') {
      const cx = blob.playlistCtx;
      S.playlistCtx = {
        active: !!cx.active,
        id: typeof cx.id === 'string' ? cx.id : '',
        index: Number(cx.index) || 0,
        shuffleLeft: Array.isArray(cx.shuffleLeft) ? cx.shuffleLeft.filter((n) => Number.isInteger(n)) : [],
        shufflePassLive: !!cx.shufflePassLive,
      };
    }

    // UI state that must survive between requests, because each request builds
    // a fresh player from this document.
    if (typeof blob.view === 'string') S.view = blob.view;
    if (typeof blob.status === 'string') S.status = blob.status;
    if (Array.isArray(blob.results)) S.results = blob.results.filter(validTrack);
    if (Array.isArray(blob.mix)) S.mix = blob.mix.filter(validTrack);
    if (Array.isArray(blob.mixArtists)) S.mixArtists = blob.mixArtists.filter((x) => typeof x === 'string');
    if (Array.isArray(blob.homePicks)) S.homePicks = blob.homePicks.filter(validTrack);
    if (Number.isFinite(blob.homePicksSource)) S.homePicksSource = blob.homePicksSource;

    // A build that died with its isolate would otherwise leave the UI showing
    // "building…" forever.
    if (blob.mixLoading) {
      const started = Number(blob.mixStartedAt || 0);
      S.mixLoading = started > 0 && Date.now() - started < 120000;
    }

    if (blob.current && validTrack(blob.current)) {
      S.current = blob.current;
      S.hasCurrent = true;
      if (!S.status || S.status === 'Ready') S.status = `Restored ${S.queue.length} queued`;
    }

    // The picker's open/closed state must be PERSISTED, not derived from the
    // selection count: deriving it meant picking one artist closed the gate on
    // the next poll, making multi-select impossible. Older documents without
    // the field fall back to the old rule.
    if (typeof blob.artistGate === 'boolean') S.artistGate = blob.artistGate;
    else S.artistGate = S.selectedArtists.length === 0 && !S.gateSkipped;
  }

  hydrate(initial);

  function serialize() {
    // Everything the UI renders has to survive the round trip: the next request
    // builds a brand-new player from this document, so anything omitted here is
    // silently lost between polls.
    return {
      rev: S.rev,
      volume: S.volume,
      // `transport` is the user's INTENT and has to survive the round trip.
      // Omitting it meant every poll reported "idle" and the client paused
      // playback 1.5 s after it started.
      transport: S.transport,
      shuffle: S.shuffle,
      repeat: S.repeat,
      current: S.current,
      hasCurrent: S.hasCurrent,
      queue: S.queue.slice(0, 200),
      history: S.history.slice(-100),
      artists: S.selectedArtists,
      playlists: S.playlists,
      lyricOffsets: S.lyricOffsets,
      lyricSources: S.lyricSources,
      taste: S.taste,
      gateSkipped: S.gateSkipped,
      artistGate: S.artistGate,
      // Playlist mode has to survive too: without it, "next" inside a playlist
      // falls through to the radio queue on the very next request.
      playlistCtx: S.playlistCtx,
      view: S.view,
      status: S.status,
      results: S.results.slice(0, 100),
      mix: S.mix.slice(0, 200),
      mixArtists: S.mixArtists,
      mixLoading: S.mixLoading,
      mixStartedAt: S.mixStartedAt,
      homePicks: S.homePicks.slice(0, 60),
      homePicksSource: S.homePicksSource,
    };
  }

  // ---- snapshot -----------------------------------------------------------

  function lightPlaylist(p) {
    let duration = 0;
    for (const t of p.tracks) duration += t.durationSec || 0;
    return {
      id: p.id,
      name: p.name,
      createdAt: p.createdAt,
      count: p.tracks.length,
      duration,
      thumbs: p.tracks.slice(0, 4).map((t) => t.thumb || ''),
    };
  }

  function snapshot() {
    const jump = [];
    for (let i = S.history.length - 1; i >= 0 && jump.length < 6; i--) {
      const t = S.history[i];
      if (!jump.some((j) => j.videoId === t.videoId)) jump.push(t);
    }

    return {
      rev: S.rev,
      view: S.view,
      status: S.status,
      transport: S.transport,
      shuffle: S.shuffle,
      repeat: S.repeat,
      volume: Math.round(S.volume * 100),
      busy: S.searchBusy || S.radioBusy || S.mixLoading,
      hasCurrent: S.hasCurrent,
      current: S.current,
      // Only the list the current view actually renders is sent. A poll on Home
      // is ~4 KB instead of ~34 KB, and the command that changes the view
      // already carries its list, so switching is still instant.
      results: S.view === 'search' ? S.results : [],
      queue: S.view === 'queue' ? S.queue : [],
      queueCount: S.queue.length,
      // The next track, when it is knowable without side effects. The client
      // warms its signed URL while this one plays; a cold resolve is ~800 ms,
      // which is exactly the gap you hear between tracks. Left null when a
      // playlist or shuffle decides it, because then the guess would be wrong.
      nextId: !S.playlistCtx.active && !S.shuffle && S.queue.length ? S.queue[0].videoId : null,
      mix: S.view === 'mix' ? S.mix : [],
      playlists: S.playlists.map(lightPlaylist),
      // The catalogue (artist list, home feed) is NOT here on purpose - it is
      // ~40 KB and barely changes. The client fetches /api/catalog once.
      jump,
      picks: S.homePicks.slice(0, 6),
      countryName: regionName,
      selectedArtists: S.selectedArtists,
      artistsLoading: false,
      mixLoading: S.mixLoading,
      mixCount: S.mix.length,
      perArtist: core.tracksPerArtist(S.selectedArtists.length),
      mixTotal: core.mixTotalEstimate(S.selectedArtists.length),
      artistGate: S.artistGate,
      lyrics: null, // filled in by the router from the lyric cache
      lyricsPending: false,
      lyOffset: S.hasCurrent ? S.lyricOffsets[S.current.videoId] || 0 : 0,
      lyricSources: S.lyricSources,
      lyricSourceMeta: SOURCES,
      gain: 1,
      error: S.error,
    };
  }

  function fullPlaylist(id) {
    const p = S.playlists.find((x) => x.id === id);
    if (!p) return null;
    return { ...lightPlaylist(p), tracks: p.tracks };
  }

  // ---- taste --------------------------------------------------------------

  function tasteRecord(artist, fraction) {
    if (!artist) return;
    let delta;
    if (fraction >= 0.7) delta = 0.05;
    else if (fraction < 0.25) delta = -0.1;
    else delta = 0.01;
    S.taste[artist] = Math.max(-1, Math.min(1, Number(S.taste[artist] || 0) + delta));
  }

  function buildHomePicks() {
    const pool = S.mix.length ? S.mix : trending;
    if (!pool.length) return;
    const scored = pool.map((t, i) => ({
      score: Number(S.taste[t.artist] || 0) + Math.random() * 0.06,
      i,
    }));
    scored.sort((a, b) => b.score - a.score);
    S.homePicks = scored.map((s) => pool[s.i]);
    S.homePicksSource = pool.length;
  }

  // ---- playlist mode ------------------------------------------------------

  function clearPlaylistMode() {
    S.playlistCtx = { active: false, id: '', index: 0, shuffleLeft: [], shufflePassLive: false };
  }

  const findPlaylist = (id) => S.playlists.find((p) => p.id === id) || null;

  function peekPlaylistNext(advance = true) {
    const cx = S.playlistCtx;
    if (!cx.active) return null;

    const p = findPlaylist(cx.id);
    if (!p || !p.tracks.length) {
      if (advance) clearPlaylistMode();
      return null;
    }

    const n = p.tracks.length;
    let idx = cx.index < n ? cx.index : n - 1;

    if (S.shuffle && n > 1) {
      if (!cx.shufflePassLive) {
        cx.shuffleLeft = core.dealPass(n, idx);
        cx.shufflePassLive = true;
      }
      for (;;) {
        while (cx.shuffleLeft.length) {
          const last = cx.shuffleLeft[cx.shuffleLeft.length - 1];
          if (last >= n || last === idx) cx.shuffleLeft.pop();
          else break;
        }
        if (cx.shuffleLeft.length) break;
        cx.shufflePassLive = false;
        if (S.repeat === REPEAT_ALL) {
          cx.shuffleLeft = core.dealPass(n, idx);
          cx.shufflePassLive = true;
          continue;
        }
        if (advance) clearPlaylistMode();
        return null;
      }
      idx = cx.shuffleLeft.pop();
    } else if (idx + 1 < n) {
      idx = idx + 1;
    } else if (S.repeat === REPEAT_ALL) {
      idx = 0;
    } else {
      if (advance) clearPlaylistMode();
      return null;
    }

    const track = p.tracks[idx];
    if (!track) {
      if (advance) clearPlaylistMode();
      return null;
    }
    if (advance) {
      cx.index = idx;
      // Seed radio when this draw leaves nothing after it (the sequential last
      // entry, or a shuffle draw that emptied the pass), so the fall-through at
      // the end lands on music instead of silence. Only when the queue is
      // already empty - stale leftovers are used as-is.
      const passDone = S.shuffle && n > 1 ? cx.shuffleLeft.length === 0 : idx === n - 1;
      if (!S.queue.length && passDone) background(startRadio(track));
    }
    return { track };
  }

  // ---- playback -----------------------------------------------------------

  function play(track, { pushHistory = true, keepPlaylist = false } = {}) {
    if (!validTrack(track)) return false;
    if (!keepPlaylist) clearPlaylistMode();

    if (pushHistory && S.hasCurrent && S.current.videoId !== track.videoId) {
      S.history.push(S.current);
      if (S.history.length > 100) S.history.shift();
    }

    S.current = { ...track };
    S.hasCurrent = true;
    S.transport = 'loading';
    S.status = `Loading ${track.title || 'track'}…`;
    S.error = '';
    autoplayArmed = false;
    return true;
  }

  function playFromUI(track) {
    if (!play(track)) return false;
    background(startRadio(track));
    return true;
  }

  function next({ naturalEnd = false, pos = 0, dur = 0 } = {}) {
    // Score the outgoing track before `current` is replaced. A Next pressed ten
    // seconds in is a skip signal and is only observable here. Like the C++
    // player: a natural end is a full play, an explicit skip only scores when
    // playback was actually running and the position is known.
    if (S.hasCurrent && S.current) {
      if (naturalEnd) {
        tasteRecord(S.current.artist, 1);
      } else if (S.transport === 'playing' && dur > 1) {
        tasteRecord(S.current.artist, Math.min(1, pos / dur));
      }
    }
    const ended = S.hasCurrent ? { ...S.current } : null;

    const pl = peekPlaylistNext(true);
    if (pl) {
      play(pl.track, { keepPlaylist: true });
      return;
    }

    if (S.queue.length) {
      let idx = 0;
      if (S.shuffle && S.queue.length > 1) idx = Math.floor(Math.random() * S.queue.length);
      const [t] = S.queue.splice(idx, 1);
      play(t);
      return;
    }

    if (S.repeat === REPEAT_ALL && S.history.length) {
      S.queue = S.history.slice();
      if (S.shuffle) {
        for (let i = S.queue.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [S.queue[i], S.queue[j]] = [S.queue[j], S.queue[i]];
        }
      }
      play(S.queue.shift());
      return;
    }

    if (ended?.videoId) {
      S.transport = 'loading';
      S.status = 'Finding more music…';
      autoplayArmed = true;
      background(startRadio(ended, { autoplay: true }));
      return;
    }

    S.transport = 'idle';
    S.status = 'Queue empty';
  }

  function previous() {
    const cx = S.playlistCtx;
    if (cx.active) {
      const p = findPlaylist(cx.id);
      if (p && p.tracks.length) {
        const idx = cx.index < p.tracks.length ? cx.index : p.tracks.length - 1;
        const pi = idx > 0 ? idx - 1 : 0;
        const t = p.tracks[pi];
        if (validTrack(t)) {
          cx.index = pi;
          play(t, { keepPlaylist: true, pushHistory: false });
          return;
        }
      }
      clearPlaylistMode();
    }

    if (S.history.length) {
      play(S.history.pop(), { pushHistory: false });
      return;
    }
    S.status = 'No previous track';
  }

  function togglePlay() {
    // The button now reads "pause" as soon as a load starts, so pressing it
    // mid-load has to actually cancel rather than re-issue the load.
    if (S.transport === 'playing' || S.transport === 'loading') S.transport = 'paused';
    else if (S.transport === 'paused') S.transport = 'playing';
    else if (S.hasCurrent) S.transport = 'loading';
  }

  // ---- queue --------------------------------------------------------------

  function queueAppend(t) {
    if (!validTrack(t)) return;
    S.queue.push(t);
    S.status = 'Queued';
  }

  function queuePlayNext(t) {
    if (!validTrack(t)) return;
    S.queue.unshift(t);
    S.status = 'Up next';
  }

  function queueRemoveAt(index) {
    if (index >= 0 && index < S.queue.length) S.queue.splice(index, 1);
  }

  function queueMove(index, delta) {
    const to = index + delta;
    if (index < 0 || index >= S.queue.length || to < 0 || to >= S.queue.length) return;
    [S.queue[index], S.queue[to]] = [S.queue[to], S.queue[index]];
  }

  function queueClear() {
    S.queue = [];
  }

  function queuePlayAt(index) {
    if (index < 0 || index >= S.queue.length) return;
    const [t] = S.queue.splice(index, 1);
    play(t);
  }

  // ---- radio --------------------------------------------------------------

  // Queue fill after a play: YouTube radio (similar tone) first, the selected
  // artist mix as fallback. Mirrors MusicStartRadioAsync.
  async function startRadio(seed, { autoplay = false } = {}) {
    if (S.radioBusy || !seed?.videoId) return;
    S.radioBusy = true;

    try {
      let up = [];
      try {
        up = await it.radio(seed.videoId);
      } catch {
        up = [];
      }

      // Radio failed (offline / no personalisation): queue the user's own mix
      // instead. Same artist first, then the rest, cap 50, never the seed.
      if (!up.length) {
        const pool = S.mix.length ? S.mix : trending;
        for (const t of pool) {
          if (t.videoId === seed.videoId) continue;
          if (seed.artist && t.artist === seed.artist) up.push(t);
        }
        for (const t of pool) {
          if (up.length >= 50) break;
          if (t.videoId === seed.videoId) continue;
          if (up.some((e) => e.videoId === t.videoId)) continue;
          up.push(t);
        }
      }

      // Radio echoes the seed and repeats entries; the queue must never show
      // the playing track or the same song twice. SameSong, not just videoId:
      // separate uploads of one recording share art and titles.
      const clean = [];
      for (const t of up) {
        if (!validTrack(t) || t.videoId === seed.videoId) continue;
        if (clean.some((e) => core.sameSong(e, t))) continue;
        clean.push(t);
      }

      // Autoplay was armed but the user queued tracks while radio was still
      // fetching: keep theirs first and append radio behind. Otherwise radio
      // REPLACES the queue - that is what the C++ player does, and it is why
      // playing a track after building a queue starts a fresh station.
      const merge = autoplay && autoplayArmed && S.queue.length > 0;
      if (merge) {
        for (const t of clean) {
          if (S.queue.some((e) => core.sameSong(e, t))) continue;
          S.queue.push(t);
        }
      } else {
        S.queue = clean;
      }
      S.status = S.queue.length ? `Queue: ${S.queue.length} tracks` : 'Queue empty';

      // Autoplay Landing: play the first result, unless the user has started
      // something of their own in the meantime.
      if (autoplay && autoplayArmed) {
        autoplayArmed = false;
        const first = S.queue.shift();
        if (first) {
          play(first);
          return;
        }
        S.transport = 'idle';
        S.status = 'Queue empty';
      }
    } finally {
      S.radioBusy = false;
    }
  }

  // ---- playlists ----------------------------------------------------------

  function playlistCreate(rawName) {
    const base = core.cleanPlaylistName(rawName);
    let name = base;
    for (let n = 2; ; n++) {
      if (!S.playlists.some((p) => p.name === name)) break;
      name = `${base} (${n})`;
      if (name.length > 64) { name = name.slice(0, 64); break; }
    }
    const p = { id: core.newPlaylistId(), name, createdAt: Math.floor(Date.now() / 1000), tracks: [] };
    S.playlists.push(p);
    S.status = 'Playlist created';
    return p.id;
  }

  function playlistDelete(id) {
    const i = S.playlists.findIndex((p) => p.id === id);
    if (i < 0) return false;
    S.playlists.splice(i, 1);
    if (S.playlistCtx.id === id) clearPlaylistMode();
    S.status = 'Playlist deleted';
    return true;
  }

  function playlistRename(id, rawName) {
    const p = findPlaylist(id);
    if (!p) return false;
    p.name = core.cleanPlaylistName(rawName);
    S.status = 'Playlist renamed';
    return true;
  }

  function playlistAdd(id, track) {
    const p = findPlaylist(id);
    if (!p || !validTrack(track)) return false;
    if (p.tracks.length >= 1000) return false;
    if (p.tracks.some((t) => t.videoId === track.videoId)) return true;
    p.tracks.push(track);
    S.status = 'Added to playlist';
    return true;
  }

  function playlistRemoveAt(id, index) {
    const p = findPlaylist(id);
    if (!p || index < 0 || index >= p.tracks.length) return false;
    p.tracks.splice(index, 1);
    return true;
  }

  function playlistMove(id, index, delta) {
    const p = findPlaylist(id);
    if (!p) return false;
    const to = index + delta;
    if (index < 0 || index >= p.tracks.length || to < 0 || to >= p.tracks.length) return false;
    [p.tracks[index], p.tracks[to]] = [p.tracks[to], p.tracks[index]];
    return true;
  }

  function playlistStart(id, index) {
    const p = findPlaylist(id);
    if (!p || index < 0 || index >= p.tracks.length) return false;
    const t = p.tracks[index];
    if (!validTrack(t)) return false;
    S.playlistCtx = { active: true, id, index, shuffleLeft: [], shufflePassLive: false };
    // Starting directly on the last entry seeds radio, so the fall-through when
    // it ends lands on music instead of silence.
    const seed = S.queue.length === 0 && index === p.tracks.length - 1;
    play(t, { keepPlaylist: true });
    if (seed) background(startRadio(t));
    return true;
  }

  // ---- mix ----------------------------------------------------------------

  async function mapLimit(items, limit, fn) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      for (;;) {
        const i = cursor++;
        if (i >= items.length) return;
        await fn(items[i], i);
      }
    });
    await Promise.all(workers);
  }

  async function buildMix(names = S.selectedArtists) {
    if (S.mixLoading) return;
    S.mixArtists = names.slice();
    S.mix = [];
    S.mixLoading = names.length > 0;
    S.mixStartedAt = Date.now();

    if (!names.length) {
      S.status = 'Pick at least one artist';
      return;
    }

    const per = core.tracksPerArtist(names.length);
    S.status = 'Building your mix…';

    const perArtist = names.map(() => []);
    let done = 0;

    await mapLimit(names, 5, async (name, i) => {
      try {
        perArtist[i] = (await it.search(name)).slice(0, per);
      } catch {
        perArtist[i] = [];
      }
      done++;
      S.mix = core.interleave(perArtist);
      S.status = `Building your mix… ${done}/${names.length}`;
    });

    S.mix = core.interleave(perArtist);
    S.mixLoading = false;
    S.mixStartedAt = 0;
    S.status = `${S.mix.length} tracks, alternating ${names.length} artists`;
    buildHomePicks();
  }

  function toggleArtist(name) {
    if (!name) return false;
    const i = S.selectedArtists.indexOf(name);
    if (i >= 0) {
      S.selectedArtists.splice(i, 1);
      return false;
    }
    S.selectedArtists.push(name);
    return true;
  }

  // Rebuild costs one search per artist, so a selection that already produced
  // the mix in memory reuses it. `force` is the explicit Rebuild button, which
  // must always actually rebuild.
  function confirmArtists(force = false) {
    const fresh = !force &&
      S.mix.length > 0 &&
      S.mixArtists.length === S.selectedArtists.length &&
      S.mixArtists.every((a, i) => a === S.selectedArtists[i]);
    S.artistGate = false;
    S.view = 'mix';
    if (!fresh) background(buildMix(S.selectedArtists));
  }

  function setLyricOffset(sec) {
    if (!S.hasCurrent) return;
    const v = Math.max(-60, Math.min(60, Number(sec) || 0));
    const snapped = Math.abs(v) < 0.05 ? 0 : v;
    if (snapped === 0) delete S.lyricOffsets[S.current.videoId];
    else S.lyricOffsets[S.current.videoId] = snapped;
  }

  // ---- dispatch -----------------------------------------------------------

  async function dispatch(msg) {
    const cmd = String(msg?.cmd || '');

    switch (cmd) {
      case 'back':
        S.view = 'home';
        break;
      case 'setView':
        if (['home', 'mix', 'playlists', 'queue', 'lyrics', 'now', 'search'].includes(msg.view)) {
          S.view = msg.view;
        }
        break;

      case 'search': {
        const q = String(msg.q || '').trim();
        if (!q) break;
        if (S.searchBusy) { S.status = 'Busy — try again in a sec'; break; }
        S.searchBusy = true;
        S.status = 'Searching…';
        S.view = 'search';
        try {
          const found = await it.search(q);
          S.results = found;
          S.status = found.length ? `${found.length} results` : `No results for “${q}”`;
        } catch (e) {
          S.status = 'Search failed';
          S.error = e.message;
        } finally {
          S.searchBusy = false;
        }
        break;
      }

      case 'play': playFromUI(msg.track); break;
      case 'queuePlayAt': queuePlayAt(Number(msg.index) || 0); break;
      case 'queueAppend': queueAppend(msg.track); break;
      case 'queueNext': queuePlayNext(msg.track); break;
      case 'queueRemove': queueRemoveAt(Number(msg.index) || 0); break;
      case 'queueMove': queueMove(Number(msg.index) || 0, Number(msg.delta) || 0); break;
      case 'queueClear': queueClear(); break;

      case 'next': next({ pos: Number(msg.pos) || 0, dur: Number(msg.dur) || 0 }); break;
      case 'ended':
        if (S.repeat === REPEAT_ONE && S.hasCurrent) {
          play(S.current, { pushHistory: false, keepPlaylist: S.playlistCtx.active });
        } else {
          next({ naturalEnd: true });
        }
        break;
      case 'prev': previous(); break;
      case 'togglePlay': togglePlay(); break;
      case 'transport':
        if (['idle', 'loading', 'playing', 'paused'].includes(msg.state)) S.transport = msg.state;
        break;
      case 'volume':
        S.volume = Math.min(1, Math.max(0, (Number(msg.pct) || 0) / 100));
        break;

      case 'shuffle':
        S.shuffle = !S.shuffle;
        S.status = S.shuffle ? 'Shuffle on' : 'Shuffle off';
        break;
      case 'repeat':
        S.repeat = (S.repeat + 1) % 3;
        S.status = ['Repeat off', 'Repeat all', 'Repeat one'][S.repeat];
        break;

      case 'toggleArtist': toggleArtist(String(msg.name || '')); break;
      case 'clearArtists': S.selectedArtists = []; break;
      case 'buildMix':
        S.artistGate = false;
        confirmArtists(Boolean(msg.force));
        break;
      case 'skipGate':
        S.gateSkipped = true;
        S.artistGate = false;
        S.view = 'home';
        break;
      case 'changeArtists': S.artistGate = true; break;

      case 'playlistCreate': playlistCreate(String(msg.name || '')); break;
      case 'playlistDelete': playlistDelete(String(msg.id || '')); break;
      case 'playlistRename': playlistRename(String(msg.id || ''), String(msg.name || '')); break;
      case 'playlistAdd': {
        let id = String(msg.id || '');
        if (!id && msg.newName) id = playlistCreate(String(msg.newName));
        if (id) playlistAdd(id, msg.track);
        break;
      }
      case 'playlistRemove': playlistRemoveAt(String(msg.id || ''), Number(msg.index) || 0); break;
      case 'playlistMove': playlistMove(String(msg.id || ''), Number(msg.index) || 0, Number(msg.delta) || 0); break;
      case 'playlistPlay': playlistStart(String(msg.id || ''), Number(msg.index) || 0); break;

      case 'lyricsOffset': setLyricOffset(Number(msg.sec) || 0); break;
      case 'setLyricSources':
        S.lyricSources = sanitizeSources(msg.sources);
        S.status = `Lyrics: ${S.lyricSources.length} source${S.lyricSources.length === 1 ? '' : 's'}`;
        // The cached result came from the previous set; drop the per-track
        // skips so the next poll re-resolves with the new order.
        if (S.hasCurrent) S.current = { ...S.current, skipSources: [] };
        break;

      default: break;
    }

    S.rev++;
    return snapshot();
  }

  return { S, snapshot, dispatch, fullPlaylist, serialize, pending, buildHomePicks };
}
