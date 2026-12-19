import * as core from './core.js';
import * as it from './innertube.js';
import { DEFAULT_ORDER, SOURCES, sanitizeSources } from './lyrics.js';

export const REPEAT_OFF = 0;
export const REPEAT_ALL = 1;
export const REPEAT_ONE = 2;

// A place is only worth showing if the track behind it can be drawn: the
// four fields the shelf needs, nothing else.
function lightTrack(t) {
  if (!t || typeof t !== 'object') return null;
  if (typeof t.videoId !== 'string' || !t.videoId) return null;
  return {
    videoId: t.videoId,
    title: String(t.title || ''),
    artist: String(t.artist || ''),
    thumb: String(t.thumb || ''),
    duration: Math.round(Number(t.duration) || 0),
  };
}

// Positions come back from a stored row, so nothing in them is trusted:
// only the two numbers that describe a place are kept, and the track
// underneath them.
function cleanPositions(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [id, row] of Object.entries(raw)) {
    if (!id || !row || typeof row !== 'object') continue;
    const p = Math.round(Number(row.p) || 0);
    const d = Math.round(Number(row.d) || 0);
    if (p < 1 || d <= 0 || p >= d) continue;
    const track = lightTrack(row.track);
    out[id] = track
      ? { p, d, at: Math.round(Number(row.at) || 0), track }
      : { p, d, at: Math.round(Number(row.at) || 0) };
  }
  return out;
}

function freshState() {
  return {
    rev: 0,
    // Bumped only by play(): "start this track now". A revision alone cannot
    // say that, because the next cascade touches state without changing what
    // is playing.
    playSeq: 0,
    view: 'home',
    status: 'Ready',
    transport: 'idle',
    shuffle: false,
    repeat: REPEAT_OFF,
    volume: 0.7,

    results: [],
    artistHit: null,
    queue: [],
    history: [],
    current: null,
    hasCurrent: false,

    playlists: [],
    searches: [],
    selectedArtists: [],

    mix: [],
    mixArtists: [],
    mixLoading: false,
    mixStartedAt: 0,
    // A follow that arrived while the mix was still building.
    mixQueued: null,

    homePicks: [],
    homePicksSource: 0,

    lyricOffsets: {},
    // Where an unfinished track was left: { p, d, at } per videoId.
    positions: {},
    lyricSources: DEFAULT_ORDER.slice(),
    taste: {},
    playlistCtx: { active: false, id: '', index: 0, shuffleLeft: [], shufflePassLive: false },

    searchBusy: false,
    radioBusy: false,
    artistGate: true,
    gateSkipped: false,

    // The playlist the last command created, so the client can open it. Not
    // persisted — it means "just now", not "last time".
    lastPlaylistId: '',

    error: '',
  };
}

const validTrack = (t) =>
  t && typeof t === 'object' && typeof t.videoId === 'string' && t.videoId.length > 0;

const validPlaylist = (p) =>
  p && typeof p === 'object' && typeof p.id === 'string' && p.id.length > 0 && Array.isArray(p.tracks);

export function createPlayer({ initial, trending = [], regionName = 'Worldwide' }) {
  const S = freshState();

  const inflight = new Set();
  let autoplayArmed = false;
  // True while the listener has paused: the phone pauses in the native player,
  // so without this the server keeps arming auto-advance and starts a track
  // after one that was already finished and paused.
  let userPaused = false;
  let radioQueued = null;

  function background(promise) {
    const p = promise.catch(() => {}).finally(() => inflight.delete(p));
    inflight.add(p);
    return p;
  }

  // Work can queue more work: a fill deferred behind another one starts when
  // the first settles. Awaiting a single snapshot would leave the second fill —
  // and the track it starts — unwritten.
  async function pending() {
    while (inflight.size) await Promise.allSettled([...inflight]);
  }

  function hydrate(blob) {
    if (!blob || typeof blob !== 'object') {
      S.artistGate = true;
      return;
    }
    if (Number.isFinite(blob.volume)) S.volume = Math.min(1, Math.max(0, blob.volume));
    if (Number.isFinite(blob.rev)) S.rev = blob.rev;
    if (Number.isFinite(blob.playSeq)) S.playSeq = blob.playSeq;
    if (['idle', 'loading', 'playing', 'paused'].includes(blob.transport)) S.transport = blob.transport;
    S.shuffle = !!blob.shuffle;
    if ([0, 1, 2].includes(blob.repeat)) S.repeat = blob.repeat;
    if (Array.isArray(blob.queue)) S.queue = blob.queue.filter(validTrack).slice(0, 200);
    if (Array.isArray(blob.history)) S.history = blob.history.filter(validTrack).slice(-100);
    if (Array.isArray(blob.artists)) S.selectedArtists = blob.artists.filter((x) => typeof x === 'string').slice(0, 40);
    if (Array.isArray(blob.playlists)) S.playlists = blob.playlists.filter(validPlaylist).slice(0, 200);
    if (Array.isArray(blob.searches)) S.searches = blob.searches.filter((x) => typeof x === 'string').slice(0, 8);
    if (blob.lyricOffsets && typeof blob.lyricOffsets === 'object') S.lyricOffsets = blob.lyricOffsets;
    if (blob.positions && typeof blob.positions === 'object') S.positions = cleanPositions(blob.positions);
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

    if (typeof blob.view === 'string') S.view = blob.view;
    if (typeof blob.status === 'string') S.status = blob.status;
    if (Array.isArray(blob.results)) S.results = blob.results.filter(validTrack);
    if (blob.artistHit && typeof blob.artistHit.browseId === 'string') S.artistHit = blob.artistHit;
    if (Array.isArray(blob.mix)) S.mix = blob.mix.filter(validTrack);
    if (Array.isArray(blob.mixArtists)) S.mixArtists = blob.mixArtists.filter((x) => typeof x === 'string');
    if (Array.isArray(blob.homePicks)) S.homePicks = blob.homePicks.filter(validTrack);
    if (Number.isFinite(blob.homePicksSource)) S.homePicksSource = blob.homePicksSource;

    if (blob.mixLoading) {
      const started = Number(blob.mixStartedAt || 0);
      S.mixLoading = started > 0 && Date.now() - started < 120000;
    }

    if (blob.current && validTrack(blob.current)) {
      S.current = blob.current;
      S.hasCurrent = true;
      if (!S.status || S.status === 'Ready') S.status = `Restored ${S.queue.length} queued`;
    }

    if (typeof blob.artistGate === 'boolean') S.artistGate = blob.artistGate;
    else S.artistGate = S.selectedArtists.length === 0 && !S.gateSkipped;
  }

  hydrate(initial);

  function serialize() {
    return {
      rev: S.rev,
      playSeq: S.playSeq,
      volume: S.volume,
      transport: S.transport,
      shuffle: S.shuffle,
      repeat: S.repeat,
      current: S.current,
      hasCurrent: S.hasCurrent,
      queue: S.queue.slice(0, 200),
      history: S.history.slice(-100),
      artists: S.selectedArtists,
      playlists: S.playlists,
      searches: S.searches,
      lyricOffsets: S.lyricOffsets,
      positions: S.positions,
      lyricSources: S.lyricSources,
      taste: S.taste,
      gateSkipped: S.gateSkipped,
      artistGate: S.artistGate,
      playlistCtx: S.playlistCtx,
      view: S.view,
      status: S.status,
      results: S.results.slice(0, 100),
      artistHit: S.artistHit,
      mix: S.mix.slice(0, 200),
      mixArtists: S.mixArtists,
      mixLoading: S.mixLoading,
      mixStartedAt: S.mixStartedAt,
      homePicks: S.homePicks.slice(0, 60),
      homePicksSource: S.homePicksSource,
    };
  }

  function lightPlaylist(p) {
    let duration = 0;
    for (const t of p.tracks) duration += t.durationSec || 0;
    return {
      id: p.id,
      name: p.name,
      createdAt: p.createdAt,
      count: p.tracks.length,
      cover: p.cover || '',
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

    const recent = [];
    if (S.hasCurrent && S.current) recent.push(S.current);
    for (let i = S.history.length - 1; i >= 0 && recent.length < 8; i--) {
      const t = S.history[i];
      if (!recent.some((j) => j.videoId === t.videoId)) recent.push(t);
    }

    return {
      rev: S.rev,
      playSeq: S.playSeq,
      view: S.view,
      status: S.status,
      transport: S.transport,
      shuffle: S.shuffle,
      repeat: S.repeat,
      volume: Math.round(S.volume * 100),
      busy: S.searchBusy || S.radioBusy || S.mixLoading,
      hasCurrent: S.hasCurrent,
      current: S.current,
      results: S.view === 'search' ? S.results : [],
      artistHit: S.view === 'search' ? S.artistHit : null,
      queue: S.view === 'queue' ? S.queue : [],
      queueCount: S.queue.length,
      playlistActive: S.playlistCtx.active,
      nextId: !S.playlistCtx.active && !S.shuffle && S.queue.length ? S.queue[0].videoId : null,
      mix: S.view === 'mix' ? S.mix : [],
      playlists: S.playlists.map(lightPlaylist),
      jump,
      recent,
      searches: S.searches,
      picks: S.homePicks.slice(0, 6),
      countryName: regionName,
      selectedArtists: S.selectedArtists,
      artistsLoading: false,
      mixLoading: S.mixLoading,
      mixCount: S.mix.length,
      perArtist: core.tracksPerArtist(S.selectedArtists.length),
      mixTotal: core.mixTotalEstimate(S.selectedArtists.length),
      artistGate: S.artistGate,
      lyrics: null,
      lyricsPending: false,
      lyOffset: S.hasCurrent ? S.lyricOffsets[S.current.videoId] || 0 : 0,
      resume: S.hasCurrent && S.current ? resumeFor(S.current.videoId) : null,
      continue: continueList(),
      lyricSources: S.lyricSources,
      lyricSourceMeta: SOURCES,
      gain: 1,
      lastPlaylistId: S.lastPlaylistId || '',
      error: S.error,
    };
  }

  function fullPlaylist(id) {
    const p = S.playlists.find((x) => x.id === id);
    if (!p) return null;
    return { ...lightPlaylist(p), tracks: p.tracks };
  }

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
      // No radio seeding here: while a playlist plays, nothing outside it
      // may join the stream (see next()).
    }
    return { track };
  }

  function play(track, { pushHistory = true, keepPlaylist = false } = {}) {
    if (!validTrack(track)) return false;
    if (!keepPlaylist) clearPlaylistMode();

    if (pushHistory && S.hasCurrent && S.current.videoId !== track.videoId) {
      S.history.push(S.current);
      if (S.history.length > 100) S.history.shift();
    }

    userPaused = false;
    S.current = { ...track };
    S.hasCurrent = true;
    S.transport = 'loading';
    S.status = `Loading ${track.title || 'track'}…`;
    S.error = '';
    S.playSeq = (Number(S.playSeq) || 0) + 1;
    autoplayArmed = false;
    return true;
  }

  function playFromUI(track) {
    if (!play(track)) return false;
    // A track picked by hand starts its own line. Whatever was queued for the
    // last one — the fill and the tracks queued after it — is not what comes
    // after this, and a fill already in flight for the old seed must not land
    // on top of the new queue.
    radioGen += 1;
    S.queue = [];
    background(startRadio(track));
    return true;
  }

  function next({ naturalEnd = false, pos = 0, dur = 0 } = {}) {
    if (S.hasCurrent && S.current) {
      if (naturalEnd) {
        tasteRecord(S.current.artist, 1);
      } else if (S.transport === 'playing' && dur > 1) {
        tasteRecord(S.current.artist, Math.min(1, pos / dur));
      }
    }
    const ended = S.hasCurrent ? { ...S.current } : null;

    // While a playlist is playing, playback stays inside it: no queue, no
    // radio, no history spill-over. The playlist decides what comes next,
    // and when it is over the player stops.
    if (S.playlistCtx.active) {
      if (S.queue.length) {
        play(S.queue.shift(), { keepPlaylist: true });
        return;
      }
      // Repeat all loops the playlist rather than the library: the queue is
      // refilled from the same playlist, minus whatever is playing.
      if (S.repeat === REPEAT_ALL) {
        const p = findPlaylist(S.playlistCtx.id);
        if (p && p.tracks.length) {
          const order = p.tracks.map((_, i) => i);
          if (S.shuffle) {
            for (let i = order.length - 1; i > 0; i--) {
              const j = Math.floor(Math.random() * (i + 1));
              [order[i], order[j]] = [order[j], order[i]];
            }
          }
          const playing = S.current?.videoId;
          const rest = order.map((i) => p.tracks[i]).filter((t) => validTrack(t) && t.videoId !== playing);
          if (rest.length) {
            S.queue = rest;
            play(S.queue.shift(), { keepPlaylist: true });
            return;
          }
        }
      }
      S.transport = 'idle';
      S.status = 'Playlist finished';
      return;
    }

    // The queue is an ordered list and it plays in order: whatever sits at the
    // top is what comes next. Shuffle reorders the list itself when it is
    // switched on, so the view and the playback can never disagree — the old
    // code picked a random index here while the view kept showing the original
    // order, so the row labelled "next" was not the track that played.
    if (S.queue.length) {
      play(S.queue.shift(), { keepPlaylist: true });
      return;
    }

    const pl = peekPlaylistNext(true);
    if (pl) {
      play(pl.track, { keepPlaylist: true });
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
      // Going back puts the track that was playing at the front of the queue,
      // so the queue keeps matching what will play next.
      if (S.history.length) {
        const back = S.history.pop();
        if (S.current) S.queue.unshift(S.current);
        play(back, { keepPlaylist: true, pushHistory: false });
        return;
      }
      S.status = 'Start of the playlist';
      return;
    }

    if (S.history.length) {
      // The track being left goes to the front of the queue, so pressing next
      // replays the one that was just skipped back from. Without it, going
      // back and then forward again asked the radio for something new and the
      // track that had been playing never came back.
      const back = S.history.pop();
      if (S.current) S.queue.unshift(S.current);
      play(back, { pushHistory: false });
      return;
    }
    S.status = 'No previous track';
  }

  // play() leaves the status on "Loading <track>…" for the whole track, and
  // nothing ever replaced it — so the bar read "loading" while the song played,
  // which looks like the player had stalled. One place decides what the status
  // says about the transport.
  function setTransport(state) {
    S.transport = state;
    if (!S.hasCurrent || !S.current) return;
    const name = S.current.title || 'track';
    if (state === 'playing') S.status = `Playing ${name}`;
    else if (state === 'paused') S.status = `Paused — ${name}`;
  }

  function togglePlay() {
    if (S.transport === 'playing' || S.transport === 'loading') setTransport('paused');
    else if (S.transport === 'paused') { setTransport('playing'); S.playSeq++; }
    else if (S.hasCurrent) { setTransport('loading'); S.playSeq++; }
  }

  // The queue is the listener's own tracks, then the radio fill. Anything they
  // add has to land in front of that fill: pushed onto the end it sits fifty
  // rows behind the radio, so Next plays a radio track and the song they queued
  // never comes up.
  function queueInsert(t, atFront) {
    if (!validTrack(t)) return false;
    const firstRadio = S.queue.findIndex((e) => e.radio);
    let at;
    if (atFront) at = 0;
    else if (firstRadio < 0) at = S.queue.length;
    else at = firstRadio;
    S.queue.splice(at, 0, t);
    return true;
  }

  // While a playlist plays, the queue is the playlist: a track from somewhere
  // else would be the first thing next() played, which is exactly what the
  // playlist is supposed to prevent.
  function queueAppend(t) {
    if (S.playlistCtx.active) {
      S.status = 'The queue is this playlist while it plays';
      return;
    }
    if (!queueInsert(t, false)) return;
    S.status = 'Queued';
  }

  function queuePlayNext(t) {
    if (S.playlistCtx.active) {
      S.status = 'The queue is this playlist while it plays';
      return;
    }
    if (!queueInsert(t, true)) return;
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
    // The queue is the playlist while one plays; emptying it would stop the
    // playlist dead at the next track.
    if (S.playlistCtx.active) {
      S.status = 'The queue is this playlist while it plays';
      return;
    }
    S.queue = [];
  }

  function queuePlayAt(index) {
    if (index < 0 || index >= S.queue.length) return;
    const [t] = S.queue.splice(index, 1);
    // A queued track played while a playlist owns the queue is still that
    // playlist playing: dropping the context here left the queue stale and the
    // next track free to come from the library.
    play(t, { keepPlaylist: S.playlistCtx.active });
  }

  // Bumped every time a track is picked by hand; a fill that started under an
  // older number is stale and may not touch the queue.
  let radioGen = 0;

  async function startRadio(seed, { autoplay = false } = {}) {
    if (!seed?.videoId) return;
    const gen = radioGen;

    // A fill is already running. Dropping the request is what left the player
    // sitting on the track that just ended: the queue arrived, but nothing ever
    // started it, and the only way out was pressing Next. Remember it and run
    // it when the first fill settles.
    if (S.radioBusy) {
      radioQueued = { seed, autoplay };
      return;
    }
    S.radioBusy = true;

    try {
      let up = [];
      try {
        up = await it.radio(seed.videoId);
      } catch {
        up = [];
      }

      if (!up.length) {
        // One retry: a radio call that comes back empty is usually a dropped
        // request, not a track with no neighbours.
        try {
          await new Promise((resolve) => setTimeout(resolve, 250));
          up = await it.radio(seed.videoId);
        } catch {
          up = [];
        }
      }

      if (!up.length) {
        // The radio said nothing twice. Only the seed's own artist may stand in for
        // it: topping the queue up with the whole home mix is what made Next
        // walk backwards through recent plays instead of the lane that was
        // asked for. An empty queue is the honest answer, and the next press
        // of Next tries the radio again.
        const pool = S.mix.length ? S.mix : trending;
        for (const t of pool) {
          if (t.videoId === seed.videoId) continue;
          if (seed.artist && t.artist === seed.artist) up.push(t);
        }
      }

      const clean = [];
      for (const t of up) {
        if (!validTrack(t) || t.videoId === seed.videoId) continue;
        if (clean.some((e) => core.sameSong(e, t))) continue;
        clean.push(t);
      }

      // A fill is additive. What the listener queued stays at the front, in the
      // order they put it; only the previous fill is dropped, so playing a
      // second song does not stack another fifty tracks behind the first.
      //
      // The queue view has always promised "radio continues after these" — this
      // is the line that makes it true. Replacing the queue here is what wiped
      // it whenever a track was played, and what made Next look like it
      // refreshed the queue instead of walking down it.
      if (gen !== radioGen) return;
      const kept = S.queue.filter((t) => !t.radio);
      const filled = kept.slice();
      for (const t of clean) {
        if (filled.some((e) => core.sameSong(e, t))) continue;
        filled.push({ ...t, radio: true });
      }
      S.queue = filled;
      S.status = S.queue.length ? `Queue: ${S.queue.length} tracks` : 'Queue empty';

      if (autoplay && autoplayArmed && !userPaused) {
        autoplayArmed = false;
        const first = S.queue.shift();
        if (first) {
          play(first);
          return;
        }
        S.transport = 'idle';
        S.status = 'Queue empty';
      } else if (autoplay && userPaused) {
        // Paused on purpose: the queue stays filled for when they come back.
        autoplayArmed = false;
        S.transport = 'paused';
        S.status = 'Paused';
      }
    } finally {
      S.radioBusy = false;

      const queued = radioQueued;
      radioQueued = null;
      // Same seed is fine when the deferred request is the one that has to
      // start playing: the first fill only filled the queue, it did not play.
      if (queued && (queued.autoplay || queued.seed.videoId !== seed.videoId)) {
        background(startRadio(queued.seed, { autoplay: queued.autoplay }));
      }
    }
  }

  function cleanCover(raw) {
    const url = String(raw || '').trim();
    return /^https:\/\//.test(url) ? url.slice(0, 500) : '';
  }

  function playlistCreate(rawName, rawCover) {
    const base = core.cleanPlaylistName(rawName);
    let name = base;
    for (let n = 2; ; n++) {
      if (!S.playlists.some((p) => p.name === name)) break;
      name = `${base} (${n})`;
      if (name.length > 64) { name = name.slice(0, 64); break; }
    }
    const p = {
      id: core.newPlaylistId(),
      name,
      createdAt: Math.floor(Date.now() / 1000),
      cover: cleanCover(rawCover),
      tracks: [],
    };
    S.playlists.push(p);
    S.status = 'Playlist created';
    S.lastPlaylistId = p.id;
    return p.id;
  }

  // A whole playlist arriving at once, from a file. Rows that failed to match
  // are dropped by the caller, so this only has to be careful about duplicates
  // and the same 1000-track ceiling playlistAdd enforces.
  function playlistImport(rawName, tracks, rawCover) {
    S.lastPlaylistId = '';
    const list = (Array.isArray(tracks) ? tracks : []).filter(validTrack).slice(0, 1000);
    if (!list.length) return '';

    const id = playlistCreate(rawName || 'Imported playlist', rawCover);
    const p = findPlaylist(id);
    if (!p) return '';

    const seen = new Set();
    for (const t of list) {
      if (seen.has(t.videoId)) continue;
      seen.add(t.videoId);
      p.tracks.push({ ...t });
    }

    S.status = `Imported ${p.tracks.length} track${p.tracks.length === 1 ? '' : 's'}`;
    return id;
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

  /** The playlist's remaining tracks, in the order they will play. */
  function playlistOrder(p, fromIndex, shuffle) {
    const n = p.tracks.length;
    const order = [];
    for (let i = 0; i < n; i++) order.push(i);
    if (shuffle) {
      for (let i = n - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
    }
    const start = shuffle ? order[0] : Math.max(0, Math.min(fromIndex, n - 1));
    const rest = (shuffle ? order.slice(1) : order.slice(start + 1))
      .map((i) => p.tracks[i])
      .filter(validTrack);
    return { start, rest };
  }

  function playlistStart(id, index, shuffle = false) {
    const p = findPlaylist(id);
    if (!p || !p.tracks.length) return false;

    // Play and Shuffle both mean "this playlist and nothing else", and the
    // playlist becomes the queue: every remaining track is listed in the order
    // it will play, so the queue screen shows the playlist instead of claiming
    // to be empty while a playlist is playing. Play keeps the playlist's order,
    // Shuffle deals a shuffled one.
    S.shuffle = !!shuffle;
    const { start, rest } = playlistOrder(p, index, shuffle);

    const t = p.tracks[start];
    if (!validTrack(t)) return false;
    S.queue = rest;
    S.playlistCtx = { active: true, id, index: start, shuffleLeft: [], shufflePassLive: false };
    play(t, { keepPlaylist: true });
    return true;
  }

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
    if (S.mixLoading) {
      // Following a second artist while the first mix is still building must
      // not be dropped on the floor: remember it and run it afterwards.
      S.mixQueued = names.slice();
      return;
    }
    S.mixQueued = null;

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

    // A follow that arrived mid-build.
    if (S.mixQueued) {
      const next = S.mixQueued;
      S.mixQueued = null;
      if (next.join('\u0000') !== names.join('\u0000')) background(buildMix(next));
    }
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

  // Following an artist from their profile is the same act as adding them to
  // the mix — that list is the one thing that decides what the player puts in
  // front of you — so a follow is enough to make their tracks show up there,
  // and a follow also settles the first-run gate.
  const FOLLOW_MAX = 40;

  function followArtist(name, on) {
    const who = String(name || '').trim();
    if (!who) return false;

    const i = S.selectedArtists.indexOf(who);
    const want = on === undefined ? i < 0 : !!on;

    if (want && i < 0) {
      if (S.selectedArtists.length >= FOLLOW_MAX) {
        S.status = `You can follow ${FOLLOW_MAX} artists at a time`;
        return false;
      }
      S.selectedArtists.push(who);
    } else if (!want && i >= 0) {
      S.selectedArtists.splice(i, 1);
    } else {
      return want;
    }

    S.artistGate = false;

    if (!S.selectedArtists.length) {
      // Nothing left to build from; an empty mix is the honest answer.
      S.mix = [];
      S.mixArtists = [];
      S.mixLoading = false;
      S.status = `Unfollowed ${who}`;
      return want;
    }

    // Start the rebuild, then say what the person just did — buildMix sets its
    // own "building" status first, and the per-artist progress takes over from
    // there.
    background(buildMix(S.selectedArtists));
    S.status = want ? `Following ${who}` : `Unfollowed ${who}`;
    return want;
  }

  function confirmArtists(force = false) {
    const fresh = !force &&
      S.mix.length > 0 &&
      S.mixArtists.length === S.selectedArtists.length &&
      S.mixArtists.every((a, i) => a === S.selectedArtists[i]);
    S.artistGate = false;
    S.view = 'mix';
    if (!fresh) background(buildMix(S.selectedArtists));
  }

  // A saved place has to be somewhere worth returning to: a few seconds in
  // is not, and the last few seconds are the end of the song.
  const POSITION_MIN_SEC = 3;
  const POSITION_END_SEC = 5;
  const POSITION_MAX = 300;

  // The track behind an id: whichever list this track is in right now.
  function trackById(id) {
    if (!id) return null;
    if (S.current && S.current.videoId === id) return S.current;
    const queued = S.queue.find((t) => t.videoId === id);
    if (queued) return queued;
    for (let i = S.history.length - 1; i >= 0; i -= 1) {
      if (S.history[i].videoId === id) return S.history[i];
    }
    return S.mix.find((t) => t.videoId === id) || null;
  }

  function savePosition(videoId, pos, dur, track) {
    const id = String(videoId || '');
    if (!id) return;
    const p = Math.round(Number(pos) || 0);
    const d = Math.round(Number(dur) || 0);
    if (p < POSITION_MIN_SEC || d <= 0 || p >= d - POSITION_END_SEC) {
      delete S.positions[id];
      return;
    }
    const known = lightTrack(track) || lightTrack(trackById(id));
    const at = Math.floor(Date.now() / 1000);
    S.positions[id] = known ? { p, d, at, track: known } : { p, d, at };
    const ids = Object.keys(S.positions);
    if (ids.length <= POSITION_MAX) return;
    // The map has no other order, so the least recently touched goes.
    ids.sort((a, b) => (S.positions[a].at || 0) - (S.positions[b].at || 0));
    for (const old of ids.slice(0, ids.length - POSITION_MAX)) delete S.positions[old];
  }

  function forgetPosition(videoId) {
    delete S.positions[String(videoId || '')];
  }

  function resumeFor(videoId) {
    const row = S.positions[String(videoId || '')];
    return row ? { p: row.p, d: row.d } : null;
  }

  // Newest place first: 'continue listening' is about where the listener
  // just was, not about the oldest thing left behind.
  function continueList() {
    return Object.values(S.positions)
      .filter((row) => row && row.track && row.track.videoId)
      .sort((a, b) => (b.at || 0) - (a.at || 0))
      .slice(0, 12)
      .map((row) => ({ track: row.track, p: row.p, d: row.d, at: row.at || 0 }));
  }

  function setLyricOffset(sec) {
    if (!S.hasCurrent) return;
    const v = Math.max(-60, Math.min(60, Number(sec) || 0));
    const snapped = Math.abs(v) < 0.05 ? 0 : v;
    if (snapped === 0) delete S.lyricOffsets[S.current.videoId];
    else S.lyricOffsets[S.current.videoId] = snapped;
  }

  function cycleLyricsSource(from) {
    if (!S.hasCurrent || !S.current) {
      S.status = 'Nothing playing';
      return;
    }

    const order = S.lyricSources.length ? S.lyricSources : DEFAULT_ORDER;
    const skip = Array.isArray(S.current.skipSources)
      ? S.current.skipSources.filter((id) => order.includes(id))
      : [];

    if (from && order.includes(from) && !skip.includes(from)) skip.push(from);
    const added = skip.includes(from);

    const restart = skip.length >= order.length;
    if (restart) skip.length = 0;

    S.current = { ...S.current, skipSources: skip.slice() };

    if (restart) S.status = 'Lyrics: starting over';
    else if (added) S.status = `Lyrics: skipping ${SOURCES.find((s) => s.id === from)?.name || from}`;
    else S.status = 'Lyrics: searching again';
  }

  // The id of the last skip that was acted on, and when. A repeat inside
  // thirty seconds is the phone retrying the same request.
  let lastSkip = { id: '', at: 0 };

  function sameRequest(msg) {
    const id = String(msg?.reqId || '');
    if (!id) return false;
    const now = Date.now();
    if (id === lastSkip.id && now - lastSkip.at < 30000) return true;
    lastSkip = { id, at: now };
    return false;
  }

  async function dispatch(msg) {
    const cmd = String(msg?.cmd || '');

    switch (cmd) {
      case 'back':
        S.view = 'home';
        break;
      case 'setView':
        if (['home', 'mix', 'playlists', 'queue', 'lyrics', 'now', 'search', 'artist', 'download'].includes(msg.view)) {
          S.view = msg.view;
        }
        break;

      case 'search': {
        const q = String(msg.q || '').trim();
        if (!q) break;
        if (S.searchBusy) { S.status = 'Busy — try again in a sec'; break; }
        S.searches = [q, ...S.searches.filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 8);
        S.searchBusy = true;
        S.status = 'Searching…';
        S.view = 'search';
        S.artistHit = null;
        try {
          // One answer, two halves: the tracks in the same lane as the match,
          // and the artist those tracks belong to. The artist is looked up from
          // the winning track, not from the words typed — searching a song title
          // used to offer whichever artist shared its name.
          const taste = Array.isArray(msg.taste) ? msg.taste : [];
          const played = Array.from(new Set(S.history.slice(-40).map((track) => track.artist || '')));
          const feed = await it.searchFeed(q, 50, taste, played);
          const found = feed.tracks;
          S.results = found;
          S.artistHit = feed.artist || null;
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
      case 'transport': {
        userPaused = Boolean(msg.paused);
        // A pause settles the queue: nothing may start playing behind it.
        if (userPaused) autoplayArmed = false;
        break;
      }
      // An album or a whole profile: queue the rest and start the first. No
      // radio here — the queue is already the thing you asked for.
      case 'playList': {
        const tracks = Array.isArray(msg.tracks) ? msg.tracks.filter(validTrack) : [];
        if (!tracks.length) break;
        const [first, ...rest] = tracks;
        S.queue = rest;
        play(first);
        S.status = `Playing ${tracks.length} track${tracks.length === 1 ? '' : 's'}`;
        break;
      }
      case 'queuePlayAt': queuePlayAt(Number(msg.index) || 0); break;
      case 'queueAppend': queueAppend(msg.track); break;
      case 'queueNext': queuePlayNext(msg.track); break;
      case 'queueRemove': queueRemoveAt(Number(msg.index) || 0); break;
      case 'queueMove': queueMove(Number(msg.index) || 0, Number(msg.delta) || 0); break;
      case 'queueClear': queueClear(); break;

      case 'next': {
        // A skip that arrives twice is a retried request, not a second press:
        // the phone retries when the radio link resets, and without this the
        // queue moved two rows for one swipe.
        if (sameRequest(msg)) break;
        next({ pos: Number(msg.pos) || 0, dur: Number(msg.dur) || 0 });
        break;
      }
      case 'ended':
        if (S.hasCurrent && S.current) forgetPosition(S.current.videoId);
        if (S.repeat === REPEAT_ONE && S.hasCurrent) {
          play(S.current, { pushHistory: false, keepPlaylist: S.playlistCtx.active });
        } else {
          next({ naturalEnd: true });
        }
        break;
      case 'prev': {
        if (sameRequest(msg)) break;
        previous();
        break;
      }
      case 'togglePlay': togglePlay(); break;
      case 'transport':
        if (['idle', 'loading', 'playing', 'paused'].includes(msg.state)) setTransport(msg.state);
        break;
      case 'volume':
        S.volume = Math.min(1, Math.max(0, (Number(msg.pct) || 0) / 100));
        break;

      case 'shuffle':
        // A playlist's Shuffle button sets the mode instead of flipping it, so
        // pressing it twice cannot leave the list playing in order.
        S.shuffle = msg.on === undefined ? !S.shuffle : !!msg.on;
        // Shuffle the list once, on the way in. Picking a random index at play
        // time left the queue view showing an order that was not the order
        // anything played in.
        if (S.shuffle) {
          for (let i = S.queue.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [S.queue[i], S.queue[j]] = [S.queue[j], S.queue[i]];
          }
        }
        S.status = S.shuffle ? 'Shuffle on' : 'Shuffle off';
        break;
      case 'repeat':
        S.repeat = (S.repeat + 1) % 3;
        S.status = ['Repeat off', 'Repeat all', 'Repeat one'][S.repeat];
        break;

      case 'toggleArtist': toggleArtist(String(msg.name || '')); break;
      case 'followArtist': followArtist(String(msg.name || ''), msg.on === undefined ? undefined : !!msg.on); break;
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

      case 'clearHistory':
        S.history = [];
        S.status = 'History cleared';
        break;

      case 'clearSearches':
        S.searches = [];
        S.status = 'Searches cleared';
        break;

      case 'playlistCreate': playlistCreate(String(msg.name || '')); break;
      case 'playlistImport':
        playlistImport(String(msg.name || ''), msg.tracks, msg.cover);
        break;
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
      case 'playlistPlay':
        playlistStart(String(msg.id || ''), Number(msg.index) || 0, Boolean(msg.shuffle));
        break;

      case 'lyricsOffset': setLyricOffset(Number(msg.sec) || 0); break;
      case 'savePosition':
        savePosition(
          msg.videoId || S.current?.videoId,
          msg.pos,
          msg.dur,
          validTrack(msg.track) ? msg.track : null,
        );
        break;
      case 'lyricsCycle': cycleLyricsSource(String(msg.from || '')); break;
      case 'setLyricSources':
        S.lyricSources = sanitizeSources(msg.sources);
        S.status = `Lyrics: ${S.lyricSources.length} source${S.lyricSources.length === 1 ? '' : 's'}`;
        if (S.hasCurrent) S.current = { ...S.current, skipSources: [] };
        break;

      default: break;
    }

    S.rev++;
    return snapshot();
  }

  return { S, snapshot, dispatch, fullPlaylist, serialize, pending, buildHomePicks };
}
