import { shouldAdopt, shouldReplay, resumePoint } from './playback.js';
import { parsePlaylistExport } from './spotify.js';

const $ = (sel, root = document) => root.querySelector(sel);

let S = null;
let me = null;
let pollTimer = null;
let viewList = [];
let viewCtx = {};
let plDetail = null;
let artistDetail = null;
let lastRev = -1;
let lastViewSig = '';

// Lyrics survive a source switch. Cycling drops the cached answer server-side,
// so the snapshot that answers the click arrives with nothing in it; holding
// the previous source here means the pane never blanks for a spinner.
let lyricsHold = { videoId: '', data: null };
let lyricsSwitching = false;

let regMode = 'open';

let CAT = { country: [], global: [], trending: [], countryName: 'Worldwide', ready: false };
let activeTab = 'country';

  const VIEW_PATH = {
  home: '/home',
  download: '/download',
  mix: '/mix',
  playlists: '/playlists',
  queue: '/queue',
  lyrics: '/lyrics',
  now: '/now',
  search: '/search',
  artist: '/artist',
};
const AUTH_PATH = { login: '/login', register: '/register', code: '/code', forgot: '/forgot', reset: '/reset' };

const PATH_VIEW = Object.fromEntries(Object.entries(VIEW_PATH).map(([v, p]) => [p, v]));
const PATH_AUTH = Object.fromEntries(Object.entries(AUTH_PATH).map(([m, p]) => [p, m]));

let authOpen = false;
let routingReady = false;

// The developer portal is a second Pages project, deployed from portal/. This
// is the same pair scripts/gen-portal-config.mjs bakes into the portal, in
// reverse — change both if either site moves.
const PORTAL_BASE = ['localhost', '127.0.0.1'].includes(location.hostname)
  ? `${location.protocol}//${location.hostname}:8789`
  : 'https://esmeringhoy-portal.pages.dev';

// Full playback on a phone belongs to the Android app, not the browser. This is
// user-agent based on purpose: a narrow desktop window must keep playing, so a
// width test would be wrong. iPadOS reports itself as a Mac, hence the touch
// check — and "Request desktop site" rewrites the UA on Android too, so a
// coarse pointer on a phone-sized screen catches that case without catching a
// laptop (whose primary pointer is fine).
const IS_MOBILE = /Android|iPhone|iPad|iPod|Windows Phone/i.test(navigator.userAgent)
  || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  || (matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) <= 500);

// The APK lives on GitHub Releases in the app repository. The release is the
// source of truth: the sheet refreshes this from /api/android-info, and the
// constant is the fallback when that request fails.
const ANDROID_APP_URL = 'https://github.com/yekigarcia79-arch/Esmeringhoy-Mobile/releases/download/v1.0.4/Esmeringhoy.apk';

const PLAY_CMDS = new Set(['play', 'playList', 'queuePlayAt', 'playlistPlay', 'next', 'prev', 'ended', 'togglePlay']);

const trimPath = (p) => '/' + String(p || '').split('/').filter(Boolean).join('/');

const viewForPath = (pathname) => {
  const p = trimPath(pathname);
  if (p.startsWith('/artist/')) return 'artist';
  return PATH_VIEW[p] || null;
};

const artistIdFromPath = (pathname) => {
  const m = /^\/artist\/([A-Za-z0-9_-]{5,40})$/.exec(trimPath(pathname));
  return m ? m[1] : '';
};

const authModeForPath = (pathname) => PATH_AUTH[trimPath(pathname)] || null;

function pathForView(view) {
  if (view === 'artist' && artistDetail?.id) return `/artist/${artistDetail.id}`;
  const p = VIEW_PATH[view] || VIEW_PATH.home;
  return view === 'search' && location.search ? p + location.search : p;
}

function setPath(path, { replace = false } = {}) {
  if (location.pathname + location.search === path) return;
  if (replace) history.replaceState({ path }, '', path);
  else history.pushState({ path }, '', path);
}

// The server owns the view, so a click both moves the URL and asks for it.
function go(view) {
  if (!me) {
    showAuth('login');
    return;
  }
  setPath(pathForView(view));
  if (!S || S.view !== view) send('setView', { view });
}

window.addEventListener('popstate', () => {
  if (!routingReady) return;

  const mode = authModeForPath(location.pathname);
  if (mode) {
    // Someone who is already signed in can still open a reset link — the whole
    // point is that they may not be able to sign in any more.
    if (me && mode !== 'reset' && mode !== 'forgot') {
      setPath(pathForView(S?.view || 'home'), { replace: true });
      return;
    }
    showAuth(mode);
    return;
  }

  const view = viewForPath(location.pathname);
  if (!view) {
    setPath(me ? pathForView(S?.view || 'home') : '/login', { replace: true });
    return;
  }
  if (!me) {
    showAuth('login');
    return;
  }
  if (!S || S.view !== view) send('setView', { view });
});


const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function fmt(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  return `${m}:${String(r).padStart(2, '0')}`;
}

function totalDuration(tracks) {
  return (tracks || []).reduce((n, t) => n + (t.durationSec || 0), 0);
}

function letterTile(seed) {
  const c = String(seed || '?').trim().charAt(0).toUpperCase() || '?';
  const svg =
    `<svg xmlns='http://www.w3.org/2000/svg' width='300' height='300'>` +
    `<rect width='300' height='300' fill='#141414'/>` +
    `<text x='150' y='196' font-family='Georgia,serif' font-size='132' fill='#6d6d6d' text-anchor='middle'>${c}</text>` +
    `</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const thumbUrl = (name) => `/api/thumb?name=${encodeURIComponent(name)}`;

// YouTube hands out =w120-h120 thumbnails, which is a three-fold upscale in the
// Now view. The same asset is served at any size, so ask for one that matches
// where it lands — rows stay cheap, the big art does not turn to mush.
const thumbAt = (url, size) =>
  String(url || '').replace(/=w\d+-h\d+/, `=w${size}-h${size}`);

function art(url, seed, cls = '', size = 0) {
  const src = url ? (size ? thumbAt(url, size) : url) : letterTile(seed);
  return `<img class="${cls}" src="${esc(src)}" alt="" aria-hidden="true" loading="lazy" decoding="async" data-seed="${esc(seed || '')}">`;
}

document.addEventListener(
  'error',
  (e) => {
    const img = e.target;
    if (img.tagName !== 'IMG' || img.dataset.failed) return;
    img.dataset.failed = '1';
    img.src = letterTile(img.dataset.seed || '');
  },
  true,
);

const icon = (name, cls = '') => `<svg class="ic ${cls}" aria-hidden="true"><use href="#i-${name}"/></svg>`;

let inflight = null;

async function send(cmd, extra = {}, opts = {}) {
  if (IS_MOBILE && PLAY_CMDS.has(cmd)) {
    openAppSheet();
    return null;
  }

  try {
    const res = await fetch('/api/cmd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd, ...extra }),
    });
    if (res.status === 401) {
      signOutLocally();
      return null;
    }
    if (!res.ok) throw new Error(String(res.status));
    const snap = await res.json();
    if (!opts.silent) apply(snap);
    return snap;
  } catch (e) {
    if (!opts.silent) toast('Server unreachable');
    return null;
  }
}

const audio = new Audio();
audio.preload = 'auto';

let unlocked = false;
function unlockAudio() {
  if (unlocked || IS_MOBILE) return;
  unlocked = true;
  const p = audio.play();
  if (p) p.catch(() => {});
}
document.addEventListener('pointerdown', unlockAudio, { capture: true });

function openAppSheet() {
  const modal = $('#appModal');
  if (!modal) return;
  const get = $('#appGet');
  if (ANDROID_APP_URL) {
    get.href = ANDROID_APP_URL;
    get.textContent = 'Get the Android app';
    get.removeAttribute('aria-disabled');
    fetch('/api/android-info', { headers: { accept: 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .then((info) => { if (info && info.url) get.href = info.url; })
      .catch(() => {});
  } else {
    get.removeAttribute('href');
    get.textContent = 'App coming soon';
    get.setAttribute('aria-disabled', 'true');
  }
  modal.hidden = false;
  $('#appClose').focus();
}

function closeAppSheet() {
  const modal = $('#appModal');
  if (modal) modal.hidden = true;
}

let loadedId = null;
let selfPause = false;
let scrubbing = false;

// Which track finished, and at what play sequence. The cascade leaves
// `current` on the finished track while radio loads, and adopting that
// restarts the song — so a snapshot is only followed when playSeq moved.
//
// The same sequence decides whether a finished track may be rewound: only a
// real play() moves it, which is what repeat-one does. It is kept in step with
// whatever is loaded in the element, not just with the track that ended.
let endedId = '';
let endedSeq = -1;

// Video is the same track, different picture: a muted video stream played
// against the audio element, which stays the clock and the sound.
let videoMode = false;
let videoEl = null;
let barVideoEl = null;
let videoBusy = false;
// The track the frame was last mounted for. The bar tile has to follow the
// track on every view, but renderView() only rebuilds when the view's own
// signature changes — so the mount is also driven from apply().
let videoMountedFor = '';
// True while the native bar is being dragged: the drift correction has to stand
// down, or it snaps the picture back to the audio clock mid-scrub.
let videoSeeking = false;

// Where this tab was in the current track, so a discarded or reloaded tab
// resumes instead of starting the song over.
const POS_KEY = 'esmPos';

function audioUrl(videoId) {
  return `/api/stream/${encodeURIComponent(videoId)}`;
}

// A mode switch loads a different upload of the same song, so it starts at
// zero and the picture lands minutes away from where the lyrics were. The
// position is carried across through the same slot a reload resumes from, so
// the seek happens as the new track's metadata arrives.
let carryTo = '';

function carryPosition(videoId) {
  const at = audio.currentTime || 0;
  if (!videoId || !Number.isFinite(at) || at <= 1) return;
  carryTo = videoId;
  try { sessionStorage.setItem(POS_KEY, JSON.stringify({ id: videoId, t: at })); } catch {}
}

function rememberPosition() {
  // Mid-switch the element still holds the outgoing track; writing it here
  // would overwrite the position being carried to the new one.
  if (!loadedId || carryTo) return;
  if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
  try {
    sessionStorage.setItem(POS_KEY, JSON.stringify({ id: loadedId, t: audio.currentTime }));
  } catch {}
}

function resumePosition(videoId) {
  let saved = null;
  try {
    saved = JSON.parse(sessionStorage.getItem(POS_KEY) || 'null');
  } catch {}
  if (!saved || saved.id !== videoId) return;

  const seek = () => {
    const t = resumePoint(saved, audio.duration);
    if (t !== null) audio.currentTime = t;
  };
  if (audio.readyState >= 1) seek();
  else audio.addEventListener('loadedmetadata', seek, { once: true });
}

let prefetched = '';

function prefetchNext() {
  if (IS_MOBILE) return;
  const id = S?.nextId;
  if (!id || id === prefetched || id === loadedId) return;
  prefetched = id;
  fetch(audioUrl(id), {
    method: 'HEAD',
    headers: { range: 'bytes=0-1' },
    cache: 'no-store',
    keepalive: true,
  }).catch(() => {});
}

function syncAudio(s) {
  // The mobile web player never holds audio. Belt and braces: the commands that
  // would start a track are already refused in send().
  if (IS_MOBILE) return;

  const cur = s.current;
  if (!cur || !cur.videoId) {
    if (!audio.paused) { selfPause = true; audio.pause(); }
    return;
  }

  // The cascade can name the track that just finished while radio loads. That
  // is "nothing new yet", not "play that again" — only a real play() bumps
  // playSeq, which is what repeat-one does.
  if (!shouldAdopt(cur.videoId === endedId, Number(s.playSeq), endedSeq)) {
    applyVolume(s);
    return;
  }

  const fresh = cur.videoId !== loadedId;
  if (fresh) {
    loadedId = cur.videoId;
    audio.src = audioUrl(cur.videoId);
    audio.load();
    resumePosition(cur.videoId);
    if (carryTo === cur.videoId) carryTo = '';
    retriedId = '';
    failedId = '';
    // The element now holds a new track, sitting at zero. This is the sequence
    // a rewind has to beat, so nothing that only moved the revision can send
    // the track back to the top.
    endedSeq = Number(s.playSeq) || 0;
  }

  // Do not hammer a track that just failed; give it half a minute.
  if (failedId === cur.videoId && Date.now() - failedAt < 30000) {
    applyVolume(s);
    return;
  }

  if (s.transport === 'playing' || s.transport === 'loading') {
    // Only a track already in the element can have finished. A freshly loaded
    // one is at zero with a NaN duration, and its clock says nothing yet.
    const finished = !fresh
      && (audio.ended || (audio.duration && audio.currentTime >= audio.duration - 0.25));

    // Rewinding is only right when the server started this track again —
    // repeat-one. The test is the play sequence, not the revision: rev moves
    // for every command, so gating on it rewound a track that was merely in
    // its last quarter-second, and it never reached 'ended' to advance.
    if (!shouldReplay(finished, Number(s.playSeq), endedSeq)) {
      applyVolume(s);
      return;
    }

    if (finished) {
      audio.currentTime = 0;
      endedSeq = Number(s.playSeq) || 0;
    }
    if (audio.paused) {
      audio.play().catch(() => {
        if (S && S.transport === 'playing') send('transport', { state: 'paused' }, { silent: true });
      });
    }
  } else if (s.transport === 'paused' || s.transport === 'idle') {
    if (!audio.paused) {
      selfPause = true;
      audio.pause();
      setTimeout(() => { selfPause = false; }, 250);
    }
  }

  applyVolume(s);
}

function applyVolume(s) {
  const gain = Math.min(1, Number(s.gain) || 1);
  audio.volume = Math.max(0, Math.min(1, (s.volume / 100) * gain));
}

audio.addEventListener('playing', () => {
  document.body.classList.add('is-playing');
  if (S && S.transport !== 'playing') {
    S.transport = 'playing';
    renderPlayer();
    send('transport', { state: 'playing' }, { silent: true });
  }
  prefetchNext();
});

audio.addEventListener('pause', () => {
  document.body.classList.remove('is-playing');
  if (selfPause) return;
  if (S && S.transport === 'playing') {
    S.transport = 'paused';
    renderPlayer();
    send('transport', { state: 'paused' }, { silent: true });
  }
});

audio.addEventListener('ended', () => {
  endedId = loadedId || '';
  endedSeq = Number(S?.playSeq) || 0;
  try { sessionStorage.removeItem(POS_KEY); } catch {}
  send('ended');
});

// Keep the resume point for this tab, coarsely — a write every five seconds,
// not every timeupdate tick.
let lastPosSave = 0;
audio.addEventListener('timeupdate', () => {
  const now = Date.now();
  if (now - lastPosSave < 5000) return;
  lastPosSave = now;
  rememberPosition();
});

window.addEventListener('pagehide', rememberPosition);

// A track whose stream failed. Without this the poll re-plays the same src
// every 1.5 s, which spams the toast and burns the stream rate limit — and
// once that limit trips, every track fails and the player looks dead.
let failedId = '';
let failedAt = 0;
let retriedId = '';

audio.addEventListener('error', () => {
  if (!loadedId) return;

  // One quiet retry: a stale resolved URL or a blip usually clears.
  if (retriedId !== loadedId) {
    retriedId = loadedId;
    setTimeout(() => {
      if (loadedId !== retriedId) return;
      audio.load();
      audio.play().catch(() => {});
    }, 1500);
    return;
  }

  failedId = loadedId;
  failedAt = Date.now();

  // Say so honestly rather than leaving the bar showing "playing" in silence.
  if (S) {
    S.transport = 'paused';
    renderPlayer();
  }
  send('transport', { state: 'paused' }, { silent: true });

  explainFailure(loadedId);
});

// The toast used to be a guess. Ask the endpoint what it actually said, and say
// what that means: 403 is a rights refusal, 429 is the rate limit, 502 is the
// proxy failing upstream. Each one needs a different thing from you.
const FAIL_WHY = {
  403: 'that track is no longer in your player',
  429: 'too many requests — give it a few minutes',
  502: 'YouTube did not hand it over — try again',
};

async function explainFailure(id) {
  let status = 0;
  try {
    const r = await fetch(audioUrl(id), { method: 'HEAD', headers: { range: 'bytes=0-1' } });
    status = r.status;
  } catch {}

  const why = FAIL_WHY[status];
  toast(why ? `Could not load this track — ${why}` : 'Could not load this track');
}

async function findVideo(t) {
  try {
    // The id rules out the track's own art track (the cover encoded as a
    // still); the duration tells a real video from the same recording.
    const q = new URLSearchParams({
      title: t.title || '',
      artist: t.artist || '',
      id: t.videoId || '',
      dur: t.durationSec || '',
    });
    const res = await fetch(`/api/videofind?${q}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data.track || null;
  } catch {
    return null;
  }
}

async function findSong(t) {
  try {
    const q = new URLSearchParams({ title: t.title || '', artist: t.artist || '' });
    const res = await fetch(`/api/songfind?${q}`);
    if (!res.ok) return null;
    const data = await res.json();
    return data.track || null;
  } catch {
    return null;
  }
}

// Which song a music video was swapped in for, so Audio can put it back. Kept
// in the tab so a reload mid-video still knows what to return to.
const PAIR_KEY = 'esmVideoPair';

function rememberPair(videoId, track) {
  try {
    sessionStorage.setItem(PAIR_KEY, JSON.stringify({ video: videoId, track }));
  } catch {}
}

function pairedAudio(videoId) {
  try {
    const p = JSON.parse(sessionStorage.getItem(PAIR_KEY) || 'null');
    return p && p.video === videoId && p.track ? p.track : null;
  } catch {
    return null;
  }
}

async function setVideoMode(on) {
  if (on && IS_MOBILE) {
    openAppSheet();
    return;
  }

  if (!on) {
    videoMode = false;

    // Back to the song, not just back to the artwork: the video's audio is a
    // different edit, so leaving it playing is not "audio mode".
    const cur = S?.current;
    if (cur && cur.video && !videoBusy) {
      let back = pairedAudio(cur.videoId);

      // A video opened straight from an artist's shelf has no song recorded,
      // so go and find one.
      if (!back) {
        videoBusy = true;
        toast('Finding the track…');
        try {
          back = await findSong(cur);
        } finally {
          videoBusy = false;
        }
        if (!back) toast('No separate track for this video');
      }

      if (back && back.videoId !== cur.videoId) {
        rememberPair(cur.videoId, back);
        carryPosition(back.videoId);
        await send('play', { track: back });
        if (S?.current?.videoId !== back.videoId) carryTo = '';
      }
    }

    lastViewSig = '';
    renderView();
    renderPlayer();
    return;
  }

  const cur = S?.current;
  if (!cur || videoBusy) return;

  // A song search returns an art track — the album cover encoded as a still —
  // so its "video" is a photo. Find the real music video and play that, which
  // also keeps picture and sound on one timeline.
  if (!cur.video) {
    videoBusy = true;
    toast('Finding the video…');
    try {
      const mv = await findVideo(cur);

      // Nothing ranked above the song itself: its "video" is the cover as a
      // still. Switching would put a frozen picture in the frame, which is the
      // thing this button exists to avoid, so say why and stay put.
      if (!mv || mv.videoId === cur.videoId) {
        toast('Could not find a music video for this track');
        return;
      }

      rememberPair(mv.videoId, cur);
      carryPosition(mv.videoId);
      await send('play', { track: mv });
      if (S?.current?.videoId !== mv.videoId) carryTo = '';
    } finally {
      videoBusy = false;
    }
  }

  videoMode = true;
  lastViewSig = '';
  if (S.view !== 'now') {
    go('now');
    return;
  }
  renderView();
  renderPlayer();
}

// The video element only exists while the Now view is on screen, so it is
// mounted after each render and dropped when the view goes away. The bar keeps
// a second, low-quality one so the thumbnail is live without pulling a second
// 1080p stream.
//
// Called from renderView() and from apply() on every track change, so it has
// to be idempotent: re-assigning the same src reloads the stream from zero,
// which would stutter once per poll.
function mountVideo() {
  const id = S?.current?.videoId;
  const now = $('#npVideo');
  const bar = $('#npBarVideo');

  // The view is rebuilt from HTML, so the previous track's frame is a detached
  // element rather than a reused one — and a detached <video> keeps its stream
  // open until it is told to stop.
  if (videoEl && videoEl !== now) {
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
    videoEl = null;
  }

  if (now && id) {
    const want = `/api/video/${encodeURIComponent(id)}`;
    if (now.getAttribute('src') !== want) {
      now.setAttribute('src', want);
      now.addEventListener('error', () => {
        if (!videoMode) return;

        // A hidden tab drops this stream all the time — the decoder is
        // throttled and the relayed response times out. That is not a track
        // without a video, so nothing is decided until the tab is looked at.
        if (document.hidden) return;

        // One quiet reopen first: a stale stream usually clears.
        if (!now.dataset.retried) {
          now.dataset.retried = '1';
          reopenVideo(now);
          return;
        }

        toast('No video for this track');
        setVideoMode(false);
      });
      now.addEventListener('click', () => {
        if (now.requestFullscreen) now.requestFullscreen().catch(() => {});
        else if (now.webkitEnterFullscreen) now.webkitEnterFullscreen();
      });

      // The native bar seeks the video, but the audio is the clock — so a seek
      // here has to move the audio, or the next frame drags the video back.
      // Our own drift correction lands within milliseconds of the audio, so
      // anything further apart is a real seek.
      now.addEventListener('seeking', () => { videoSeeking = true; });
      now.addEventListener('seeked', () => {
        videoSeeking = false;
        if (Math.abs(now.currentTime - audio.currentTime) < 0.5) return;
        audio.currentTime = now.currentTime;
      });

      // Full screen exposes play/pause too; mirror them so the sound follows
      // the picture instead of carrying on underneath a frozen frame.
      let wasPlaying = false;
      now.addEventListener('playing', () => { wasPlaying = true; });
      now.addEventListener('play', () => {
        if (audio.paused) audio.play().catch(() => {});
      });
      now.addEventListener('pause', () => {
        // Tearing the frame down calls pause() on an element that is already
        // out of the document; that is not the listener pausing the song.
        if (!wasPlaying || !now.isConnected) return;
        wasPlaying = false;
        if (!audio.paused && !now.ended) audio.pause();
      });
    }
    videoEl = now;
  }

  const wantBar = bar && videoMode && id ? `/api/video/${encodeURIComponent(id)}?q=low` : '';
  if (bar) {
    if (!wantBar) {
      // Off means no stream at all, not a hidden one still downloading.
      if (barVideoEl) barVideoEl.pause();
      if (bar.hasAttribute('src')) {
        bar.removeAttribute('src');
        bar.load();
      }
      barVideoEl = null;
    } else if (bar.getAttribute('src') !== wantBar) {
      bar.setAttribute('src', wantBar);
      barVideoEl = bar;
    } else {
      barVideoEl = bar;
    }
  }

  syncVideo();
}

// A hidden tab does not keep a relayed stream alive: the decoder is throttled
// and the Worker's response can time out, leaving an element that play() just
// rejects on. The audio is untouched, so the picture is reopened at the audio's
// position instead of being dropped.
function reopenVideo(el) {
  if (!el || !el.getAttribute('src')) return;
  const at = audio.currentTime || 0;

  el.load();
  const seek = () => {
    try { el.currentTime = at; } catch {}
  };
  if (el.readyState >= 1) seek();
  else el.addEventListener('loadedmetadata', seek, { once: true });

  el.play().catch(() => {});
}

function reviveVideo() {
  if (!videoMode) return;

  for (const el of [videoEl, barVideoEl]) {
    if (!el || !el.getAttribute('src')) continue;
    if (el.error || el.readyState === 0) reopenVideo(el);
    else if (el.paused) el.play().catch(() => {});
  }

  syncVideo(true);
}

// The audio element is the clock. The video is muted and nudged back into
// line when it drifts, rather than being seeked every frame.
function syncVideo(force = false) {
  if (!videoMode || videoSeeking) return;
  for (const el of [videoEl, barVideoEl]) {
    if (!el || !el.getAttribute('src')) continue;

    if (force || Math.abs(el.currentTime - audio.currentTime) > 0.45) {
      el.currentTime = audio.currentTime || 0;
    }

    if (audio.paused) {
      if (!el.paused) el.pause();
    } else if (el.paused) {
      el.play().catch(() => {});
    }
  }
}

$('#btnVideo').addEventListener('click', () => setVideoMode(!videoMode));

let ambientLayer = 0;
let ambientId = null;

function setAmbient(url) {
  if (!url) return;
  const a = $('#ambientA');
  const b = $('#ambientB');
  const next = ambientLayer === 0 ? b : a;
  const prev = ambientLayer === 0 ? a : b;
  next.style.setProperty('--art', `url("${url}")`);
  next.classList.add('on');
  prev.classList.remove('on');
  ambientLayer = ambientLayer === 0 ? 1 : 0;
}

function clearAmbient() {
  ambientId = null;
  $('#ambientA').classList.remove('on');
  $('#ambientB').classList.remove('on');
}

function apply(snap) {
  if (!snap) return;

  if (Number.isFinite(snap.rev)) {
    if (snap.rev < lastRev) return;
    lastRev = snap.rev;
  }

  // A snapshot with `loaded: false` is the server saying "the chain is still
  // running". Keep the source that is already on screen for this track rather
  // than replacing it with an empty object — the new one swaps in when it
  // lands, which after the per-source cache is usually this same response.
  const snapVid = snap.current?.videoId || '';
  if (snap.lyrics?.loaded) {
    const hasText = !!(snap.lyrics.lines?.length || snap.lyrics.plain);
    lyricsHold = hasText ? { videoId: snapVid, data: snap.lyrics } : { videoId: '', data: null };
  } else if (snap.lyricsPending && snapVid && snapVid === lyricsHold.videoId) {
    snap.lyrics = lyricsHold.data;
  }
  lyricsSwitching = false;

  S = snap;

  // Video mode belongs to the track that has a video. When the queue moves on
  // to a song, the frame would show that song's cover as a still — a video
  // frame whose picture does not move, and does not match what you hear.
  // Dropping back to artwork is the honest thing.
  if (videoMode && S.current && !S.current.video) {
    videoMode = false;
    lastViewSig = '';
  }

  if ($('#sug') && !$('#sug').hidden) renderSuggestions();

  syncAudio(snap);
  renderChrome();
  renderGate();
  // The bar is always on screen and the only thing showing what is playing, so
  // it is painted before the view. A view renderer that throws used to leave it
  // on the previous track's artwork while the new track played.
  renderPlayer();
  renderView();

  // renderView() only rebuilds when the view's own signature changes, so on
  // Home or Search the bar's video tile would keep the previous track's stream
  // while the next track plays — the picture and the sound drift apart. Mount
  // on a track change whatever the view did.
  const curId = snap.current?.videoId || '';
  if (curId !== videoMountedFor) {
    videoMountedFor = curId;
    mountVideo();
  }

  // A command can change the view server-side (skip the gate, start a
  // playlist), so the URL follows the snapshot rather than the other way round.
  if (routingReady && !authOpen) {
    const p = pathForView(S.view);
    if (location.pathname + location.search !== p) setPath(p, { replace: true });
  }
}

function renderChrome() {
  $('#status').textContent = S.status || 'Ready';

  document.querySelectorAll('.nav-item').forEach((b) => {
    const v = b.dataset.nav;
    const on = v === S.view || (v === 'home' && S.view === 'search');
    b.classList.toggle('on', on);
  });

  $('#btnQueue').classList.toggle('on', S.view === 'queue');
  $('#btnLyrics').classList.toggle('on', S.view === 'lyrics');

  $('#badgeQ').textContent = S.queueCount > 0 ? S.queueCount : '';
  $('#badgePl').textContent = S.playlists.length ? S.playlists.length : '';
  $('#badgeL').textContent = S.lyricsPending && !videoMode ? '…' : '';

  $('#mixCount').textContent = S.mixCount ? `${S.mixCount} tracks` : '— tracks';
  $('#region').textContent = CAT.countryName || 'Worldwide';
}

function renderPlayer() {
  const cur = S.current;
  const has = S.hasCurrent && cur;

  const img = $('#npImg');
  const src = has ? (cur.thumb ? thumbAt(cur.thumb, 120) : letterTile(cur.title)) : '';
  if (src) {
    if (img.getAttribute('src') !== src) img.setAttribute('src', src);
  } else if (img.hasAttribute('src')) {
    img.removeAttribute('src');
  }
  img.dataset.seed = has ? cur.title : '';

  if (has && cur.thumb && cur.videoId !== ambientId) {
    ambientId = cur.videoId;
    setAmbient(thumbAt(cur.thumb, 640));
  }

  $('#npTitle').textContent = has ? cur.title : 'Nothing playing';
  $('#npSub').textContent = has
    ? [cur.artist, cur.album].filter(Boolean).join('  ·  ') || '—'
    : 'Pick a track to begin';

  const vb = $('#btnVideo');
  vb.hidden = !has || IS_MOBILE;
  vb.classList.toggle('on', videoMode);
  vb.setAttribute('aria-pressed', videoMode ? 'true' : 'false');
  vb.textContent = videoMode ? 'Audio' : 'Video';
  vb.title = videoMode ? 'Back to the artwork' : 'Watch the video';

  // The bar thumbnail becomes the video itself while video mode is on, and the
  // button goes 16:9 so the picture fills it rather than shrinking inside a
  // square.
  const barVid = $('#npBarVideo');
  const barImg = $('#npImg');
  const barArt = $('#npArt');
  if (barVid) barVid.hidden = !(videoMode && has);
  if (barImg) barImg.hidden = videoMode && has;
  if (barArt) barArt.classList.toggle('is-video', videoMode && has);

  $('#npArt').classList.toggle('playing', S.transport === 'playing');

  const playing = S.transport === 'playing';
  const wantsPlay = playing || S.transport === 'loading';
  const btn = $('#btnPlay');
  btn.classList.toggle('is-playing', wantsPlay);
  btn.classList.toggle('is-loading', S.transport === 'loading');
  btn.title = wantsPlay ? 'Pause' : 'Play';
  btn.setAttribute('aria-label', wantsPlay ? 'Pause' : 'Play');

  $('#btnShuffle').classList.toggle('on', !!S.shuffle);
  $('#btnShuffle').setAttribute('aria-pressed', S.shuffle ? 'true' : 'false');

  const rep = $('#btnRepeat');
  rep.classList.toggle('on', S.repeat !== 0);
  rep.classList.toggle('is-one', S.repeat === 2);
  rep.title = ['Repeat off', 'Repeat all', 'Repeat one'][S.repeat];
  rep.setAttribute('aria-pressed', S.repeat !== 0 ? 'true' : 'false');

  $('#btnNext').disabled = !(S.queueCount > 0 || S.playlistActive);

  $('#volume').value = S.volume;
  setFill($('#volume'), S.volume);
  $('#volNum').textContent = S.volume;

  const dur = audio.duration && isFinite(audio.duration) ? audio.duration : has ? cur.durationSec : 0;
  $('#tDur').textContent = fmt(dur);
}

function setFill(input, pct) {
  if (!input) return;
  input.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct || 0))}%`);
}

function viewSignature() {
  if (!S) return '';
  switch (S.view) {
    case 'search': return `search:${S.results.length}:${S.status}:${S.artistHit?.browseId || ''}`;
    case 'artist': return `ar:${artistDetail?.id || ''}:${artistDetail?.loading ? 1 : 0}:${artistDetail?.tracks?.length ?? -1}:${(S.selectedArtists || []).includes(artistDetail?.name) ? 1 : 0}`;
    case 'mix': return `mix:${S.mix?.length}:${S.mixLoading}:${S.selectedArtists.join(',')}`;
    case 'playlists': return `pl:${plDetail?.id || ''}:${plDetail?.tracks?.length ?? -1}:${S.playlists.length}`;
    case 'queue': return `q:${S.queueCount}:${S.current?.videoId || ''}:${S.transport}`;
    case 'lyrics': return `ly:${S.current?.videoId || ''}:${S.lyrics?.source || ''}:${S.lyrics?.lines?.length || 0}:${videoMode ? 1 : 0}:${S.lyricsPending || lyricsSwitching ? 1 : 0}`;
    case 'now': return `now:${S.current?.videoId || ''}:${videoMode ? 1 : 0}`;
    case 'download': return `dl:${dlState}:${dlInfo?.version || ''}:${dlPct}`;
    default: return `home:${S.picks.length}:${S.jump.length}:${CAT.trending.length}:${S.mixCount}`;
  }
}

function renderView() {
  const sig = viewSignature();
  if (sig === lastViewSig) {
    refreshLiveBits();
    return;
  }
  lastViewSig = sig;

  const view = $('#view');
  const scroll = $('#content').scrollTop;

  switch (S.view) {
    case 'search': view.innerHTML = renderSearchView(); break;
    case 'artist': view.innerHTML = renderArtistView(); break;
    case 'mix': view.innerHTML = renderMixView(); break;
    case 'playlists': view.innerHTML = renderPlaylistsView(); break;
    case 'queue': view.innerHTML = renderQueueView(); break;
    case 'lyrics': view.innerHTML = renderLyricsView(); break;
    case 'now': view.innerHTML = renderNowView(); break;
    case 'download': view.innerHTML = renderDownloadView(); break;
    default: view.innerHTML = renderHomeView(); break;
  }


  $('#content').scrollTop = scroll;
  lyrLineNodes = S.view === 'lyrics' ? [...document.querySelectorAll('.lyr-line')] : [];
  mountVideo();
  refreshLiveBits();
}

function refreshLiveBits() {
  if (S.view === 'lyrics') updateLyricHighlight(true);
  if (S.view === 'queue') {
    const bar = $('.now-card .mini-bar i');
    if (bar && audio.duration) bar.style.width = `${(audio.currentTime / audio.duration) * 100}%`;
  }
}

function trackRow(t, i, opts = {}) {
  const isCurrent = S.current && S.current.videoId === t.videoId;
  const actions = [];
  const playAct = opts.playlistId ? 'plplayat' : opts.queueMode ? 'queueplay' : 'play';

  if (opts.playlistId) {
    actions.push(
      `<button class="icon-btn act-move" data-act="plup" data-i="${i}" title="Move up" aria-label="Move up">${icon('up')}</button>`,
      `<button class="icon-btn act-move" data-act="pldown" data-i="${i}" title="Move down" aria-label="Move down">${icon('down')}</button>`,
      `<button class="icon-btn" data-act="plremove" data-i="${i}" title="Remove" aria-label="Remove from playlist">${icon('close')}</button>`,
    );
  } else {
    actions.push(
      `<button class="icon-btn" data-act="queue" data-i="${i}" title="Add to queue" aria-label="Add to queue">${icon('plus')}</button>`,
      `<button class="icon-btn" data-act="addpl" data-i="${i}" title="Add to playlist" aria-label="Add to playlist">${icon('list')}</button>`,
    );
  }

  return `
    <div class="row ${isCurrent ? 'on is-current' : ''}" style="--i:${i}" data-act="${playAct}" data-i="${i}" tabindex="0" role="button" aria-label="Play ${esc(t.title)}">
      <div class="r-idx">${isCurrent ? '<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span>' : i + 1}</div>
      <div class="r-art">${art(t.thumb, t.title, '', 120)}<span class="play-hint">${icon('play')}</span></div>
      <div class="r-main">
        <div class="r-title">${esc(t.title)}</div>
        <div class="r-sub">${esc(t.artist || 'Unknown artist')}</div>
      </div>
      <div class="r-album">${esc(t.album || t.plays || '')}</div>
      <div class="r-dur">${t.durationSec ? fmt(t.durationSec) : '—'}</div>
      <div class="r-act">${actions.join('')}</div>
    </div>`;
}

function trackCard(t, i) {
  return `
    <button class="card" style="--i:${i}" data-act="play" data-i="${i}">
      <div class="card-art">${art(t.thumb, t.title, '', 320)}<span class="card-play">${icon('play')}</span></div>
      <div class="card-title">${esc(t.title)}</div>
      <div class="card-sub">${esc(t.artist || '')}</div>
    </button>`;
}

function mosaic(p) {
  const thumbs = (p.thumbs || []).filter(Boolean);
  if (!thumbs.length) return `<div class="mosaic one"><img src="${letterTile(p.name)}" alt=""></div>`;
  if (thumbs.length === 1) return `<div class="mosaic one">${art(thumbs[0], p.name, '', 320)}</div>`;
  const cells = [];
  for (let i = 0; i < 4; i++) {
    cells.push(thumbs[i] ? art(thumbs[i], p.name, '', 320) : '<div class="blank"></div>');
  }
  return `<div class="mosaic">${cells.join('')}</div>`;
}

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return 'Still up';
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

let dlState = 'idle'; // idle | preparing | downloading | complete | error
let dlInfo = null;
let dlPct = 0;
let dlLoaded = 0;
let dlTotal = 0;
let dlError = '';
let dlBusy = false;
let dlObjectUrl = '';

function fmtMb(n) {
  const bytes = Math.max(0, Number(n) || 0);
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) {
    const gb = mb / 1024;
    return gb >= 1 ? `${gb.toFixed(gb >= 10 ? 0 : 1)} GB` : `${Math.round(mb)} MB`;
  }
  return `${mb.toFixed(1)} MB`;
}

async function loadDownloadInfo() {
  if (dlInfo) return dlInfo;
  try {
    const res = await fetch('/api/download-info');
    if (res.ok) {
      const data = await res.json();
      if (data?.url) dlInfo = data;
    }
  } catch {}
  if (!dlInfo) {
    dlInfo = {
      version: '1.0.2',
      name: 'Esmeringhoy_1.0.2_x64-setup.exe',
      size: 4891124,
      url: 'https://github.com/yekigarcia79-arch/Esmeringhoy-Exe/releases/download/v1.0.2/Esmeringhoy_1.0.2_x64-setup.exe',
    };
  }
  return dlInfo;
}

function renderDownloadView() {
  viewList = [];
  viewCtx = {};
  if (!dlInfo) loadDownloadInfo().then(() => { if (S.view === 'download') { lastViewSig = ''; renderView(); } });

  const info = dlInfo || {};
  const versionLabel = info.version ? `v${esc(info.version)}` : '—';
  const nameLabel = info.name ? esc(info.name) : 'setup.exe';
  const sizeLabel = info.size ? fmtMb(info.size) : '—';
  let body = '';
  if (dlState === 'idle') {
    body = `
      <button class="btn primary dl-cta" data-act="dlstart">${icon('download')} Download for Windows</button>
      <p class="dl-file">${nameLabel}</p>`;
  } else if (dlState === 'preparing') {
    body = `
      <div class="dl-status">Preparing your download…</div>
      <div class="meter" role="progressbar" aria-label="Preparing download"><span class="is-indeterminate"></span></div>
      <p class="strip-meta">Identifying the installer…</p>`;
  } else if (dlState === 'downloading') {
    body = `
      <div class="dl-status">Your installer is being prepared</div>
      <div class="dl-file">${esc(info.name || 'setup.exe')}</div>
      <div class="meter dl-meter" role="progressbar" aria-label="Download progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${dlPct}"><span id="dlBar" style="width:${dlPct}%"></span></div>
      <div class="dl-pct" id="dlPct">${dlTotal > 0 ? `${dlPct}% · ${fmtMb(dlLoaded)} of ${fmtMb(dlTotal)}` : `${fmtMb(dlLoaded)} downloaded`}</div>
      <p class="strip-meta">Please don't close this page</p>`;
  } else if (dlState === 'complete') {
    body = `
      <div class="dl-done">${icon('check')}</div>
      <div class="dl-status">Download complete</div>
      <p class="strip-meta">${esc(info.name || 'setup.exe')} has been downloaded. Run it to install Esmeringhoy.</p>
      <div class="pl-actions dl-actions">
        <button class="btn" data-act="dlstart">Download again</button>
      </div>`;
  } else {
    body = `
      <div class="dl-status dl-error">Download failed</div>
      <p class="strip-meta">${esc(dlError || 'Something went wrong. Check your connection and try again.')}</p>
      <div class="pl-actions dl-actions">
        <button class="btn primary" data-act="dlstart">Retry download</button>
      </div>`;
  }

  return `
    <div class="dl-portal" role="region" aria-label="Download Esmeringhoy for Windows">
      <div class="dl-portal-main">
        <img class="dl-mark" src="/img/mark.jpg" alt="" width="56" height="56">
        <p class="eyebrow">Esmeringhoy for Windows</p>
        <h1>Download Esmeringhoy</h1>
        <p class="dl-sub">The standalone desktop player — same catalogue, same
          account, same queue as the web player, in its own window.</p>
        <ul class="dl-specs" aria-label="Installer details">
          <li><span>Version</span><strong>${versionLabel}</strong></li>
          <li><span>File</span><strong class="dl-spec-file" title="${nameLabel}">${nameLabel}</strong></li>
          <li><span>Size</span><strong>${sizeLabel}</strong></li>
          <li><span>System</span><strong>Windows 10/11 · 64-bit</strong></li>
        </ul>
      </div>
      <div class="dl-portal-action">${body}</div>
    </div>
    <p class="dl-foot">The official installer, hosted on GitHub Releases.
      Your account, playlists and cache stay untouched by updating.</p>`;
}

async function startDownload() {
  if (dlBusy) return;
  dlBusy = true;
  dlError = '';
  dlPct = 0;
  dlLoaded = 0;
  dlTotal = Number(dlInfo?.size) || 0;
  dlState = 'preparing';
  lastViewSig = '';
  renderView();

  try {
    const info = await loadDownloadInfo();
    dlTotal = Number(info.size) || 0;
    dlState = 'downloading';
    lastViewSig = '';
    renderView();

    // Same-origin proxy: a cross-origin fetch() to github.com dies on
    // CORS (no Access-Control-Allow-Origin on the asset redirect), so the
    // binary always comes through /api/download on this domain.
    const res = await fetch('/api/download');
    if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
    const totalHeader = Number(res.headers.get('content-length')) || 0;
    if (totalHeader > 0) dlTotal = totalHeader;

    const reader = res.body.getReader();
    const chunks = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      dlLoaded = received;
      if (dlTotal > 0) {
        const pct = Math.min(100, Math.floor((received / dlTotal) * 100));
        if (pct !== dlPct) {
          dlPct = pct;
          const bar = $('#dlBar');
          if (bar) bar.style.width = `${pct}%`;
          const pctEl = $('#dlPct');
          if (pctEl) pctEl.textContent = `${pct}% · ${fmtMb(received)} of ${fmtMb(dlTotal)}`;
        }
      } else {
        const pctEl = $('#dlPct');
        if (pctEl) pctEl.textContent = `${fmtMb(received)} downloaded`;
      }
    }

    if (dlTotal > 0 && received === 0) throw new Error('empty response');
    const blob = new Blob(chunks, { type: 'application/octet-stream' });
    if (dlObjectUrl) URL.revokeObjectURL(dlObjectUrl);
    dlObjectUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = dlObjectUrl;
    a.download = info.name || 'setup.exe';
    document.body.appendChild(a);
    a.click();
    a.remove();
    dlPct = 100;
    dlState = 'complete';
  } catch (e) {
    console.error('[download]', e?.message || e);
    dlState = 'error';
    dlError = e?.name === 'AbortError' ? 'The download was interrupted.' : 'The download could not be completed.';
  } finally {
    dlBusy = false;
    if (S?.view === 'download') {
      lastViewSig = '';
      renderView();
    }
  }
}

function renderHomeView() {
  const picks = S.picks || [];
  const jump = S.jump || [];
  const trend = CAT.trending || [];

  viewList = [...picks, ...jump, ...trend];
  viewCtx = {};

  const pickBase = 0;
  const jumpBase = picks.length;
  const trendBase = picks.length + jump.length;

  const heroLine = S.mixCount
    ? `${S.selectedArtists.length} artists, ${S.mixCount} tracks, interleaved so no two neighbours repeat.`
    : 'Pick a few artists and Esmeringhoy builds a mix — one search each, then interleaved.';

  let featureIdx = -1;
  if (picks.length) featureIdx = 0;
  else if (trend.length) featureIdx = trendBase;
  const feature = featureIdx >= 0 ? viewList[featureIdx] : null;

  let html = `
    <header class="hero ${feature ? 'has-feature' : ''}">
      <div class="hero-copy">
        <p class="eyebrow">${esc(CAT.countryName || 'Worldwide')}</p>
        <h1>${greeting()}.</h1>
        <p>${esc(heroLine)}</p>
        <div class="pl-actions">
          <button class="btn primary" data-act="view" data-v="mix">${S.mixCount ? 'Open your mix' : 'Build a mix'}</button>
          <button class="btn" data-act="view" data-v="queue">Queue${S.queueCount ? ` · ${S.queueCount}` : ''}</button>
        </div>
      </div>
      ${feature ? `
        <button class="hero-art" data-act="play" data-i="${featureIdx}" aria-label="Play ${esc(feature.title)}">
          <span class="ha-frame">
            ${art(feature.thumb, feature.title, '', 640)}
            <span class="ha-play">${icon('play')}</span>
          </span>
          <span class="ha-cap">${esc(feature.title)} — ${esc(feature.artist || '')}</span>
        </button>` : ''}
    </header>`;

  if (picks.length) {
    html += `
      <div class="sec"><div><h2>Made for you</h2><p class="sub">Ordered by what you actually finish.</p></div><span class="sec-meta">${picks.length}</span></div>
      <div class="cards">${picks.map((t, i) => trackCard(t, pickBase + i)).join('')}</div>`;
  }

  if (jump.length) {
    html += `
      <div class="sec"><div><h2>Jump back in</h2></div><span class="sec-meta">recent</span></div>
      <div class="cards">${jump.map((t, i) => trackCard(t, jumpBase + i)).join('')}</div>`;
  }

  if (trend.length) {
    html += `
      <div class="sec"><div><h2>Quick picks</h2><p class="sub">${esc(CAT.countryName || 'Worldwide')} · refreshed per session</p></div><span class="sec-meta">${trend.length}</span></div>
      <div class="rows">${trend.map((t, i) => trackRow(t, trendBase + i)).join('')}</div>`;
  }

  if (!picks.length && !trend.length) {
    html += `<div class="empty" style="margin-top:34px"><div class="big">Nothing loaded yet</div><div>Search for something above, or build a mix from artists.</div></div>`;
  }

  return html;
}

function renderSearchView() {
  viewList = S.results || [];
  viewCtx = {};

  const hit = S.artistHit;
  const card = hit ? `
    <button class="artist-hit" data-act="artist" data-id="${esc(hit.browseId)}">
      <span class="artist-hit-art">${art(hit.thumb, hit.name, '', 160)}</span>
      <span class="artist-hit-main">
        <span class="artist-hit-kicker">Artist</span>
        <span class="artist-hit-name">${esc(hit.name)}</span>
        ${hit.note ? `<span class="artist-hit-note">${esc(hit.note)}</span>` : ''}
      </span>
      <span class="artist-hit-go">Open</span>
    </button>` : '';

  if (S.searching && !viewList.length) {
    return `<div class="sec"><div><h2>Results</h2><p class="sub">Searching…</p></div></div>
      <div class="rows">${skeletonRows(8)}</div>`;
  }

  if (!viewList.length) {
    return `${card}
      <div class="sec"><div><h2>Search</h2><p class="sub">Nothing here yet.</p></div></div>
      <div class="empty"><div class="big">No results</div><div>Try a song title, an artist, or an album.</div></div>`;
  }
  return `
    ${card}
    <div class="sec"><div><h2>Results</h2><p class="sub">${esc(S.searching ? 'Searching…' : S.status)}</p></div><span class="sec-meta">${viewList.length}</span></div>
    <div class="rows">${viewList.map((t, i) => trackRow(t, i)).join('')}</div>`;
}

function renderArtistView() {
  const a = artistDetail;
  const tracks = a?.tracks || [];
  const videos = a?.videos || [];

  // Video cards index into the same list as the song rows, so one click
  // handler plays either.
  viewList = [...tracks, ...videos];
  viewCtx = {};

  if (!a || a.loading) {
    return `<div class="sec"><div><h2>Artist</h2><p class="sub">Loading…</p></div></div>
      <div class="rows">${skeletonRows(6)}</div>`;
  }

  if (a.error) {
    return `<button class="btn ghost" data-act="artistback" style="margin-bottom:20px">${icon('back')} Back</button>
      <div class="empty"><div class="big">${esc(a.error)}</div><div>Try the search again.</div></div>`;
  }

  const albums = a.albums || [];
  // Following an artist is what puts their tracks in the mix, so the button
  // reads the same list the mix is built from.
  const followed = (S?.selectedArtists || []).includes(a.name);

  return `
    <button class="btn ghost" data-act="artistback" style="margin-bottom:22px">${icon('back')} Back to search</button>
    <header class="artist-hero">
      <div class="artist-portrait">${art(a.thumb, a.name, '', 400)}</div>
      <div class="artist-info">
        <p class="eyebrow">Artist</p>
        <h1>${esc(a.name)}</h1>
        ${a.description ? `<p class="artist-desc">${esc(a.description)}</p>` : ''}
        <div class="chips">
          ${tracks.length ? `<span class="chip solid">${tracks.length} top tracks</span>` : ''}
          ${videos.length ? `<span class="chip">${videos.length} videos</span>` : ''}
          ${albums.length ? `<span class="chip">${albums.length} releases</span>` : ''}
        </div>
        <div class="pl-actions">
          ${tracks.length ? `<button class="btn primary" data-act="artistplay">Play top songs</button>` : ''}
          <button class="btn ${followed ? 'on' : ''}" data-act="artistfollow"
            aria-pressed="${followed ? 'true' : 'false'}"
            title="${followed ? 'Stop following' : 'Add to your mix'}">${followed ? 'Following' : 'Follow'}</button>
        </div>
      </div>
    </header>
    ${tracks.length ? `
      <div class="sec"><div><h2>Top songs</h2></div><span class="sec-meta">${tracks.length}</span></div>
      <div class="rows">${tracks.map((t, i) => trackRow(t, i)).join('')}</div>` : ''}
    ${videos.length ? `
      <div class="sec"><div><h2>Music videos</h2><p class="sub">The video's own artwork — audio plays here</p></div><span class="sec-meta">${videos.length}</span></div>
      <div class="videos">${videos.map((v, i) => `
        <button class="video-card" style="--i:${i}" data-act="play" data-i="${tracks.length + i}" aria-label="Play ${esc(v.title)}">
          <span class="video-thumb">${art(v.thumb, v.title, '', 480)}<span class="video-play">${icon('play')}</span></span>
          <span class="video-title">${esc(v.title)}</span>
          <span class="video-sub">${esc(v.plays || v.artist || '')}</span>
        </button>`).join('')}</div>` : ''}
    ${albums.length ? `
      <div class="sec"><div><h2>Albums &amp; singles</h2><p class="sub">Tap one to play it</p></div><span class="sec-meta">${albums.length}</span></div>
      <div class="cards">${albums.map((al, i) => `
        <button class="card" style="--i:${i}" data-act="album" data-id="${esc(al.id)}">
          <div class="card-art">${art(al.thumb, al.title, '', 320)}<span class="card-play">${icon('play')}</span></div>
          <div class="card-title">${esc(al.title)}</div>
          <div class="card-sub">${esc(al.year || al.section || '')}</div>
        </button>`).join('')}</div>` : ''}
  `;
}

async function openArtist(id) {
  artistDetail = { id, loading: true, tracks: [], albums: [] };
  if (S) S.view = 'artist';
  setPath(`/artist/${encodeURIComponent(id)}`);
  lastViewSig = '';
  renderView();
  send('setView', { view: 'artist' }, { silent: true });

  try {
    const res = await fetch(`/api/artist/${encodeURIComponent(id)}`);
    const data = await res.json().catch(() => null);
    if (!res.ok || !data) throw new Error('failed');
    artistDetail = data;
  } catch {
    artistDetail = { id, error: 'Could not load that artist.', tracks: [], albums: [] };
  }

  lastViewSig = '';
  if (S?.view === 'artist') renderView();
}

async function openAlbum(id) {
  if (IS_MOBILE) {
    openAppSheet();
    return;
  }
  try {
    const res = await fetch(`/api/album/${encodeURIComponent(id)}`);
    const alb = await res.json().catch(() => null);
    if (!res.ok || !alb?.tracks?.length) throw new Error('empty');
    toast(`Playing ${alb.title || 'album'}`);
    send('playList', { tracks: alb.tracks });
  } catch {
    toast('Could not load that album');
  }
}

function renderMixView() {
  const mix = S.mix || [];
  viewList = mix;
  viewCtx = {};

  const chips = S.selectedArtists.map((a) => `<span class="chip">${esc(a)}</span>`).join('');

  if (S.artistGate) {
    return `<div class="sec"><div><h2>Your mix</h2><p class="sub">Choose the artists this is built from.</p></div></div>
      <div class="empty"><div class="big">No artists picked</div><div>Use “Change artists” to choose some.</div>
      <div style="margin-top:18px"><button class="btn primary" data-act="changeArtists">Pick artists</button></div></div>`;
  }

  let html = `
    <header class="hero">
      <p class="eyebrow">Your mix</p>
      <h1>${S.selectedArtists.length || 0} artists, interleaved</h1>
      <div class="chips">${chips || '<span class="chip">none yet</span>'}</div>
      <div class="pl-actions">
        <button class="btn primary" data-act="playMix" ${mix.length ? '' : 'disabled'}>Play mix</button>
        <button class="btn" data-act="changeArtists">Change artists</button>
        <button class="btn ghost" data-act="rebuildMix" ${S.mixLoading ? 'disabled' : ''}>${S.mixLoading ? 'Rebuilding…' : 'Rebuild'}</button>
      </div>
    </header>`;

  if (S.mixLoading) {
    html += `<div class="sec"><div><h2>${esc(S.status)}</h2></div></div><div class="rows">${skeletonRows(6)}</div>`;
    return html;
  }

  if (!mix.length) {
    html += `<div class="empty" style="margin-top:30px"><div class="big">Mix is empty</div><div>Nothing came back for that selection. Try rebuilding.</div></div>`;
    return html;
  }

  html += `
    <div class="sec"><div><h2>Tracks</h2><p class="sub">${S.mixLoading ? esc(S.status) : `${S.selectedArtists.length} artists × ${S.perArtist} tracks, round-robin`}</p></div><span class="sec-meta">${mix.length}</span></div>
    <div class="rows">${mix.map((t, i) => trackRow(t, i)).join('')}</div>`;
  return html;
}

function skeletonRows(n) {
  return Array.from({ length: n }, () =>
    `<div class="row"><div class="r-idx"></div><div class="r-art sk"></div>
     <div class="r-main"><div class="sk" style="height:11px;width:46%"></div>
     <div class="sk" style="height:9px;width:28%;margin-top:7px"></div></div></div>`).join('');
}

// --- loading a playlist out of a file --------------------------------------

let importBusy = false;
let importAbort = false;

function importProgress(done, total, label) {
  const run = $('#plLoadRun');
  if (!run) return;
  run.hidden = false;

  const pct = total ? Math.round((done / total) * 100) : 0;
  const text = $('#plLoadText');
  const num = $('#plLoadPct');
  const bar = $('#plLoadBar');
  if (text) text.textContent = label || `Matching ${done} of ${total}…`;
  if (num) num.textContent = `${pct}%`;
  if (bar) bar.style.width = `${pct}%`;
}

// A playlist file is matched ten rows at a time: every request stays short
// enough to finish, and the page can show how far along it is.
async function matchAndSave(rows, name, skipped = 0) {
  importBusy = true;
  importAbort = false;
  importProgress(0, rows.length, `Matching 0 of ${rows.length}…`);

  const tracks = [];
  const misses = [];
  const BATCH = 10;

  try {
    for (let i = 0; i < rows.length; i += BATCH) {
      if (importAbort) break;

      const chunk = rows.slice(i, i + BATCH).map((r) => ({ t: r.title, a: r.artist, d: r.dur }));
      const res = await fetch('/api/import/match', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rows: chunk }),
      });

      if (!res.ok) {
        const why = await res.json().catch(() => ({}));
        throw new Error(why.error || `Lookup failed (${res.status})`);
      }

      const data = await res.json();
      tracks.push(...(data.tracks || []));
      misses.push(...(data.misses || []));
      importProgress(Math.min(rows.length, i + BATCH), rows.length);
    }

    if (importAbort) {
      toast('Import cancelled');
      return;
    }
    if (!tracks.length) {
      toast('Nothing could be matched');
      return;
    }

    importProgress(rows.length, rows.length, 'Saving…');

    const snap = await send('playlistImport', { name, tracks });
    const id = snap?.lastPlaylistId;

    const lost = misses.length + skipped;
    toast(`Loaded ${tracks.length} track${tracks.length === 1 ? '' : 's'}${lost ? ` · ${lost} not found` : ''}`);

    if (id) {
      const res = await fetch(`/api/playlist/${encodeURIComponent(id)}`);
      plDetail = res.ok ? await res.json() : null;
      lastViewSig = '';
      renderView();
    }
  } catch (err) {
    toast(err?.message || 'Import failed');
  } finally {
    importBusy = false;
    const run = $('#plLoadRun');
    if (run) run.hidden = true;
    const bar = $('#plLoadBar');
    if (bar) bar.style.width = '0%';
    const input = $('#plFile');
    if (input) input.value = '';
  }
}

async function importPlaylistFile(file) {
  if (!file || importBusy) return;

  const text = await file.text().catch(() => '');
  const { rows, skipped } = parsePlaylistExport(text);
  if (!rows.length) {
    toast('No tracks found in that file');
    return;
  }

  // A CSV carries no playlist name of its own; Exportify saves the file under
  // the playlist's name, so the file name is the best guess.
  const name = file.name.replace(/\.[^.]+$/, '').trim().slice(0, 60) || 'From Spotify';
  await matchAndSave(rows, name, skipped);
}

async function importPlaylistUrl(url) {
  if (importBusy) return;
  const link = String(url || '').trim();
  if (!link) {
    toast('Paste a Spotify playlist link first');
    return;
  }

  importBusy = true;
  try {
    importProgress(0, 1, 'Reading playlist…');
    const res = await fetch('/api/import/spotify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: link }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(data.error || `Could not read that playlist (${res.status})`);
      return;
    }
    const rows = Array.isArray(data.rows) ? data.rows : [];
    if (!rows.length) {
      toast('No tracks found in that playlist');
      return;
    }
    importBusy = false;
    await matchAndSave(rows, data.name || 'From Spotify');
  } catch {
    toast('Could not read that playlist');
  } finally {
    importBusy = false;
    const run = $('#plLoadRun');
    if (run) run.hidden = true;
  }
}

// The drop zone is rebuilt with the view, so the picker and the drag target are
// handled at the document rather than bound per render.
document.addEventListener('change', (e) => {
  if (e.target?.id === 'plFile') importPlaylistFile(e.target.files?.[0]);
});

document.addEventListener('keydown', (e) => {
  if (e.target?.id === 'plUrl' && e.key === 'Enter') {
    e.preventDefault();
    importPlaylistUrl(e.target.value || '');
  }
});

document.addEventListener('dragover', (e) => {
  if (!e.target.closest?.('#plLoad')) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});

document.addEventListener('drop', (e) => {
  if (!e.target.closest?.('#plLoad')) return;
  e.preventDefault();
  const file = e.dataTransfer?.files?.[0];
  if (file) importPlaylistFile(file);
});

function renderPlaylistsView() {
  if (plDetail) {
    viewList = plDetail.tracks || [];
    viewCtx = { playlistId: plDetail.id };

    const dur = totalDuration(viewList);
    const created = plDetail.createdAt
      ? new Date(plDetail.createdAt * 1000).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })
      : '';

    let html = `
      <button class="btn ghost" data-act="plback" style="margin-bottom:22px">${icon('back')} All playlists</button>
      <header class="pl-hero">
        <div class="pl-cover">${mosaic({ thumbs: (plDetail.tracks || []).slice(0, 4).map((t) => t.thumb), name: plDetail.name })}</div>
        <div class="pl-info">
          <p class="eyebrow">Playlist</p>
          <h1>${esc(plDetail.name)}</h1>
          <div class="chips">
            <span class="chip solid">${viewList.length} tracks</span>
            ${dur ? `<span class="chip">${fmt(dur)}</span>` : ''}
            ${created ? `<span class="chip">${esc(created)}</span>` : ''}
          </div>
          <div class="pl-actions">
            <button class="btn primary" data-act="plplay" ${viewList.length ? '' : 'disabled'}>Play</button>
            <button class="btn" data-act="plshuffle" ${viewList.length ? '' : 'disabled'}>Shuffle &amp; play</button>
            <button class="btn ghost" data-act="plrename">Rename</button>
            <button class="btn ghost" data-act="pldelete">Delete</button>
          </div>
        </div>
      </header>`;

    if (!viewList.length) {
      html += `<div class="empty" style="margin-top:30px"><div class="big">No tracks yet</div><div>Add songs with the playlist button on any track.</div></div>`;
    } else {
      html += `<div class="sec"><div><h2>Tracks</h2></div><span class="sec-meta">${viewList.length}</span></div>
        <div class="rows">${viewList.map((t, i) => trackRow(t, i, { playlistId: plDetail.id })).join('')}</div>`;
    }
    return html;
  }

  const lists = S.playlists || [];
  viewList = [];
  viewCtx = {};

  let html = `
    <header class="hero">
      <p class="eyebrow">Collections</p>
      <h1>Playlists</h1>
      <p>Kept on the machine that runs the server. Deleting a playlist never touches playback or the queue.</p>
    </header>
    <div class="sec"><div><h2>New playlist</h2></div></div>
    <form class="pl-new" id="plNewForm" style="display:flex;gap:8px;max-width:460px">
      <input id="plNewName" placeholder="Name it" maxlength="60" aria-label="New playlist name"
        style="flex:1;min-width:0;background:var(--surface-2);border:1px solid var(--line);border-radius:999px;padding:9px 16px;font-size:13px">
      <button class="btn primary" type="submit">Create</button>
    </form>

    <div class="sec" style="margin-top:34px"><div>
      <h2>Load from Spotify</h2>
      <p class="sub">Paste a public playlist link, or export any playlist with <a class="link" href="https://exportify.net" target="_blank" rel="noopener">Exportify</a> and drop the CSV here. Each track is matched to something this player can stream.</p>
    </div></div>
    <div class="pl-load" id="plLoad">
      <input type="file" id="plFile" accept=".csv,text/csv,.json,application/json,.txt" hidden>
      <div class="pl-url-row">
        <input id="plUrl" type="url" placeholder="Paste a Spotify playlist link…" autocomplete="off" spellcheck="false" aria-label="Spotify playlist link">
        <button type="button" class="btn sm" data-act="plurl">Load link</button>
      </div>
      <div class="pl-drop-sep">or</div>
      <button type="button" class="pl-drop" data-act="plpick">
        <span class="pl-drop-big">Choose a CSV</span>
        <span class="pl-drop-sub">or drop the file on this box</span>
      </button>
      <div class="pl-load-run" id="plLoadRun" hidden>
        <div class="pl-load-line"><span id="plLoadText">Matching…</span><span id="plLoadPct">0%</span></div>
        <div class="pl-load-bar"><i id="plLoadBar"></i></div>
        <button type="button" class="link" data-act="plcancel">Cancel</button>
      </div>
    </div>`;

  if (!lists.length) {
    html += `<div class="empty" style="margin-top:34px"><div class="big">No playlists yet</div><div>Name one above, then add tracks with the playlist button on any song.</div></div>`;
  } else {
    html += `<div class="sec"><div><h2>All playlists</h2></div><span class="sec-meta">${lists.length}</span></div>
      <div class="cards">${lists.map((p, i) => `
        <button class="card" style="--i:${i}" data-act="plopen" data-id="${esc(p.id)}">
          <div class="card-art">${mosaic(p)}</div>
          <div class="card-title">${esc(p.name)}</div>
          <div class="card-sub">${p.count} track${p.count === 1 ? '' : 's'}${p.duration ? ' · ' + fmt(p.duration) : ''}</div>
        </button>`).join('')}</div>`;
  }
  return html;
}

function renderQueueView() {
  const q = S.queue || [];
  viewList = q;
  viewCtx = {};

  const cur = S.current;
  let now;
  if (cur) {
    now = `
      <div class="now-card">
        <div class="now-card-art">${art(cur.thumb, cur.title, '', 480)}</div>
        <div class="now-card-body">
          <div class="now-card-label">${S.transport === 'playing' ? 'Now playing' : S.transport === 'paused' ? 'Paused' : 'Up next'}</div>
          <div class="now-card-title">${esc(cur.title)}</div>
          <div class="now-card-sub">${esc([cur.artist, cur.album].filter(Boolean).join(' · '))}</div>
          <div class="mini-bar"><i></i></div>
          <div class="pl-actions" style="margin-top:14px">
            <button class="btn primary" data-act="togglePlay">${S.transport === 'playing' ? 'Pause' : 'Play'}</button>
            <button class="btn" data-act="next">Next</button>
          </div>
        </div>
      </div>`;
  } else {
    now = `<div class="now-card"><div class="now-card-body">
      <div class="now-card-label">Nothing playing</div>
      <div class="now-card-title">Your queue starts here</div>
      <div class="now-card-sub">Pick anything from Home or your mix.</div>
      <div class="pl-actions" style="margin-top:14px"><button class="btn primary" data-act="view" data-v="mix">Browse your mix</button></div>
    </div></div>`;
  }

  return `
    <div class="sec"><div><h2>Queue</h2><p class="sub">${q.length} track${q.length === 1 ? '' : 's'}${q.length ? ' · radio continues after these' : ''}</p></div>
      <span class="sec-meta">${q.length ? `<button class="link" data-act="qclear">Clear</button>` : ''}</span></div>
    <div class="q-layout">
      <div>${now}</div>
      <div>
        ${q.length
          ? `<div class="rows">${q.map((t, i) => trackRow(t, i, { queueMode: true })).join('')}</div>`
          : `<div class="empty"><div class="big">Queue is empty</div><div>Play a song and the radio fills it automatically.</div></div>`}
      </div>
    </div>`;
}

function renderLyricsView() {
  const lyr = S.lyrics || {};
  const cur = S.current;
  viewList = [];
  viewCtx = {};

  if (!cur) {
    return `<div class="lyrics-wrap single"><div class="lyrics-head"><div><p class="eyebrow">Lyrics</p><h2>Nothing playing</h2></div></div>
      <div class="lyr-empty">Play something and the lyrics arrive on their own.</div></div>`;
  }

  // Watching the video means watching, not reading. Nothing here, and nothing
  // on the Now view either.
  if (videoMode) {
    return `<div class="lyrics-wrap single">
      <div class="lyrics-head"><div><p class="eyebrow">Lyrics</p><h2>${esc(cur.title)}</h2></div></div>
      <div class="lyr-empty">Lyrics are off while the video is on. Switch back to Audio to read them.</div>
    </div>`;
  }

  // Blanking the pane is what made the switch look like a load. Keep the
  // lines that are already there and say so in the source label instead.
  const hasText = !!(lyr.synced && lyr.lines?.length) || !!lyr.plain;
  const busy = !!S.lyricsPending || lyricsSwitching;

  let body = '';
  if (busy && !hasText) {
    body = `<div class="lyr-empty">Looking for lyrics…</div>`;
  } else if (lyr.synced && lyr.lines?.length) {
    body = lyr.lines.map((l, i) => `<button class="lyr-line" tabindex="-1" title="Jump to this line" data-t="${l.t}" data-i="${i}">${esc(l.text)}</button>`).join('');
  } else if (lyr.plain) {
    body = lyr.plain.split('\n').filter((x) => x.trim()).map((x) => `<div class="lyr-line plain">${esc(x)}</div>`).join('');
  } else if (lyr.instrumental) {
    body = `<div class="lyr-empty">Instrumental — no lyrics to show.</div>`;
  } else if (lyr.notFound) {
    body = `<div class="lyr-empty">No lyrics found for this track.</div>`;
  } else {
    body = `<div class="lyr-empty">Looking for lyrics…</div>`;
  }

  return `
    <div class="lyrics-wrap">
      <aside class="lyr-side">
        <div class="lyr-art">${art(cur.thumb, cur.title, '', 640)}</div>
        <p class="eyebrow">${esc(lyr.sourceName || 'Lyrics')}${busy && hasText ? ' · switching…' : ''}</p>
        <h2>${esc(cur.title)}</h2>
        <p class="lyr-by">${esc(cur.artist || '')}${cur.album ? ` <em>·</em> ${esc(cur.album)}` : ''}</p>
        <div class="lyr-actions">
          <button class="btn ghost" data-act="lyrcycle"${busy ? ' disabled aria-busy="true"' : ''}>Try another source</button>
          <button class="btn ghost" data-act="lyrSources">Sources</button>
        </div>
      </aside>
      <section class="lyr-main">
        <div class="lyrics-body" id="lyrBody">${body}</div>
        <div class="lyr-tools">
          <span class="offset">
            Offset
            <button data-act="lyrminus" aria-label="Lyrics earlier">−0.5</button>
            <span id="lyrOffset">${(S.lyOffset || 0).toFixed(1)}s</span>
            <button data-act="lyrplus" aria-label="Lyrics later">+0.5</button>
          </span>
          <span style="margin-left:auto">${lyr.synced ? 'Synced' : lyr.plain ? 'Plain text' : '—'}</span>
        </div>
      </section>
    </div>`;
}

function renderNowView() {
  const cur = S.current;
  viewList = [];
  viewCtx = {};

  if (!cur) {
    return `<div class="empty" style="margin-top:40px"><div class="big">Nothing playing</div><div>Choose a track to see it here.</div></div>`;
  }

  const lyr = S.lyrics || {};
  const teaser = videoMode
    ? 'Lyrics are off while the video is on.'
    : lyr.synced && lyr.lines?.length
      ? lyr.lines.slice(0, 3).map((l) => esc(l.text)).join('<br>')
      : lyr.plain
        ? esc(lyr.plain.split('\n').slice(0, 3).join('\n'))
        : 'No lyrics yet.';

  const big = videoMode
    ? `<div class="np-big np-video-wrap"><video id="npVideo" muted playsinline preload="metadata"></video><span class="np-video-hint">Click for full screen</span></div>`
    : `<div class="np-big">${art(cur.thumb, cur.title, '', 640)}</div>`;

  return `
    <div class="np-view">
      ${big}
      <div class="np-info">
        <p class="eyebrow">${S.transport === 'playing' ? 'Now playing' : S.transport === 'paused' ? 'Paused' : 'Loaded'}</p>
        <h1>${esc(cur.title)}</h1>
        <p class="by">${esc(cur.artist || 'Unknown artist')}${cur.album ? `<em>·</em>${esc(cur.album)}` : ''}</p>
        <div class="pl-actions">
          <button class="btn primary" data-act="togglePlay">${S.transport === 'playing' ? 'Pause' : 'Play'}</button>
          <button class="btn" data-act="addplCur">Add to playlist</button>
          <button class="btn ghost" data-act="view" data-v="lyrics">Full lyrics</button>
        </div>
        <div class="np-lyric-teaser">${teaser}</div>
      </div>
    </div>`;
}

let lastLyricIdx = -2;
let lyrLineNodes = [];
let userScrolledAt = 0;
let glideRaf = 0;

window.addEventListener('resize', () => {
  resetSplitLyricLines();
  lastLyricIdx = -2;
  if (S?.view === 'lyrics') updateLyricHighlight(true);
});

// Scroll the lyric column ourselves instead of asking for behavior:'smooth'.
// The native version is a fixed ~300ms no matter how far the line has to
// travel, so a line that jumps half a page lurches; and with reduced motion
// on, `scroll-behavior: auto !important` in the stylesheet can override it
// into an instant snap. This eases over a distance-scaled duration and can be
// cancelled the moment the reader takes over.
function glideTo(box, top) {
  cancelAnimationFrame(glideRaf);
  const from = box.scrollTop;
  const to = Math.max(0, top);
  const dist = to - from;
  if (Math.abs(dist) < 1) return;

  const ms = Math.min(950, 420 + Math.abs(dist) * 0.6);
  const t0 = performance.now();
  // Ease in and out: a pure ease-out front-loads the movement, which reads as
  // a lurch on the first frame.
  const ease = (t) => (t < 0.5 ? 4 * t ** 3 : 1 - (-2 * t + 2) ** 3 / 2);

  const step = (now) => {
    const p = Math.min(1, (now - t0) / ms);
    box.scrollTop = from + dist * ease(p);
    if (p < 1) glideRaf = requestAnimationFrame(step);
  };
  glideRaf = requestAnimationFrame(step);
}

function resetSplitLyricLine(el) {
  if (!el || !el.dataset.layout) return;
  el.textContent = el.dataset.raw || el.textContent;
  el.classList.remove('split');
  delete el.dataset.layout;
  delete el.dataset.raw;
}

function resetSplitLyricLines() {
  document.querySelectorAll('.lyr-line[data-layout]').forEach(resetSplitLyricLine);
}

function splitLyricLine(el) {
  if (!el) return null;
  if (el.dataset.layout === 'single') return null;
  if (el.dataset.layout === 'split') {
    return [...el.querySelectorAll('.lyr-vline')];
  }

  const raw = el.textContent || '';
  el.dataset.raw = raw;
  const tokens = raw.split(/(\s+)/).filter(Boolean);
  if (!tokens.length) {
    el.dataset.layout = 'single';
    delete el.dataset.raw;
    return null;
  }

  el.innerHTML = tokens.map((token) => `<span class="lyr-word">${esc(token)}</span>`).join('');
  const words = [...el.querySelectorAll('.lyr-word')];
  const groups = [];
  let line = [];
  let currentTop = null;

  for (const word of words) {
    const top = word.offsetTop;
    if (currentTop === null || Math.abs(top - currentTop) < 4) {
      line.push(word.textContent || '');
      currentTop = currentTop ?? top;
    } else {
      groups.push(line.join(''));
      line = [word.textContent || ''];
      currentTop = top;
    }
  }
  if (line.length) groups.push(line.join(''));

  if (groups.length <= 1) {
    el.textContent = raw;
    el.dataset.layout = 'single';
    delete el.dataset.raw;
    return null;
  }

  el.innerHTML = groups
    .map((group) => `<span class="lyr-vline">${esc(group)}</span>`)
    .join('');
  el.dataset.layout = 'split';
  el.classList.add('split');
  return [...el.querySelectorAll('.lyr-vline')];
}

function setLyricLineProgress(el, p) {
  if (!el) return;
  const vlines = splitLyricLine(el);
  if (!vlines) {
    el.style.setProperty('--p', `${(Math.max(0, Math.min(1, p)) * 100).toFixed(1)}%`);
    return;
  }

  const weights = vlines.map((vline) => Math.max(1, (vline.textContent || '').trim().length));
  let remaining = Math.max(0, Math.min(1, p)) * weights.reduce((total, weight) => total + weight, 0);
  vlines.forEach((vline, i) => {
    const local = Math.max(0, Math.min(1, remaining / weights[i]));
    vline.style.setProperty('--p', `${(local * 100).toFixed(1)}%`);
    remaining -= weights[i];
  });
}

function updateLyricHighlight(force = false) {
  if (!S || S.view !== 'lyrics' || videoMode) return;
  const lyr = S.lyrics;
  if (!lyr?.synced || !lyr.lines?.length) return;

  const pos = audio.currentTime + (S.lyOffset || 0);
  let idx = -1;
  for (let i = 0; i < lyr.lines.length; i++) {
    if (lyr.lines[i].t <= pos) idx = i;
    else break;
  }
  const nodes = lyrLineNodes;
  if (!nodes.length) return;

  if (idx !== lastLyricIdx || force) {
    lastLyricIdx = idx;
    nodes.forEach((n, i) => {
      n.classList.toggle('now', i === idx);
      n.classList.toggle('past', i < idx);
      if (i !== idx) {
        n.style.removeProperty('--p');
        n.querySelectorAll('.lyr-vline').forEach((vline) => vline.style.removeProperty('--p'));
      }
    });

    const active = nodes[idx];
    if (active && Date.now() - userScrolledAt > 4000) {
      const box = $('#content');
      const r = active.getBoundingClientRect();
      const br = box.getBoundingClientRect();
      const delta = r.top - br.top - box.clientHeight / 2 + r.height / 2;
      glideTo(box, box.scrollTop + delta);
    }
  }

  // How far through the active line the song is. This runs every frame, not only
  // when the line changes, so the white edge sweeps with the vocal instead of
  // the whole line snapping to white.
  if (idx >= 0) {
    const line = lyr.lines[idx];
    const next = lyr.lines[idx + 1];
    const span = next ? Math.max(0.5, next.t - line.t) : 4;
    const p = Math.max(0, Math.min(1, (pos - line.t) / span));
    setLyricLineProgress(nodes[idx], p);
  }
}

let gateSig = '';

function renderGate() {
  const gate = $('#gate');
  if (!S) return;

  if (!S.artistGate) {
    gate.hidden = true;
    gateSig = '';
    return;
  }
  gate.hidden = false;

  if (activeTab !== 'country' && activeTab !== 'global') activeTab = 'country';
  document.querySelectorAll('.gate-tabs .tab').forEach((t) => {
    const on = t.dataset.tab === activeTab;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  const list = activeTab === 'country' ? CAT.country : CAT.global;
  const sig = `${activeTab}:${list.length}:${S.selectedArtists.join(',')}:${CAT.ready}`;
  if (sig === gateSig) return;
  gateSig = sig;

  $('#gateMeta').textContent = CAT.ready ? `${list.length} artists` : 'loading…';

  const sel = new Set(S.selectedArtists);
  $('#gateGrid').innerHTML = list.length
    ? list.map((a, i) => `
      <button class="tile ${sel.has(a.name) ? 'sel' : ''}" style="--i:${i}" data-artist="${esc(a.name)}" aria-pressed="${sel.has(a.name)}">
        <span class="tile-art">${art(a.thumb || thumbUrl(a.name), a.name, '', 240)}<span class="tile-tick">${icon('check')}</span></span>
        <span class="tile-name">${esc(a.name)}</span>
      </button>`).join('')
    : CAT.ready
      ? `<p class="gate-empty">No artists in this list right now. Try the other tab, or skip and search for anything.</p>`
      : skeletonTiles(12);

  $('#gateSum').textContent = S.selectedArtists.length
    ? `${S.selectedArtists.length} selected · ${S.perArtist} tracks each`
    : 'Nothing selected';
  $('#gateBuild').disabled = S.selectedArtists.length === 0;
  $('#gateBuild').textContent = S.selectedArtists.length
    ? `Build my mix · ${S.mixTotal} tracks`
    : 'Build my mix';
}

function skeletonTiles(n) {
  return Array.from({ length: n }, () => `
    <div class="tile"><span class="tile-art sk" style="border-radius:50%"></span>
    <span class="sk" style="width:64px;height:9px"></span></div>`).join('');
}

let modalTrack = null;

function openPlaylistModal(track) {
  if (!track) return;
  modalTrack = track;
  $('#plModal').hidden = false;

  $('#plTrack').innerHTML = `${art(track.thumb, track.title, '', 120)}<span>${esc(track.title)} — ${esc(track.artist || '')}</span>`;

  const lists = S.playlists || [];
  $('#plList').innerHTML = lists.length
    ? lists.map((p) => `
      <button class="sheet-row" data-plid="${esc(p.id)}">
        ${icon('list')}<span>${esc(p.name)}</span><em>${p.count}</em>
      </button>`).join('')
    : `<p style="color:var(--ink-3);font-size:12.5px;padding:8px 10px">No playlists yet — name one below.</p>`;

  $('#plName').value = '';
  setTimeout(() => $('#plName').focus(), 40);
}

function closePlaylistModal() {
  $('#plModal').hidden = true;
  modalTrack = null;
}

function renderSourceModal() {
  if (!S) return;
  const meta = S.lyricSourceMeta || [];
  const on = S.lyricSources || [];
  const byId = new Map(meta.map((m) => [m.id, m]));
  const rows = [];

  on.forEach((id, i) => {
    const m = byId.get(id) || { id, name: id, note: '' };
    rows.push(`
      <div class="src-row on">
        <button class="src-toggle" data-src-toggle="${esc(id)}" aria-pressed="true" aria-label="Disable ${esc(m.name)}">${icon('check')}</button>
        <div class="src-main"><span>${esc(m.name)}</span><em>${esc(m.note || '')}</em></div>
        <button class="icon-btn" data-src-move="${esc(id)}" data-dir="-1" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(m.name)} up">${icon('up')}</button>
        <button class="icon-btn" data-src-move="${esc(id)}" data-dir="1" ${i === on.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(m.name)} down">${icon('down')}</button>
      </div>`);
  });

  for (const m of meta) {
    if (on.includes(m.id)) continue;
    rows.push(`
      <div class="src-row">
        <button class="src-toggle" data-src-toggle="${esc(m.id)}" aria-pressed="false" aria-label="Enable ${esc(m.name)}"></button>
        <div class="src-main"><span>${esc(m.name)}</span><em>${esc(m.note || '')}</em></div>
      </div>`);
  }

  $('#srcList').innerHTML = rows.join('');
}

function openSourceModal() {
  if (!S) return;
  renderSourceModal();
  $('#srcModal').hidden = false;
}

function closeSourceModal() {
  $('#srcModal').hidden = true;
}

async function saveSources(next) {
  if (!next.length) {
    toast('Keep at least one source');
    return;
  }
  const snap = await send('setLyricSources', { sources: next });
  if (snap) renderSourceModal();
}

$('#srcClose').addEventListener('click', closeSourceModal);
$('#srcBackdrop').addEventListener('click', closeSourceModal);

$('#srcList').addEventListener('click', (e) => {
  if (!S) return;
  const on = (S.lyricSources || []).slice();

  const toggle = e.target.closest('[data-src-toggle]');
  if (toggle) {
    const id = toggle.dataset.srcToggle;
    const i = on.indexOf(id);
    if (i >= 0) on.splice(i, 1);
    else on.push(id);
    saveSources(on);
    return;
  }

  const move = e.target.closest('[data-src-move]');
  if (move) {
    const id = move.dataset.srcMove;
    const dir = Number(move.dataset.dir);
    const i = on.indexOf(id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= on.length) return;
    [on[i], on[j]] = [on[j], on[i]];
    saveSources(on);
  }
});

function openAcctModal() {
  const email = me?.email || '';
  $('#acctEmail').value = email;
  $('#acctNote').textContent = email
    ? 'Signing in with a code uses this address. You can change it here.'
    : 'Add an email so you can sign in with a 6-digit code instead of your password.';
  $('#acctSave').textContent = email ? 'Update email' : 'Save email';
  $('#acctError').textContent = '';
  $('#acctError').classList.remove('bad');
  $('#acctModal').hidden = false;
  setTimeout(() => $('#acctEmail').focus(), 60);
}

function closeAcctModal() {
  $('#acctModal').hidden = true;
}

async function saveAcctEmail() {
  const email = $('#acctEmail').value.trim();
  const err = $('#acctError');
  err.textContent = '';
  err.classList.remove('bad');

  if (!email) {
    err.textContent = 'Enter an email address.';
    err.classList.add('bad');
    return;
  }

  const btn = $('#acctSave');
  btn.disabled = true;
  try {
    const res = await fetch('/api/account/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      err.textContent = data.error || 'Could not save it.';
      err.classList.add('bad');
      return;
    }
    me = { ...me, ...data.user };
    closeAcctModal();
    toast('Email saved — you can sign in with a code now');
  } catch {
    err.textContent = 'Cannot reach the server.';
    err.classList.add('bad');
  } finally {
    btn.disabled = false;
  }
}

$('#accountBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  $('#userMenu').classList.remove('on');
  openAcctModal();
});
$('#acctClose').addEventListener('click', closeAcctModal);
$('#acctBackdrop').addEventListener('click', closeAcctModal);

$('#appClose').addEventListener('click', closeAppSheet);
$('#appBackdrop').addEventListener('click', closeAppSheet);
$('#appDismiss').addEventListener('click', closeAppSheet);
$('#appGet').addEventListener('click', (e) => {
  if (!ANDROID_APP_URL) e.preventDefault();
});
$('#acctSave').addEventListener('click', saveAcctEmail);
$('#acctEmail').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveAcctEmail();
  }
});

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 1900);
}

document.querySelectorAll('[data-nav]').forEach((b) => {
  b.addEventListener('click', (e) => {
    e.preventDefault();
    if (b.dataset.nav === 'playlists' && S?.view !== 'playlists') plDetail = null;
    go(b.dataset.nav);
  });
});

let searchSeq = 0;
let searchPending = false;

async function runSearch(q) {
  const seq = ++searchSeq;
  searchPending = true;
  if (routingReady && !authOpen) setPath('/search?q=' + encodeURIComponent(q));

  if (S) {
    S.view = 'search';
    S.searching = true;
    S.status = 'Searching…';
    lastViewSig = '';
    renderView();
    renderChrome();
  }

  try {
    const snap = await send('search', { q }, { silent: true });
    if (seq !== searchSeq) return;
    if (snap) apply(snap);
  } finally {
    if (seq === searchSeq) {
      searchPending = false;
      if (S) {
        S.searching = false;
        renderView();
      }
    }
  }
}

$('#searchForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = $('#q').value.trim();
  if (q) {
    clearTimeout(searchTimer);
    hideSuggestions();
    runSearch(q);
  }
});

let searchTimer = null;
$('#q').addEventListener('input', (e) => {
  const q = e.target.value.trim();
  clearTimeout(searchTimer);
  if (q.length) hideSuggestions();
  else renderSuggestions();
  if (q.length < 2) return;
  searchTimer = setTimeout(() => runSearch(q), 380);
});

let sugSig = '';

function renderSuggestions() {
  const panel = $('#sug');
  const list = $('#sugList');
  if (!panel || !list || !S) return;

  const searches = S.searches || [];
  const recent = S.recent || [];
  const sig = searches.join('|') + '::' + recent.map((t) => t.videoId).join(',');

  if (sig === sugSig && !panel.hidden) return;
  sugSig = sig;

  if (!searches.length && !recent.length) {
    panel.hidden = true;
    return;
  }

  const parts = [];

  if (searches.length) {
    parts.push(`<div class="sug-sec">
      <div class="sug-head">
        <span>Recent searches</span>
        <button type="button" class="link" data-sug-clear="searches">Clear</button>
      </div>
      ${searches.map((q) => `<button class="sug-row" type="button" data-sug-q="${esc(q)}">
        <span class="sug-ic">${icon('search')}</span>
        <span class="sug-main"><span class="sug-title">${esc(q)}</span></span>
      </button>`).join('')}
    </div>`);
  }

  if (recent.length) {
    parts.push(`<div class="sug-sec">
      <div class="sug-head">
        <span>Recently played</span>
        <button type="button" class="link" data-sug-clear="played">Clear</button>
      </div>
      ${recent.map((t, i) => `<button class="sug-row" type="button" data-sug="${i}">
        <span class="sug-art">${art(t.thumb, t.title, '', 120)}</span>
        <span class="sug-main">
          <span class="sug-title">${esc(t.title)}</span>
          <span class="sug-sub">${esc(t.artist || '')}</span>
        </span>
      </button>`).join('')}
    </div>`);
  }

  list.innerHTML = parts.join('');
  panel.hidden = false;
}

function hideSuggestions() {
  const panel = $('#sug');
  if (panel) panel.hidden = true;
}

$('#q').addEventListener('focus', () => {
  if (!$('#q').value.trim()) renderSuggestions();
});

$('#q').addEventListener('blur', () => setTimeout(hideSuggestions, 140));

$('#sugList').addEventListener('click', (e) => {
  const clear = e.target.closest('[data-sug-clear]');
  if (clear) {
    send(clear.dataset.sugClear === 'searches' ? 'clearSearches' : 'clearHistory');
    return;
  }

  const past = e.target.closest('[data-sug-q]');
  if (past) {
    const q = past.dataset.sugQ;
    hideSuggestions();
    $('#q').value = q;
    runSearch(q);
    return;
  }

  const row = e.target.closest('[data-sug]');
  if (!row || !S) return;
  const t = (S.recent || [])[Number(row.dataset.sug)];
  if (!t) return;
  hideSuggestions();
  $('#q').value = '';
  send('play', { track: t });
});

$('#btnPlay').addEventListener('click', () => send('togglePlay'));
$('#btnNext').addEventListener('click', () =>
  send('next', { pos: audio.currentTime || 0, dur: audio.duration || 0 }));
$('#btnPrev').addEventListener('click', () => {
  if (audio.currentTime > 3) audio.currentTime = 0;
  else send('prev');
});
$('#btnShuffle').addEventListener('click', () => send('shuffle'));
$('#btnRepeat').addEventListener('click', () => send('repeat'));

// The two views worth reaching without leaving the bar.
$('#btnQueue').addEventListener('click', () => go('queue'));
$('#btnLyrics').addEventListener('click', () => go('lyrics'));

$('#npArt').addEventListener('click', () => {
  if (S?.hasCurrent) go('now');
});
$('#npAdd').addEventListener('click', () => openPlaylistModal(S?.current));

$('#volume').addEventListener('input', (e) => {
  const v = Number(e.target.value);
  setFill(e.target, v);
  $('#volNum').textContent = v;
  audio.volume = Math.max(0, Math.min(1, v / 100));
});
$('#volume').addEventListener('change', (e) => send('volume', { pct: Number(e.target.value) }, { silent: true }));

$('#btnMute').addEventListener('click', () => {
  const v = S?.volume > 0 ? 0 : 70;
  send('volume', { pct: v });
});

$('#seek').addEventListener('input', (e) => {
  scrubbing = true;
  const dur = audio.duration || 0;
  if (!dur) return;
  const want = Math.min(dur, Math.max(0, Number(e.target.value) || 0));
  audio.currentTime = want;
  setFill(e.target, (want / dur) * 100);
});
$('#seek').addEventListener('change', () => { scrubbing = false; });

$('#view').addEventListener('click', (e) => {
  const line = e.target.closest('.lyr-line[data-t]');
  if (!line) return;
  const t = Number(line.dataset.t);
  if (!Number.isFinite(t)) return;

  const offset = Number(S?.lyOffset) || 0;
  const dur = audio.duration;
  const want = Math.max(0, t - offset);
  audio.currentTime = Number.isFinite(dur) && dur > 0 ? Math.min(want, dur - 0.15) : want;

  if (audio.paused) {
    audio.play().catch(() => {
      if (S && S.transport === 'playing') send('transport', { state: 'paused' }, { silent: true });
    });
  }
});

$('#openMix').addEventListener('click', () => go('mix'));
$('#changeArtists').addEventListener('click', () => send('changeArtists'));

document.querySelectorAll('.gate-tabs .tab').forEach((t) => {
  t.addEventListener('click', () => {
    activeTab = t.dataset.tab;
    gateSig = '';
    renderGate();
  });
});

$('#gateGrid').addEventListener('click', (e) => {
  const tile = e.target.closest('.tile');
  if (!tile?.dataset.artist) return;
  send('toggleArtist', { name: tile.dataset.artist });
});

$('#gateBuild').addEventListener('click', () => {
  send('buildMix');
  gateSig = '';
});

$('#gateSkip').addEventListener('click', () => {
  send('skipGate');
});

$('#plClose').addEventListener('click', closePlaylistModal);
$('#plBackdrop').addEventListener('click', closePlaylistModal);

$('#plList').addEventListener('click', async (e) => {
  const row = e.target.closest('[data-plid]');
  if (!row || !modalTrack) return;
  await send('playlistAdd', { id: row.dataset.plid, track: modalTrack });
  toast('Added to playlist');
  closePlaylistModal();
});

$('#plCreate').addEventListener('click', async () => {
  const name = $('#plName').value.trim();
  if (!name || !modalTrack) return;
  await send('playlistAdd', { newName: name, track: modalTrack });
  toast('Playlist created');
  closePlaylistModal();
});

$('#plName').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); $('#plCreate').click(); }
});

$('#view').addEventListener('click', async (e) => {
  const node = e.target.closest('[data-act]');
  if (!node) return;
  const act = node.dataset.act;
  const i = Number(node.dataset.i);
  const t = viewList[i];

  switch (act) {
    case 'play':
      if (t) send('play', { track: t });
      break;
    case 'queueplay':
      send('queuePlayAt', { index: i });
      break;
    case 'queue':
      if (t) { send('queueAppend', { track: t }); toast('Added to queue'); }
      break;
    case 'addpl':
      if (t) openPlaylistModal(t);
      break;
    case 'addplCur':
      openPlaylistModal(S?.current);
      break;
    case 'view':
      go(node.dataset.v);
      break;
    case 'dlstart':
      startDownload();
      break;
    case 'togglePlay':
      send('togglePlay');
      break;
    case 'next':
      send('next', { pos: audio.currentTime || 0, dur: audio.duration || 0 });
      break;
    case 'qclear':
      send('queueClear');
      break;
    case 'changeArtists':
      send('changeArtists');
      break;
    case 'playMix':
      if (S.mix?.length) send('play', { track: S.mix[0] });
      break;
    case 'rebuildMix':
      send('buildMix', { force: true });
      break;

    case 'artist':
      if (node.dataset.id) openArtist(node.dataset.id);
      break;
    case 'album':
      if (node.dataset.id) openAlbum(node.dataset.id);
      break;
    case 'artistback':
      go('search');
      break;
    case 'artistplay':
      if (artistDetail?.tracks?.length) send('playList', { tracks: artistDetail.tracks });
      break;
    case 'artistfollow': {
      const name = artistDetail?.name;
      if (!name) break;
      const on = !(S?.selectedArtists || []).includes(name);
      send('followArtist', { name, on });
      toast(on ? `Following ${name} — added to your mix` : `Unfollowed ${name}`);
      break;
    }

    case 'plopen': {
      const id = node.dataset.id;
      const res = await fetch(`/api/playlist/${encodeURIComponent(id)}`);
      plDetail = res.ok ? await res.json() : null;
      lastViewSig = '';
      renderView();
      break;
    }
    case 'plpick':
      $('#plFile')?.click();
      break;
    case 'plurl':
      importPlaylistUrl($('#plUrl')?.value || '');
      break;
    case 'plcancel':
      if (importBusy) {
        importAbort = true;
        toast('Stopping…');
      }
      break;
    case 'plplayat':
      if (plDetail?.tracks?.length) send('playlistPlay', { id: plDetail.id, index: i });
      break;
    case 'plback':
      plDetail = null;
      lastViewSig = '';
      renderView();
      break;
    case 'plplay':
      if (plDetail?.tracks?.length) send('playlistPlay', { id: plDetail.id, index: 0 });
      break;
    case 'plshuffle':
      if (plDetail?.tracks?.length) {
        if (!S.shuffle) await send('shuffle');
        send('playlistPlay', { id: plDetail.id, index: 0 });
      }
      break;
    case 'plrename': {
      const name = prompt('Rename playlist', plDetail?.name || '');
      if (name && plDetail) {
        await send('playlistRename', { id: plDetail.id, name });
        plDetail.name = name;
        lastViewSig = '';
        renderView();
      }
      break;
    }
    case 'pldelete':
      if (plDetail && confirm(`Delete “${plDetail.name}”?`)) {
        await send('playlistDelete', { id: plDetail.id });
        plDetail = null;
        lastViewSig = '';
        renderView();
      }
      break;
    case 'plup':
      if (plDetail) {
        await send('playlistMove', { id: plDetail.id, index: i, delta: -1 });
        await reloadDetail(plDetail.id);
      }
      break;
    case 'pldown':
      if (plDetail) {
        await send('playlistMove', { id: plDetail.id, index: i, delta: 1 });
        await reloadDetail(plDetail.id);
      }
      break;
    case 'plremove':
      if (plDetail) {
        await send('playlistRemove', { id: plDetail.id, index: i });
        await reloadDetail(plDetail.id);
      }
      break;

    case 'lyrplus':
      send('lyricsOffset', { sec: (S.lyOffset || 0) + 0.5 });
      break;
    case 'lyrminus':
      send('lyricsOffset', { sec: (S.lyOffset || 0) - 0.5 });
      break;
    case 'lyrcycle':
      // Say "switching" before the round trip, not after it: the request can
      // take a moment on a cold provider, and a button that does nothing for
      // a second reads as broken.
      lyricsSwitching = true;
      lastViewSig = '';
      renderView();
      send('lyricsCycle', { from: S?.lyrics?.source || '' });
      break;
    case 'lyrSources':
      openSourceModal();
      break;
    default:
      break;
  }
});

$('#view').addEventListener('submit', (e) => {
  if (e.target.id !== 'plNewForm') return;
  e.preventDefault();
  const input = $('#plNewName');
  const name = input.value.trim();
  if (!name) return;
  send('playlistCreate', { name });
  input.value = '';
  toast('Playlist created');
});

const tookOver = () => { userScrolledAt = Date.now(); cancelAnimationFrame(glideRaf); };
$('#content').addEventListener('wheel', tookOver, { passive: true });
$('#content').addEventListener('touchmove', tookOver, { passive: true });

async function reloadDetail(id) {
  const res = await fetch(`/api/playlist/${encodeURIComponent(id)}`);
  if (res.ok) plDetail = await res.json();
  lastViewSig = '';
  renderView();
}

document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '');

  if (e.key === '/' && !typing) {
    e.preventDefault();
    $('#q').focus();
  }
  if (e.key === 'Escape') {
    if (!$('#appModal').hidden) closeAppSheet();
    else if (!$('#acctModal').hidden) closeAcctModal();
    else if (!$('#srcModal').hidden) closeSourceModal();
    else if (!$('#plModal').hidden) closePlaylistModal();
    else if (!$('#sug').hidden) hideSuggestions();
    else if (document.activeElement === $('#q')) $('#q').blur();
  }
  if (e.code === 'Space' && !typing && $('#plModal').hidden) {
    e.preventDefault();
    send('togglePlay');
  }
});

function frame() {
  requestAnimationFrame(frame);
  if (!S) return;

  const dur = audio.duration && isFinite(audio.duration) ? audio.duration : (S.current?.durationSec || 0);
  const pos = audio.currentTime || 0;

  if (!scrubbing) {
    const seek = $('#seek');
    seek.max = Math.max(1, Math.floor(dur || 1));
    seek.value = Math.floor(pos);
    setFill(seek, dur ? (pos / dur) * 100 : 0);
  }

  $('#tCur').textContent = fmt(pos);
  if (dur) $('#tDur').textContent = fmt(dur);

  if (S.view === 'lyrics') updateLyricHighlight();
  syncVideo();
  if (S.view === 'queue') {
    const bar = $('.now-card .mini-bar i');
    if (bar && dur) bar.style.width = `${(pos / dur) * 100}%`;
  }
}

let authMode = 'login';

function authError(msg) {
  const el = $('#authError');
  el.textContent = msg || '';
  el.classList.toggle('bad', Boolean(msg));
}

let codeSent = false;
let codeEmail = '';

// Server-driven auth config: which bot check to mount, which mailbox providers
// are accepted. Fetched once, before the first auth render.
let authConfig = { turnstileSiteKey: '', turnstileRequired: false, providers: [] };
let authConfigPromise = null;
let turnstileToken = '';
let turnstileWidgetId = null;
let resetToken = '';

function loadAuthConfig() {
  if (!authConfigPromise) {
    authConfigPromise = fetch('/api/auth/config')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error('config unavailable'))))
      .then((cfg) => {
        authConfig = {
          turnstileSiteKey: String(cfg.turnstileSiteKey || ''),
          turnstileRequired: Boolean(cfg.turnstileRequired),
          providers: Array.isArray(cfg.providers) ? cfg.providers : [],
        };
        return authConfig;
      })
      .catch(() => {
        // Do not cache a failed lookup: the next mount retries instead of
        // leaving the form permanently without its widget.
        authConfigPromise = null;
        return authConfig;
      });
  }
  return authConfigPromise;
}

// Turnstile is loaded on demand and only when the server says it is
// configured. Without a site key the widget never appears and the form works
// exactly as it did before.
async function mountTurnstile() {
  const slot = $('#turnstileSlot');
  if (!slot) return;
  await loadAuthConfig();

  if (!turnstileNeeded() || !authConfig.turnstileSiteKey) {
    slot.hidden = true;
    return;
  }
  slot.hidden = false;
  if (turnstileWidgetId !== null) return;

  const render = () => {
    if (!window.turnstile || turnstileWidgetId !== null) return;
    try {
      turnstileWidgetId = window.turnstile.render(slot, {
        sitekey: authConfig.turnstileSiteKey,
        theme: 'dark',
        callback: (token) => { turnstileToken = token; },
        'expired-callback': () => { turnstileToken = ''; },
        'error-callback': () => { turnstileToken = ''; },
      });
    } catch {}
  };

  if (window.turnstile) return render();

  if (!document.getElementById('cf-turnstile-script')) {
    const s = document.createElement('script');
    s.id = 'cf-turnstile-script';
    s.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
    s.async = true;
    s.defer = true;
    s.onload = render;
    document.head.appendChild(s);
  } else {
    document.getElementById('cf-turnstile-script').addEventListener('load', render);
  }
}

function resetTurnstile() {
  turnstileToken = '';
  if (turnstileWidgetId !== null && window.turnstile) {
    try { window.turnstile.reset(turnstileWidgetId); } catch {}
  }
}

// The code screen keeps the widget even after a code is sent: Resend goes
// through the same gated /auth/email/start endpoint.
function turnstileNeeded() {
  return authConfig.turnstileRequired
    && (authMode === 'login' || authMode === 'register' || authMode === 'forgot' || authMode === 'code');
}

function authNotice(msg) {
  const el = $('#authNotice');
  if (!el) return;
  el.textContent = msg || '';
  el.hidden = !msg;
}

// The button stays grey until the box is ticked, and goes grey again if it is
// unticked — including when the field renderer runs mid-submit, which is why
// the loading state wins.
function syncTermsGate() {
  const btn = $('#authSubmit');
  if (!btn || btn.classList.contains('is-loading')) return;
  btn.disabled = authMode === 'register' && !$('#termsAgree').checked;
}

$('#termsAgree').addEventListener('change', () => {
  $('#termsRow').classList.remove('bad');
  syncTermsGate();
});

function renderAuthFields() {
  const isCode = authMode === 'code';
  const isRegister = authMode === 'register';
  const isForgot = authMode === 'forgot';
  const isReset = authMode === 'reset';
  const sent = isCode && codeSent;

  $('#fieldUser').hidden = isCode || isForgot || isReset;
  $('#fieldPass').hidden = isCode || isForgot;
  $('#authConfirmField').hidden = !(isRegister || isReset);
  $('#fieldInvite').hidden = !isRegister || regMode !== 'invite';

  // Consent is asked for once, where an account is made — never on sign-in.
  $('#termsRow').hidden = !isRegister;
  syncTermsGate();

  // A "copy code" link carries the code but not necessarily the address, so
  // the email field stays available until we actually know which mailbox the
  // code belongs to.
  $('#fieldEmail').hidden = !(isRegister || isForgot || (isCode && (!sent || !codeEmail)));
  $('#fieldCode').hidden = !sent;
  $('#resendCode').hidden = !sent;
  // The screen must never claim more than it knows. An existing account gets a
  // code; a new address gets a link to create one. Both arrive by email, so
  // "check your inbox" is true either way — "your code is on its way" is not.
  $('#hintCode').textContent = sent && codeEmail
    ? `Check ${codeEmail} — a sign-in code, or a link to create an account.`
    : 'It expires in 10 minutes.';

  $('#hintUser').hidden = !isRegister;
  $('#hintPass').hidden = !(isRegister || isReset);
  $('#authNote').hidden = !(isRegister || isForgot);
  $('#hintEmail').hidden = isCode;
  $('#forgotRow').hidden = authMode !== 'login';
  $('#otpInstead').hidden = authMode !== 'login';

  // Password field doubles as "new password" on the reset screen. Same input,
  // different label — no second copy of the markup.
  const passLabel = $('#fieldPass > label');
  if (isReset) {
    passLabel.textContent = 'New password';
    $('#hintPass').textContent = 'At least 8 characters';
    $('#authPass').setAttribute('autocomplete', 'new-password');
  } else {
    passLabel.textContent = 'Password';
    $('#hintPass').textContent = 'At least 8 characters';
    $('#authPass').setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
  }

  if (isForgot) {
    $('#hintEmail').textContent = 'Use the address on your account.';
    $('#authNote').textContent = 'We email a link that expires in 1 hour and works once.';
  } else if (isRegister) {
    const names = (authConfig.providers || []).join(', ');
    $('#hintEmail').textContent = names
      ? `${names}. We email a link to activate the account.`
      : 'We email a link to activate the account.';
    $('#authNote').textContent = 'Hashed with PBKDF2 — the plain password is never stored.';
  } else if (isCode) {
    $('#hintEmail').textContent = 'The address on your account.';
  }

  $('#authSubmit .btn-label').textContent = isCode
    ? (sent ? 'Sign in' : 'Email me a code')
    : isForgot ? 'Send reset link'
      : isReset ? 'Set new password'
        : (isRegister ? 'Create account' : 'Sign in');
}

function setAuthMode(mode) {
  if (mode !== authMode) {
    codeSent = false;
    codeEmail = '';
    stopResendCountdown();
    authNotice('');
    hideActivationPending();
    resetTurnstile();
  }
  authMode = mode;
  if (authOpen) setPath(AUTH_PATH[mode] || '/login', { replace: true });
  document.querySelectorAll('[data-auth]').forEach((t) => {
    const on = t.dataset.auth === mode;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  // renderAuthFields owns the note copy, including the PBKDF2 line.
  renderAuthFields();
  if (authMode === 'reset') $('#turnstileSlot').hidden = true;
  authError('');
}

function setUser(user) {
  me = user || null;
  $('#userName').textContent = me ? me.username : '—';
  $('#userWrap').hidden = !me;
}

function showAuth(mode = 'login') {
  disconnectStream();
  authOpen = true;

  const params = new URLSearchParams(location.search);
  const linkCode = params.get('code');
  if (linkCode && String(linkCode).replace(/\D/g, '').length === 6) mode = 'code';

  // Arriving from an email link. The redirect carries the outcome, so the
  // notice can be specific instead of "something went wrong".
  const activated = params.get('activated');
  const activation = params.get('activation');
  if (activated === '1') {
    const who = params.get('email');
    authNotice(who ? `Account activated. Sign in as ${who}.` : 'Account activated. You can sign in now.');
    const emailEl = $('#authEmail');
    if (who && emailEl) emailEl.value = who;
  } else if (activation === 'expired') {
    authNotice('That activation link has expired. Sign in to request a new one.');
  } else if (activation === 'used') {
    authNotice('That activation link has already been used. Sign in below.');
  } else if (activation === 'invalid') {
    authNotice('That activation link is not valid. Sign in to request a new one.');
  }

  if (mode === 'reset') {
    resetToken = params.get('token') || '';
    if (!resetToken) {
      authNotice('That reset link is missing its token. Ask for a new one.');
    }
  }

  // Arriving from the "no account on this address" email: the address is
  // already known, so the form should not make them retype it.
  if (mode === 'register') {
    const invited = params.get('email');
    if (invited) {
      const el = $('#authEmail');
      if (el) el.value = invited;
    }
  }

  setAuthMode(mode);

  if (mode === 'code' && linkCode && String(linkCode).replace(/\D/g, '').length === 6) {
    codeSent = true;
    const urlEmail = params.get('email');
    if (urlEmail) codeEmail = urlEmail;
    renderAuthFields();
    setTimeout(() => {
      const el = $('#authCode');
      if (el) {
        el.value = String(linkCode).replace(/\D/g, '');
        el.focus();
        try { navigator.clipboard?.writeText(el.value); } catch {}
      }
    }, 60);
  }

  if (mode === 'forgot' || mode === 'register') mountTurnstile();

  $('#authPass').type = 'password';
  $('#peekPass').setAttribute('aria-pressed', 'false');
  $('#peekPass').setAttribute('aria-label', 'Show password');
  $('#capsHint').hidden = true;
  $('#auth').hidden = false;
  $('#auth').classList.remove('leaving');
  authError('');

  const focus = mode === 'code' ? '#authCode'
    : mode === 'reset' ? '#authPass'
      : mode === 'forgot' ? '#authEmail'
        : '#authUser';
  setTimeout(() => $(focus)?.focus(), 60);
}

function signOutLocally(mode = 'login') {
  stopPolling();
  setUser(null);
  resetClientState();
  showAuth(mode);
}

function hideAuth() {
  authOpen = false;
  const el = $('#auth');
  if (el.hidden) return;
  el.classList.add('leaving');
  setTimeout(() => {
    el.hidden = true;
    el.classList.remove('leaving');
  }, 240);
}

$('#peekPass').addEventListener('click', (e) => {
  e.preventDefault();
  const input = $('#authPass');
  const btn = $('#peekPass');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', show ? 'true' : 'false');
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  input.focus({ preventScroll: true });
  const end = input.value.length;
  try { input.setSelectionRange(end, end); } catch {}
});

function syncCaps(e) {
  let on = false;
  try { on = e.getModifierState && e.getModifierState('CapsLock'); } catch {}
  $('#capsHint').hidden = !on;
}
$('#authPass').addEventListener('keydown', syncCaps);
$('#authPass').addEventListener('keyup', syncCaps);
$('#authPass').addEventListener('blur', () => { $('#capsHint').hidden = true; });

const POLL_MS = 1500;

async function pollOnce() {
  if (searchPending) return;
  try {
    const res = await fetch('/api/state');
    if (res.status === 401) {
      signOutLocally();
      return;
    }
    if (res.ok) apply(await res.json());
  } catch {
  }
}

function connectStream() {
  stopPolling();
  pollOnce();
  pollTimer = setInterval(() => {
    if (!document.hidden) pollOnce();
  }, POLL_MS);
}

function stopPolling() {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { checkBuild(); return; }
  if (pollTimer) pollOnce();

  // The picture does not reliably survive a hidden tab: the stream stalls while
  // the audio keeps going. Pick it up again at the audio's position rather than
  // leaving a dead frame behind the title.
  reviveVideo();
});

function disconnectStream() {
  stopPolling();
}

async function loadCatalog() {
  try {
    const res = await fetch('/api/catalog');
    if (res.status === 401) return;
    if (!res.ok) return;
    CAT = await res.json();
    gateSig = '';
    lastViewSig = '';
    if (S) {
      renderChrome();
      renderGate();
      renderView();
    }
    if (!CAT.ready) setTimeout(loadCatalog, 4000);
  } catch {
  }
}

function resetClientState() {
  S = null;
  viewList = [];
  viewCtx = {};
  plDetail = null;
  lastViewSig = '';
  lastLyricIdx = -2;
  lastRev = -1;
  loadedId = null;
  endedId = '';
  endedSeq = -1;
  activeTab = 'country';
  gateSig = '';
  CAT = { country: [], global: [], trending: [], countryName: 'Worldwide', ready: false };
  clearAmbient();
  selfPause = true;
  try {
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  } catch {}
  setTimeout(() => { selfPause = false; }, 200);
  document.body.classList.remove('is-playing');
}

document.querySelectorAll('[data-auth]').forEach((t) => {
  t.addEventListener('click', () => {
    setAuthMode(t.dataset.auth);
    if (t.dataset.auth === 'register' || t.dataset.auth === 'code') mountTurnstile();
  });
});

['#authUser', '#authPass'].forEach((sel) => {
  $(sel).addEventListener('input', () => {
    $('#hintUser').classList.remove('bad');
    $('#hintPass').classList.remove('bad');
  });
});

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;
const MIN_PASSWORD = 8;

let resendTimer = null;
let resendLeft = 0;

function renderResend() {
  const btn = $('#resendCode');
  if (!btn) return;
  btn.disabled = resendLeft > 0;
  btn.textContent = resendLeft > 0 ? `Resend in ${resendLeft}s` : 'Resend code';
}

function startResendCountdown(seconds = 45) {
  clearInterval(resendTimer);
  resendLeft = Math.max(0, Math.floor(seconds));
  renderResend();
  if (resendLeft === 0) return;

  resendTimer = setInterval(() => {
    resendLeft = Math.max(0, resendLeft - 1);
    renderResend();
    if (resendLeft === 0) {
      clearInterval(resendTimer);
      resendTimer = null;
    }
  }, 1000);
}

function stopResendCountdown() {
  clearInterval(resendTimer);
  resendTimer = null;
  resendLeft = 0;
  renderResend();
}

async function resendCode() {
  if (!codeEmail) return;
  await loadAuthConfig();
  if (authConfig.turnstileRequired && !turnstileToken) {
    mountTurnstile();
    authError('Complete the verification challenge first.');
    return;
  }

  const btn = $('#resendCode');
  btn.disabled = true;
  btn.textContent = 'Sending…';

  try {
    const res = await fetch('/api/auth/email/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: codeEmail, ...(turnstileToken ? { turnstileToken } : {}) }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      resetTurnstile();
      const wait = /Wait (\d+)s/.exec(data.error || '');
      authError(data.error || 'Could not resend the code.');
      if (wait) startResendCountdown(Number(wait[1]));
      else renderResend();
      return;
    }

    resetTurnstile();
    authError('');
    $('#hintCode').textContent = `Check ${codeEmail} — a sign-in code, or a link to create an account.`;
    $('#authCode').value = '';
    $('#authCode').focus();
    startResendCountdown(45);
  } catch {
    authError('Cannot reach the server.');
    renderResend();
  }
}

$('#resendCode').addEventListener('click', resendCode);

async function submitCode() {
  const btn = $('#authSubmit');
  const done = () => {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    renderAuthFields();
  };

  if (!codeSent) {
    const email = $('#authEmail').value.trim();
    if (!email) {
      $('#authEmail').focus();
      return authError('Enter your email address.');
    }

    await loadAuthConfig();
    if (authConfig.turnstileRequired && !turnstileToken) {
      mountTurnstile();
      return authError('Complete the verification challenge first.');
    }

    btn.disabled = true;
    btn.classList.add('is-loading');
    $('#authSubmit .btn-label').textContent = 'Sending…';
    try {
      const res = await fetch('/api/auth/email/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, ...(turnstileToken ? { turnstileToken } : {}) }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        resetTurnstile();
        authError(data.error || 'Could not send the code.');
        return;
      }
      resetTurnstile();
      codeSent = true;
      codeEmail = email;
      authError('');
      renderAuthFields();
      startResendCountdown(45);
      $('#authCode').focus();
    } catch {
      authError('Cannot reach the server.');
    } finally {
      done();
    }
    return;
  }

  const code = $('#authCode').value.replace(/\D/g, '');
  if (code.length !== 6) {
    $('#authCode').focus();
    return authError('Enter the 6-digit code.');
  }

  // Opened from a link that had a code but no address: ask for it rather than
  // posting an empty string, which the server would rightly call malformed.
  let email = codeEmail;
  if (!email) {
    email = $('#authEmail').value.trim();
    if (!email) {
      $('#authEmail').focus();
      return authError('Enter your email address.');
    }
    codeEmail = email;
    renderAuthFields();
  }

  btn.disabled = true;
  btn.classList.add('is-loading');
  $('#authSubmit .btn-label').textContent = 'Signing in…';
  try {
    const res = await fetch('/api/auth/email/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, code }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      authError(data.error || 'That code did not work.');
      return;
    }

    setUser(data.user);
    hideAuth();
    resetClientState();
    apply(data.state);
    connectStream();
    loadCatalog();
    if (data.created) toast('New account created for that address');
    $('#authCode').value = '';
    codeSent = false;
  } catch {
    authError('Cannot reach the server.');
  } finally {
    done();
  }
}

// ---------------------------------------------------------- activation state

let pendingActivationEmail = '';

function showActivationPending(email) {
  pendingActivationEmail = String(email || '').trim();
  const row = $('#activationRow');
  if (!row) return;
  row.hidden = !pendingActivationEmail;
  if (pendingActivationEmail) {
    $('#activationHint').textContent = `Not activated: ${pendingActivationEmail}`;
  }
}

function hideActivationPending() {
  pendingActivationEmail = '';
  const row = $('#activationRow');
  if (row) row.hidden = true;
}

$('#resendActivation').addEventListener('click', async (e) => {
  e.preventDefault();
  const email = pendingActivationEmail || $('#authEmail').value.trim();
  if (!email) {
    $('#authEmail').focus();
    return authError('Enter your email address.');
  }

  const btn = $('#resendActivation');
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Sending…';
  try {
    const res = await fetch('/api/auth/activation/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) authError(data.error || 'Could not resend the link.');
    else {
      authError('');
      authNotice(data.message || 'A new activation link is on its way.');
    }
  } catch {
    authError('Cannot reach the server.');
  } finally {
    btn.disabled = false;
    btn.textContent = label;
  }
});

$('#forgotLink').addEventListener('click', (e) => {
  e.preventDefault();
  setAuthMode('forgot');
  mountTurnstile();
});

$('#otpInstead').addEventListener('click', (e) => {
  e.preventDefault();
  setAuthMode('code');
  mountTurnstile();
});

// ------------------------------------------------------------- forgot/reset

async function submitForgot() {
  const email = $('#authEmail').value.trim();
  if (!email) {
    $('#authEmail').focus();
    return authError('Enter your email address.');
  }

  await loadAuthConfig();
  if (authConfig.turnstileRequired && !turnstileToken) {
    mountTurnstile();
    return authError('Complete the verification challenge first.');
  }

  const btn = $('#authSubmit');
  btn.disabled = true;
  btn.classList.add('is-loading');
  $('#authSubmit .btn-label').textContent = 'Sending…';
  try {
    const res = await fetch('/api/auth/forgot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, turnstileToken }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      authError(data.error || 'Could not send the link.');
      resetTurnstile();
      return;
    }
    resetTurnstile();
    authError('');
    authNotice(data.message || 'If that address has an account, a reset link is on its way.');
  } catch {
    authError('Cannot reach the server.');
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    renderAuthFields();
  }
}

async function submitReset() {
  const password = $('#authPass').value;
  const confirm = $('#authPass2').value;

  if (!resetToken) {
    return authError('That reset link is missing its token. Ask for a new one.');
  }
  if (password.length < MIN_PASSWORD) {
    $('#hintPass').classList.add('bad');
    $('#authPass').focus();
    return authError(`Password must be at least ${MIN_PASSWORD} characters.`);
  }
  if (password !== confirm) {
    $('#authPass2').focus();
    return authError('The two passwords do not match.');
  }

  const btn = $('#authSubmit');
  btn.disabled = true;
  btn.classList.add('is-loading');
  $('#authSubmit .btn-label').textContent = 'Saving…';
  try {
    const res = await fetch('/api/auth/reset', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: resetToken, password, confirm }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      authError(data.error || 'Could not change the password.');
      return;
    }

    resetToken = '';
    $('#authPass').value = '';
    $('#authPass2').value = '';
    // Every session was revoked server-side, so this tab is signed out too.
    setUser(null);
    resetClientState();
    setAuthMode('login');
    authNotice(data.message || 'Password changed. Sign in with the new one.');
  } catch {
    authError('Cannot reach the server.');
  } finally {
    btn.disabled = false;
    btn.classList.remove('is-loading');
    renderAuthFields();
  }
}

$('#authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (authMode === 'code') return submitCode();
  if (authMode === 'forgot') return submitForgot();
  if (authMode === 'reset') return submitReset();

  const username = $('#authUser').value.trim();
  const password = $('#authPass').value;

  $('#hintUser').classList.remove('bad');
  $('#hintPass').classList.remove('bad');

  if (!username || !password) {
    if (!username) $('#hintUser').classList.add('bad');
    else $('#hintPass').classList.add('bad');
    return authError('Enter a username and password.');
  }

  if (!USERNAME_RE.test(username)) {
    $('#hintUser').classList.add('bad');
    $('#authUser').focus();
    return authError('Username must be 3–24 characters: letters, numbers, dot, dash or underscore. No spaces, no @.');
  }

  if (password.length < MIN_PASSWORD) {
    $('#hintPass').classList.add('bad');
    $('#authPass').focus();
    return authError(`Password must be at least ${MIN_PASSWORD} characters.`);
  }

  if (authMode === 'register' && !$('#termsAgree').checked) {
    $('#termsRow').classList.add('bad');
    $('#termsAgree').focus();
    return authError('Agree to the Terms of Service to create an account.');
  }
  $('#termsRow').classList.remove('bad');

  if (authMode === 'register' && password !== $('#authPass2').value) {
    return authError('The two passwords do not match.');
  }

  if (authMode === 'register' || authMode === 'login') {
    await loadAuthConfig();
    if (authConfig.turnstileRequired && !turnstileToken) {
      mountTurnstile();
      return authError('Complete the verification challenge first.');
    }
  }

  const btn = $('#authSubmit');
  const label = $("#authSubmit .btn-label").textContent;
  btn.disabled = true;
  btn.classList.add("is-loading");
  $("#authSubmit .btn-label").textContent = authMode === "register" ? "Creating…" : "Signing in…";

  try {
    const res = await fetch(`/api/auth/${authMode}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        username,
        password,
        ...(authMode === 'register' && $('#authEmail').value.trim()
          ? { email: $('#authEmail').value.trim() }
          : {}),
        ...(turnstileToken ? { turnstileToken } : {}),
        ...(authMode === 'register' ? { terms: $('#termsAgree').checked } : {}),
        ...(authMode === 'register' && $('#authInvite').value.trim()
          ? { invite: $('#authInvite').value.trim() }
          : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      if (/invite/i.test(data.error || '')) {
        regMode = 'invite';
        renderAuthFields();
        setTimeout(() => $('#authInvite').focus(), 40);
      }
      // Signing in to an account that has not been activated yet: offer the
      // resend right where the error is, instead of making them hunt for it.
      if (data.code === 'pending') {
        showActivationPending(data.email || $('#authEmail').value.trim());
      }
      authError(data.error || 'Something went wrong.');
      resetTurnstile();
      return;
    }

    // The register call consumed the token; the next challenge must be new.
    resetTurnstile();

    // Registration no longer signs anyone in. The account exists but is inert
    // until the emailed link is opened.
    if (data.pending) {
      const msg = data.warning
        || `Account created. Check ${data.email} for the activation link — it expires in 24 hours.`;
      setAuthMode('login');
      authNotice(msg);
      showActivationPending(data.email);
      $('#authPass').value = '';
      $('#authPass2').value = '';
      return;
    }

    setUser(data.user);
    hideAuth();
    resetClientState();
    apply(data.state);
    connectStream();
    loadCatalog();
    $('#authPass').value = '';
    $('#authPass2').value = '';
    $('#authEmail').value = '';
    hideActivationPending();
  } catch {
    authError('Cannot reach the server.');
  } finally {
    btn.disabled = authMode === 'register' && !$('#termsAgree').checked;
    btn.classList.remove("is-loading");
    $("#authSubmit .btn-label").textContent = label;
  }
});

$('#apiBtn').href = `${PORTAL_BASE}/docs`;

$('#userBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = $('#userMenu');
  const open = !menu.classList.contains('on');
  menu.classList.toggle('on', open);
  $('#userBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
});

document.addEventListener('click', () => {
  $('#userMenu').classList.remove('on');
  $('#userBtn').setAttribute('aria-expanded', 'false');
});

$('#logoutBtn').addEventListener('click', async () => {
  try { await fetch('/api/auth/logout', { method: 'POST' }); } catch {}
  signOutLocally();
  $('#authUser').value = '';
  $('#authPass').value = '';
  $('#authPass2').value = '';
});

let cap = null;
let capPass = null;

const CAP_W = 320;
const CAP_H = 180;

function capScale() {
  const stage = $('#capStage');
  return stage.clientWidth ? CAP_W / stage.clientWidth : 1;
}

function setCapX(px) {
  const stage = $('#capStage');
  const piece = $('#capPiece');
  const max = Math.max(0, stage.clientWidth - piece.offsetWidth);
  const x = Math.max(0, Math.min(max, px));
  cap.x = x;
  piece.style.transform = `translateX(${x}px)`;
  piece.setAttribute('aria-valuenow', max ? Math.round((x / max) * 100) : 0);
}

async function loadChallenge() {
  $('#capHint').classList.remove('bad');
  $('#capHint').textContent = 'Drag the tile into the hole. Arrow keys work too.';
  try {
    const res = await fetch('/api/captcha');
    if (!res.ok) throw new Error(String(res.status));
    const c = await res.json();
    $('#capBg').src = c.bg;
    $('#capPiece').src = c.piece;
    $('#capPiece').style.top = `${(c.y / c.fullH) * 100}%`;
    cap = { id: c.id, x: 0, moves: 0, t0: Date.now() };
    setCapX(0);
  } catch {
    $('#capHint').textContent = 'Could not load the challenge. Reload the page.';
    $('#capHint').classList.add('bad');
  }
}

async function submitCap() {
  if (!cap) return;
  const payload = {
    id: cap.id,
    x: cap.x * capScale(),
    moves: cap.moves,
    ms: Date.now() - cap.t0,
  };
  cap = null;
  try {
    const res = await fetch('/api/captcha/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      $('#captcha').hidden = true;
      const done = capPass;
      capPass = null;
      done?.(true);
      return;
    }
    $('#captcha').classList.add('bad');
    $('#capHint').textContent = 'Not quite — here is a new one.';
    $('#capHint').classList.add('bad');
    setTimeout(() => $('#captcha').classList.remove('bad'), 520);
    await loadChallenge();
  } catch {
    $('#capHint').textContent = 'Network error. Try again.';
  }
}

(() => {
  const stage = $('#capStage');
  const piece = $('#capPiece');
  let startX = 0;
  let startPx = 0;
  let active = false;

  piece.addEventListener('pointerdown', (e) => {
    if (!cap) return;
    active = true;
    startX = e.clientX;
    startPx = cap.x;
    try { piece.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  });

  piece.addEventListener('pointermove', (e) => {
    if (!active || !cap) return;
    cap.moves++;
    setCapX(startPx + (e.clientX - startX));
  });

  const end = () => {
    if (!active) return;
    active = false;
    submitCap();
  };
  piece.addEventListener('pointerup', end);
  piece.addEventListener('pointercancel', end);

  piece.addEventListener('keydown', (e) => {
    if (!cap) return;
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      cap.moves++;
      setCapX(cap.x + (e.key === 'ArrowRight' ? 3 : -3));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      submitCap();
    }
  });

  stage.addEventListener('pointerdown', () => piece.focus());
})();

async function runGate() {
  let required = false;
  try {
    const res = await fetch('/api/gate');
    if (res.ok) {
      const body = await res.json();
      required = Boolean(body.required);
      regMode = body.registration || 'open';
    }
  } catch {
    return true;
  }
  if (!required) return true;

  $('#captcha').hidden = false;
  await loadChallenge();
  $('#capPiece').focus();
  return new Promise((resolve) => { capPass = resolve; });
}

function restoreAudio() {
  if (IS_MOBILE) return;
  if (S?.hasCurrent && S.current) {
    loadedId = S.current.videoId;
    // Loaded outside syncAudio, so the sequence has to be seeded here or the
    // first snapshot would look like a rewind.
    endedSeq = Number(S.playSeq) || 0;
    audio.src = audioUrl(loadedId);
    audio.load();
  }
}

let bootCommit = '';
let buildCheckedAt = 0;

// An open tab never re-fetches its CSS or JS, so a deploy can be live for hours
// while the page in front of you still runs the old bundle — every server-driven
// thing updates (status, queue) and nothing visual does, which looks exactly
// like "my change didn't work". Reload while the tab is hidden, so it lands when
// nobody is mid-song.
async function checkBuild() {
  if (Date.now() - buildCheckedAt < 15000) return;
  buildCheckedAt = Date.now();
  try {
    const res = await fetch('/api/health', { cache: 'no-store' });
    if (!res.ok) return;
    const { commit } = await res.json();
    if (!commit) return;
    if (!bootCommit) { bootCommit = commit; return; }
    if (commit !== bootCommit && document.hidden) location.reload();
  } catch {}
}

async function boot() {
  checkBuild();
  try {
    await runGate();

    const meRes = await fetch('/api/auth/me');
    if (meRes.status === 401) {
      setUser(null);
      showAuth(authModeForPath(location.pathname) || 'login');
      return;
    }
    const info = await meRes.json();
    setUser(info.user);

    const res = await fetch('/api/state');
    if (res.status === 401) {
      showAuth(authModeForPath(location.pathname) || 'login');
      return;
    }
    apply(await res.json());
    routingReady = true;

    // A deep link outranks whatever view was left in the player document.
    const wanted = viewForPath(location.pathname);
    const artistId = artistIdFromPath(location.pathname);
    const q = new URLSearchParams(location.search).get('q');

    if (authModeForPath(location.pathname)) {
      const mode = authModeForPath(location.pathname);
      if (mode === 'reset' || mode === 'forgot') {
        showAuth(mode);
        return;
      }
      setPath(pathForView(S.view), { replace: true });
    } else if (artistId) {
      await openArtist(artistId);
    } else if (wanted === 'search' && q) {
      await runSearch(q);
    } else if (wanted && wanted !== S.view) {
      await send('setView', { view: wanted });
    } else {
      setPath(pathForView(S.view), { replace: true });
    }

    connectStream();
    loadCatalog();
    restoreAudio();
  } catch {
    $('#view').innerHTML = `<div class="empty"><div class="big">Server not reachable</div><div>Start it with <code>npm start</code>, then reload.</div></div>`;
  } finally {
    document.documentElement.classList.remove('booting');
  }
}

setUser(null);
requestAnimationFrame(frame);
boot();
