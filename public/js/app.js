// Esmeringhoy — browser client.
//
// The server owns the state machine (queue, playlist mode, next cascade,
// shuffle/repeat, taste, mix). This file owns three things: the DOM, the
// <audio> element, and the command channel. It never decides what plays next -
// it reports that a track ended and renders whatever comes back.

const $ = (sel, root = document) => root.querySelector(sel);

// ---- state mirror ----------------------------------------------------------

let S = null;
let me = null;              // signed-in user, or null
let pollTimer = null;       // state poll (Pages Functions cannot hold an SSE stream)
let viewList = [];          // tracks currently rendered, by row index
let viewCtx = {};           // extra data for the active view (playlist id, ...)
let plDetail = null;        // full playlist being viewed
let lastRev = -1;           // newest server revision applied
let lastViewSig = '';
let pendingView = null;     // a view the user just clicked, not yet confirmed
let pendingTimer = null;

// The snapshot only carries the list for the view you are looking at — that is
// what keeps a poll at ~4 KB instead of ~34 KB. The cost is that queue, search
// and mix have no data until the server answers. These hold the last list each
// one rendered, so a revisit draws immediately instead of going blank.
const viewCache = { queue: [], search: [], mix: [] };

// 'open' | 'invite' | 'closed', as reported by /api/gate. Only 'invite' makes
// the sign-up form ask for a code; showing the field otherwise was a dead
// control that looked like it should have done something.
let regMode = 'open';

// The catalogue is fetched once and kept here rather than polled: the artist
// list is ~40 KB and changes about once a week.
let CAT = { country: [], global: [], trending: [], countryName: 'Worldwide', ready: false };
let activeTab = 'country';

// ---- tiny helpers ----------------------------------------------------------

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

// Artists without YouTube artwork get one iTunes lookup each, served by
// /api/thumb. Doing it per tile keeps the artist fetch down to two subrequests
// and lets photos arrive progressively.
const thumbUrl = (name) => `/api/thumb?name=${encodeURIComponent(name)}`;

// Decorative artwork: every tile sits beside its own visible title.
function art(url, seed, cls = '') {
  const src = url || letterTile(seed);
  return `<img class="${cls}" src="${esc(src)}" alt="" aria-hidden="true" loading="lazy" decoding="async" data-seed="${esc(seed || '')}">`;
}

// A dead thumbnail URL falls back to the letter tile instead of a broken icon.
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

// ---- transport to the server ----------------------------------------------

let inflight = null;

async function send(cmd, extra = {}, opts = {}) {
  try {
    const res = await fetch('/api/cmd', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cmd, ...extra }),
    });
    // The session expired (or was revoked) while this tab sat open.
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

// ---- audio engine ----------------------------------------------------------

const audio = new Audio();
audio.preload = 'auto';

// Browsers only allow playback from a page that has been interacted with.
// The play() that follows a command response is outside the gesture, so the
// element is unlocked on the first pointer press instead.
let unlocked = false;
function unlockAudio() {
  if (unlocked) return;
  unlocked = true;
  const p = audio.play();
  if (p) p.catch(() => {});
}
document.addEventListener('pointerdown', unlockAudio, { capture: true });

let loadedId = null;
let selfPause = false;
let scrubbing = false;

function audioUrl(videoId) {
  return `/api/stream/${encodeURIComponent(videoId)}`;
}

let prefetched = '';

// Warm the next track's signed URL while the current one plays. HEAD is enough:
// the server resolves and caches, and no audio is transferred. Only fires for
// the one track the server says is next, so it cannot thrash.
function prefetchNext() {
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
  const cur = s.current;
  if (!cur || !cur.videoId) {
    if (!audio.paused) { selfPause = true; audio.pause(); }
    return;
  }

  if (cur.videoId !== loadedId) {
    loadedId = cur.videoId;
    audio.src = audioUrl(cur.videoId);
    audio.load();
  }

  if (s.transport === 'playing' || s.transport === 'loading') {
    // Repeat-one (and resuming a finished track) replays the SAME videoId, so
    // the source is not reloaded - the element is parked at the end and would
    // fire "ended" again immediately. Rewind before starting.
    if (audio.ended || (audio.duration && audio.currentTime >= audio.duration - 0.25)) {
      audio.currentTime = 0;
    }
    if (audio.paused) {
      audio.play().catch(() => {
        // Autoplay blocked (a restored session has no gesture yet). Report what
        // is actually happening instead of leaving the UI claiming it plays.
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
  // Loudness normalisation can only attenuate here: the element's volume caps
  // at 1.0, so a quiet master cannot be lifted without a Web Audio graph.
  const gain = Math.min(1, Number(s.gain) || 1);
  audio.volume = Math.max(0, Math.min(1, (s.volume / 100) * gain));
}

audio.addEventListener('playing', () => {
  document.body.classList.add('is-playing');
  // Reflect it immediately rather than waiting for the next poll: the icon
  // lagged behind the audio by up to 1.5 s otherwise.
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
  send('ended');
});

audio.addEventListener('error', () => {
  if (!loadedId) return;
  toast('Could not load this track');
  if (S) S.transport = 'idle';
});

// ---- ambient bloom ---------------------------------------------------------

// The only colour on the page, and it is the artwork's own. Two layers so a
// track change cross-fades instead of snapping.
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

// ---- render ----------------------------------------------------------------

function apply(snap) {
  if (!snap) return;

  // A poll that started before a command can land after it and carry older
  // state - which would reload the audio source and pause playback. Ignore
  // anything older than what is already on screen.
  if (Number.isFinite(snap.rev)) {
    if (snap.rev < lastRev) return;
    lastRev = snap.rev;
  }

  // While a view switch is in flight, a poll that started earlier still carries
  // the view being left. Applying it dragged the UI back and made the tab look
  // like it had not registered the click, so only the answer we are waiting for
  // gets through.
  if (pendingView && snap.view !== pendingView) return;
  if (pendingView) {
    pendingView = null;
    clearTimeout(pendingTimer);
  }

  S = snap;

  // Remember each scoped list, so switching back to it can draw at once.
  if (snap.view === 'queue') viewCache.queue = snap.queue || [];
  else if (snap.view === 'search') viewCache.search = snap.results || [];
  else if (snap.view === 'mix') viewCache.mix = snap.mix || [];

  syncAudio(snap);
  renderChrome();
  renderGate();
  renderView();
  renderPlayer();
}

// Every tab used to sit still until a full round trip came back: the server owns
// the view, so the click did nothing visible for a few hundred milliseconds.
// Home, playlists, lyrics and now are already complete in the snapshot, and the
// three scoped views keep their last list above, so the switch can be drawn
// immediately and reconciled when the answer lands.
function setView(v) {
  if (!S || !v || v === S.view) return;

  pendingView = v;
  clearTimeout(pendingTimer);
  pendingTimer = setTimeout(() => {
    if (pendingView === v) { pendingView = null; renderChrome(); }
  }, 4000);

  const scoped = v === 'queue' || v === 'search' || v === 'mix';
  const cached = scoped ? viewCache[v] : null;
  const ready = !scoped || (cached && cached.length > 0);

  if (ready) {
    S.view = v;
    if (v === 'queue') S.queue = cached;
    else if (v === 'search') S.results = cached;
    else if (v === 'mix') S.mix = cached;
    lastViewSig = '';
    renderView();
  }
  renderChrome();

  send('setView', { view: v }).then((snap) => {
    // No answer (offline, 401): stop waiting so polls resume.
    if (!snap && pendingView === v) { pendingView = null; renderChrome(); }
  });
}

function renderChrome() {
  $('#status').textContent = S.status || 'Ready';

  const shown = pendingView || S.view;
  document.querySelectorAll('.nav-item').forEach((b) => {
    const v = b.dataset.nav;
    const on = v === shown || (v === 'home' && shown === 'search');
    b.classList.toggle('on', on);
  });

  $('#badgeQ').textContent = S.queueCount > 0 ? S.queueCount : '';
  $('#badgePl').textContent = S.playlists.length ? S.playlists.length : '';
  $('#badgeL').textContent = S.lyricsPending ? '…' : '';

  $('#mixCount').textContent = S.mixCount ? `${S.mixCount} tracks` : '— tracks';
  $('#region').textContent = CAT.countryName || 'Worldwide';
}

function renderPlayer() {
  const cur = S.current;
  const has = S.hasCurrent && cur;

  const img = $('#npImg');
  const src = has ? cur.thumb || letterTile(cur.title) : '';
  // Removing the attribute rather than setting src="" - an empty src makes the
  // browser re-request the page URL.
  if (src) {
    if (img.getAttribute('src') !== src) img.setAttribute('src', src);
  } else if (img.hasAttribute('src')) {
    img.removeAttribute('src');
  }
  img.dataset.seed = has ? cur.title : '';

  // The ambient wash follows the artwork. Keyed on the track, not the URL, so a
  // poll that re-sends the same track does not restart the cross-fade.
  if (has && cur.thumb && cur.videoId !== ambientId) {
    ambientId = cur.videoId;
    setAmbient(cur.thumb);
  }

  $('#npTitle').textContent = has ? cur.title : 'Nothing playing';
  $('#npSub').textContent = has
    ? [cur.artist, cur.album].filter(Boolean).join('  ·  ') || '—'
    : 'Pick a track to begin';

  $('#npArt').classList.toggle('playing', S.transport === 'playing');

  // The button shows what the user asked for. While the stream resolves
  // (transport 'loading') the intent is already "playing", so leaving the play
  // triangle up made it read as a dead button for a second or more.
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

  $('#btnNext').disabled = !(S.queueCount > 0);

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

// Signature gates: rebuild only when the content actually changed, so a
// playing track's progress tick never tears down the list under the cursor.
function viewSignature() {
  if (!S) return '';
  switch (S.view) {
    case 'search': return `search:${S.results.length}:${S.status}`;
    case 'mix': return `mix:${S.mix?.length}:${S.mixLoading}:${S.selectedArtists.join(',')}`;
    case 'playlists': return `pl:${plDetail?.id || ''}:${plDetail?.tracks?.length ?? -1}:${S.playlists.length}`;
    case 'queue': return `q:${S.queueCount}:${S.current?.videoId || ''}:${S.transport}`;
    case 'lyrics': return `ly:${S.current?.videoId || ''}:${S.lyrics?.source || ''}:${S.lyrics?.lines?.length || 0}`;
    case 'now': return `now:${S.current?.videoId || ''}`;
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
    case 'mix': view.innerHTML = renderMixView(); break;
    case 'playlists': view.innerHTML = renderPlaylistsView(); break;
    case 'queue': view.innerHTML = renderQueueView(); break;
    case 'lyrics': view.innerHTML = renderLyricsView(); break;
    case 'now': view.innerHTML = renderNowView(); break;
    default: view.innerHTML = renderHomeView(); break;
  }

  $('#content').scrollTop = scroll;
  refreshLiveBits();
}

// Things that change every frame but must not trigger a rebuild.
function refreshLiveBits() {
  if (S.view === 'lyrics') updateLyricHighlight(true);
  if (S.view === 'queue') {
    const bar = $('.now-card .mini-bar i');
    if (bar && audio.duration) bar.style.width = `${(audio.currentTime / audio.duration) * 100}%`;
  }
}

// ---- row + card builders ---------------------------------------------------

function trackRow(t, i, opts = {}) {
  const isCurrent = S.current && S.current.videoId === t.videoId;
  const actions = [];
  // A queue row plays *out of* the queue, so it must consume its entry rather
  // than start a fresh play and leave a duplicate behind.
  const playAct = opts.queueMode ? 'queueplay' : 'play';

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
      <div class="r-art">${art(t.thumb, t.title)}<span class="play-hint">${icon('play')}</span></div>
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
      <div class="card-art">${art(t.thumb, t.title)}<span class="card-play">${icon('play')}</span></div>
      <div class="card-title">${esc(t.title)}</div>
      <div class="card-sub">${esc(t.artist || '')}</div>
    </button>`;
}

function mosaic(p) {
  const thumbs = (p.thumbs || []).filter(Boolean);
  if (!thumbs.length) return `<div class="mosaic one"><img src="${letterTile(p.name)}" alt=""></div>`;
  if (thumbs.length === 1) return `<div class="mosaic one">${art(thumbs[0], p.name)}</div>`;
  const cells = [];
  for (let i = 0; i < 4; i++) {
    cells.push(thumbs[i] ? art(thumbs[i], p.name) : '<div class="blank"></div>');
  }
  return `<div class="mosaic">${cells.join('')}</div>`;
}

// ---- views -----------------------------------------------------------------

function greeting() {
  const h = new Date().getHours();
  if (h < 5) return 'Still up';
  if (h < 12) return 'Good morning';
  if (h < 18) return 'Good afternoon';
  return 'Good evening';
}

function renderHomeView() {
  const picks = S.picks || [];
  const jump = S.jump || [];
  const trend = CAT.trending || [];

  // One flat list, built before any markup: row indices must match this array
  // exactly, whatever combination of sections happens to be non-empty.
  viewList = [...picks, ...jump, ...trend];
  viewCtx = {};

  const pickBase = 0;
  const jumpBase = picks.length;
  const trendBase = picks.length + jump.length;

  const heroLine = S.mixCount
    ? `${S.selectedArtists.length} artists, ${S.mixCount} tracks, interleaved so no two neighbours repeat.`
    : 'Pick a few artists and Esmeringhoy builds a mix — one search each, then interleaved.';

  // A cover to anchor the page. The first pick, else the top of the chart.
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
            ${art(feature.thumb, feature.title)}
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

  // Mid-search with nothing to show yet: skeletons, not "No results".
  if (S.searching && !viewList.length) {
    return `<div class="sec"><div><h2>Results</h2><p class="sub">Searching…</p></div></div>
      <div class="rows">${skeletonRows(8)}</div>`;
  }

  if (!viewList.length) {
    return `<div class="sec"><div><h2>Search</h2><p class="sub">Nothing here yet.</p></div></div>
      <div class="empty"><div class="big">No results</div><div>Try a song title, an artist, or an album.</div></div>`;
  }
  return `
    <div class="sec"><div><h2>Results</h2><p class="sub">${esc(S.searching ? 'Searching…' : S.status)}</p></div><span class="sec-meta">${viewList.length}</span></div>
    <div class="rows">${viewList.map((t, i) => trackRow(t, i)).join('')}</div>`;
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
    </form>`;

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
        <div class="now-card-art">${art(cur.thumb, cur.title)}</div>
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
    return `<div class="lyrics-wrap"><div class="lyrics-head"><div><p class="eyebrow">Lyrics</p><h2>Nothing playing</h2></div></div>
      <div class="lyr-empty">Play something and the lyrics arrive on their own.</div></div>`;
  }

  let body = '';
  if (S.lyricsPending) {
    body = `<div class="lyr-empty">Looking for lyrics…</div>`;
  } else if (lyr.synced && lyr.lines?.length) {
    // A button, but out of the tab order: 80 focus stops before the transport
    // would be worse for keyboard users than the seek bar they already have.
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
      <div class="lyrics-head">
        <div>
          <p class="eyebrow">${esc(lyr.sourceName || 'Lyrics')}</p>
          <h2>${esc(cur.title)}</h2>
          <p class="sub" style="color:var(--ink-3);font-size:12px;margin-top:6px">${esc(cur.artist || '')}</p>
        </div>
        <div class="lyr-actions">
          <button class="btn ghost" data-act="lyrcycle">Try another source</button>
          <button class="btn ghost" data-act="lyrSources">Sources</button>
        </div>
      </div>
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
  const teaser = lyr.synced && lyr.lines?.length
    ? lyr.lines.slice(0, 3).map((l) => esc(l.text)).join('<br>')
    : lyr.plain
      ? esc(lyr.plain.split('\n').slice(0, 3).join('\n'))
      : 'No lyrics yet.';

  return `
    <div class="np-view">
      <div class="np-big">${art(cur.thumb, cur.title)}</div>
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

// ---- lyrics highlight ------------------------------------------------------

let lastLyricIdx = -2;
let userScrolledAt = 0;

function updateLyricHighlight(force = false) {
  if (!S || S.view !== 'lyrics') return;
  const lyr = S.lyrics;
  if (!lyr?.synced || !lyr.lines?.length) return;

  const pos = audio.currentTime + (S.lyOffset || 0);
  let idx = -1;
  for (let i = 0; i < lyr.lines.length; i++) {
    if (lyr.lines[i].t <= pos) idx = i;
    else break;
  }
  if (idx === lastLyricIdx && !force) return;
  lastLyricIdx = idx;

  const nodes = document.querySelectorAll('.lyr-line');
  nodes.forEach((n, i) => {
    n.classList.toggle('now', i === idx);
    n.classList.toggle('past', i < idx);
  });

  const active = nodes[idx];
  if (active && Date.now() - userScrolledAt > 4000) {
    const box = $('#content');
    // Rect maths, not offsetTop: the lyrics live inside a static container, so
    // offsetTop would be measured against an ancestor that is not the scroller.
    const r = active.getBoundingClientRect();
    const br = box.getBoundingClientRect();
    const delta = r.top - br.top - box.clientHeight / 2 + r.height / 2;
    box.scrollTo({ top: Math.max(0, box.scrollTop + delta), behavior: 'smooth' });
  }
}

// ---- gate ------------------------------------------------------------------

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

  // Always derive the tab state from `activeTab` rather than trusting whatever
  // classes happen to be on the buttons.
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
  // Skeletons mean "still loading". If the catalogue is ready and the list is
  // still empty, showing placeholders forever looks broken — say so instead.
  $('#gateGrid').innerHTML = list.length
    ? list.map((a, i) => `
      <button class="tile ${sel.has(a.name) ? 'sel' : ''}" style="--i:${i}" data-artist="${esc(a.name)}" aria-pressed="${sel.has(a.name)}">
        <span class="tile-art">${art(a.thumb || thumbUrl(a.name), a.name)}<span class="tile-tick">${icon('check')}</span></span>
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

// ---- playlist modal --------------------------------------------------------

let modalTrack = null;

function openPlaylistModal(track) {
  if (!track) return;
  modalTrack = track;
  $('#plModal').hidden = false;

  $('#plTrack').innerHTML = `${art(track.thumb, track.title)}<span>${esc(track.title)} — ${esc(track.artist || '')}</span>`;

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

// ---- lyrics sources --------------------------------------------------------

// The account's provider order IS the chain, so this list is the setting:
// enabled rows in the order they are tried, disabled rows below them.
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
  // The server falls back to the default for an empty list, which would look
  // like the UI ignored the change - refuse it here instead.
  if (!next.length) {
    toast('Keep at least one source');
    return;
  }
  // Await the round trip: re-rendering before the snapshot lands redrew the
  // old order and made the toggle look dead.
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

// ---- account email ---------------------------------------------------------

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
$('#acctSave').addEventListener('click', saveAcctEmail);
$('#acctEmail').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    saveAcctEmail();
  }
});

// ---- toast -----------------------------------------------------------------

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 1900);
}

// ---- wiring ----------------------------------------------------------------

document.querySelectorAll('[data-nav]').forEach((b) => {
  b.addEventListener('click', (e) => {
    e.preventDefault();
    // Returning to Playlists from the sidebar means the list, not the playlist
    // you happened to be reading last.
    if (b.dataset.nav === 'playlists' && S?.view !== 'playlists') plDetail = null;
    setView(b.dataset.nav);
  });
});

// A search round trip is 0.7-2 s. Without this the page sat on whatever was
// there before with no feedback, which reads as a frozen UI.
let searchSeq = 0;
let searchPending = false;

async function runSearch(q) {
  const seq = ++searchSeq;
  searchPending = true;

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
    // A newer query was typed while this one was in flight; its result wins.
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
    runSearch(q);
  }
});

let searchTimer = null;
$('#q').addEventListener('input', (e) => {
  const q = e.target.value.trim();
  clearTimeout(searchTimer);
  if (q.length < 2) return;
  searchTimer = setTimeout(() => runSearch(q), 380);
});

$('#btnPlay').addEventListener('click', () => send('togglePlay'));
$('#btnNext').addEventListener('click', () =>
  send('next', { pos: audio.currentTime || 0, dur: audio.duration || 0 }));
$('#btnPrev').addEventListener('click', () => {
  // Under three seconds in, go back a track; past that, restart this one.
  if (audio.currentTime > 3) audio.currentTime = 0;
  else send('prev');
});
$('#btnShuffle').addEventListener('click', () => send('shuffle'));
$('#btnRepeat').addEventListener('click', () => send('repeat'));

$('#npArt').addEventListener('click', () => {
  if (S?.hasCurrent) setView('now');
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
  // The range input is in SECONDS (max = duration, value = position), not
  // percent. Treating the value as a percentage sent currentTime far past the
  // end of the track, so a click on the bar jumped straight to the next song.
  const dur = audio.duration || 0;
  if (!dur) return;
  const want = Math.min(dur, Math.max(0, Number(e.target.value) || 0));
  audio.currentTime = want;
  setFill(e.target, (want / dur) * 100);
});
$('#seek').addEventListener('change', () => { scrubbing = false; });

// Tap a synced lyric to jump to that moment. The line's time is in the track's
// timeline, so the lyric offset has to come back off it - the same offset the
// highlighter adds on the way in.
$('#view').addEventListener('click', (e) => {
  const line = e.target.closest('.lyr-line[data-t]');
  if (!line) return;
  const t = Number(line.dataset.t);
  if (!Number.isFinite(t)) return;

  const offset = Number(S?.lyOffset) || 0;
  const dur = audio.duration;
  const want = Math.max(0, t - offset);
  audio.currentTime = Number.isFinite(dur) && dur > 0 ? Math.min(want, dur - 0.15) : want;

  // Tapping a line on a paused track should start it, not silently move a
  // playhead nobody can hear.
  if (audio.paused) {
    audio.play().catch(() => {
      if (S && S.transport === 'playing') send('transport', { state: 'paused' }, { silent: true });
    });
  }
});

$('#openMix').addEventListener('click', () => setView('mix'));
$('#changeArtists').addEventListener('click', () => send('changeArtists'));

// Gate tabs. Scoped to .gate-tabs: the auth screen uses .tab too, and binding
// every .tab here meant "Create account" set activeTab to undefined and the
// picker rendered the Global list under the Country heading.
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
  // Remembered server-side, otherwise the next state push would reopen it.
  send('skipGate');
});

// Playlist modal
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

// View-level delegation: one listener for every rendered control.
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
      setView(node.dataset.v);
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
      // force: this button means "build it again", so it must not be skipped
      // by the "selection has not changed" check that guards the gate's Build.
      send('buildMix', { force: true });
      break;

    case 'plopen': {
      const id = node.dataset.id;
      const res = await fetch(`/api/playlist/${encodeURIComponent(id)}`);
      plDetail = res.ok ? await res.json() : null;
      lastViewSig = '';
      renderView();
      break;
    }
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
      send('lyricsCycle');
      break;
    case 'lyrSources':
      openSourceModal();
      break;
    default:
      break;
  }
});

// Playlist creation form (rendered inside the view, so it is delegated).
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

$('#content').addEventListener('wheel', () => { userScrolledAt = Date.now(); }, { passive: true });
$('#content').addEventListener('touchmove', () => { userScrolledAt = Date.now(); }, { passive: true });

async function reloadDetail(id) {
  const res = await fetch(`/api/playlist/${encodeURIComponent(id)}`);
  if (res.ok) plDetail = await res.json();
  lastViewSig = '';
  renderView();
}

// Keyboard: "/" focuses search, space toggles playback.
document.addEventListener('keydown', (e) => {
  const typing = /^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName || '');

  if (e.key === '/' && !typing) {
    e.preventDefault();
    $('#q').focus();
  }
  if (e.key === 'Escape') {
    if (!$('#acctModal').hidden) closeAcctModal();
    else if (!$('#srcModal').hidden) closeSourceModal();
    else if (!$('#plModal').hidden) closePlaylistModal();
    else if (document.activeElement === $('#q')) $('#q').blur();
  }
  if (e.code === 'Space' && !typing && $('#plModal').hidden) {
    e.preventDefault();
    send('togglePlay');
  }
});

// ---- frame loop ------------------------------------------------------------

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
  if (S.view === 'queue') {
    const bar = $('.now-card .mini-bar i');
    if (bar && dur) bar.style.width = `${(pos / dur) * 100}%`;
  }
}

// ---- accounts --------------------------------------------------------------

let authMode = 'login';

function authError(msg) {
  const el = $('#authError');
  el.textContent = msg || '';
  el.classList.toggle('bad', Boolean(msg));
}

let codeSent = false;   // the email-code flow is two steps
let codeEmail = '';

// Everything the three modes need, derived from state rather than toggled in
// several places.
function renderAuthFields() {
  const isCode = authMode === 'code';
  const isRegister = authMode === 'register';
  const sent = isCode && codeSent;

  $('#fieldUser').hidden = isCode;
  $('#fieldPass').hidden = isCode;
  $('#authConfirmField').hidden = !isRegister;
  $('#fieldInvite').hidden = !isRegister || regMode !== 'invite';

  $('#fieldEmail').hidden = !(isRegister || (isCode && !sent));
  $('#fieldCode').hidden = !sent;
  $('#resendCode').hidden = !sent;
  $('#hintCode').textContent = sent && codeEmail
    ? `Sent to ${codeEmail}. It expires in 10 minutes.`
    : 'It expires in 10 minutes.';

  // The constraints only matter when the account is being created. On sign-in
  // they are rules you cannot act on, sitting between you and the button.
  $('#hintUser').hidden = !isRegister;
  $('#hintPass').hidden = !isRegister;
  $('#authNote').hidden = !isRegister;
  // In register mode the email is optional, so the hint says so; in code mode
  // it is the whole point of the form.
  $('#hintEmail').hidden = isCode;

  $('#authSubmit .btn-label').textContent = isCode
    ? (sent ? 'Sign in' : 'Email me a code')
    : (isRegister ? 'Create account' : 'Sign in');

  $('#authPass').setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
}

function setAuthMode(mode) {
  if (mode !== authMode) {
    codeSent = false;
    codeEmail = '';
    stopResendCountdown();
  }
  authMode = mode;
  document.querySelectorAll('[data-auth]').forEach((t) => {
    const on = t.dataset.auth === mode;
    t.classList.toggle('on', on);
    t.setAttribute('aria-selected', on ? 'true' : 'false');
  });

  $('#authNote').textContent = 'Hashed with PBKDF2 — the plain password is never stored.';
  renderAuthFields();
  authError('');
}

function setUser(user) {
  me = user || null;
  $('#userName').textContent = me ? me.username : '—';
  $('#userWrap').hidden = !me;
}

function showAuth(mode = 'login') {
  disconnectStream();
  setAuthMode(mode);
  // Back to a clean, masked form every time the screen is opened.
  $('#authPass').type = 'password';
  $('#peekPass').setAttribute('aria-pressed', 'false');
  $('#peekPass').setAttribute('aria-label', 'Show password');
  $('#capsHint').hidden = true;
  $('#auth').hidden = false;
  $('#auth').classList.remove('leaving');
  authError('');
  setTimeout(() => $('#authUser').focus(), 60);
}

// Everything a signed-out tab has to do, in one place. Three things can discover
// a dead session - the logout button, a rejected command, and a poll - and they
// used to disagree: only the button stopped the audio, so a tab that lost its
// session kept playing music for an account that was no longer signed in.
function signOutLocally(mode = 'login') {
  stopPolling();
  setUser(null);
  resetClientState(); // clears S and tears down the audio element
  showAuth(mode);
}

function hideAuth() {
  const el = $('#auth');
  if (el.hidden) return;
  // Fade into the app instead of cutting to it. 240ms matches the CSS.
  el.classList.add('leaving');
  setTimeout(() => {
    el.hidden = true;
    el.classList.remove('leaving');
  }, 240);
}

// ---- auth field affordances ------------------------------------------------

$('#peekPass').addEventListener('click', (e) => {
  // Inside a <label> otherwise, which would refocus the input and fight this.
  e.preventDefault();
  const input = $('#authPass');
  const btn = $('#peekPass');
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', show ? 'true' : 'false');
  btn.setAttribute('aria-label', show ? 'Hide password' : 'Show password');
  input.focus({ preventScroll: true });
  // Keep the caret where it was; changing type resets it to 0 in some engines.
  const end = input.value.length;
  try { input.setSelectionRange(end, end); } catch {}
});

// Caps Lock turns a password into a support ticket, so say so.
function syncCaps(e) {
  let on = false;
  try { on = e.getModifierState && e.getModifierState('CapsLock'); } catch {}
  $('#capsHint').hidden = !on;
}
$('#authPass').addEventListener('keydown', syncCaps);
$('#authPass').addEventListener('keyup', syncCaps);
$('#authPass').addEventListener('blur', () => { $('#capsHint').hidden = true; });

// Cloudflare Pages Functions cannot hold a connection open the way a Node
// server can, so state is polled. 1.5 s is invisible for the things that arrive
// asynchronously (radio landing, mix progress, lyrics) and costs two indexed D1
// reads per poll.
const POLL_MS = 1500;

async function pollOnce() {
  // While a search is in flight its response is authoritative; a poll that
  // started earlier still carries the previous view and would yank the page
  // back to it.
  if (searchPending) return;
  try {
    const res = await fetch('/api/state');
    if (res.status === 401) {
      signOutLocally();
      return;
    }
    if (res.ok) apply(await res.json());
  } catch {
    // transient; the next tick retries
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

// Coming back to a hidden tab should not wait for the next tick.
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && pollTimer) pollOnce();
});

function disconnectStream() {
  stopPolling();
}

// The catalogue warms in the background on a cold start, so a not-ready reply is
// retried rather than treated as empty.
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
    // leave the previous catalogue in place
  }
}

// Anything bound to the previous account has to go, or the next one inherits
// a queue, a loaded track and a rendered view that are not theirs.
function resetClientState() {
  S = null;
  viewList = [];
  viewCtx = {};
  plDetail = null;
  lastViewSig = '';
  lastLyricIdx = -2;
  lastRev = -1;
  loadedId = null;
  // A pending switch or a cached list belongs to the account that just left.
  pendingView = null;
  clearTimeout(pendingTimer);
  viewCache.queue = [];
  viewCache.search = [];
  viewCache.mix = [];
  // A tab left on "Global" by the previous account must not decide what the
  // next one sees first.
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
  t.addEventListener('click', () => setAuthMode(t.dataset.auth));
});

// Typing again clears the red state on the hint.
['#authUser', '#authPass'].forEach((sel) => {
  $(sel).addEventListener('input', () => {
    $('#hintUser').classList.remove('bad');
    $('#hintPass').classList.remove('bad');
  });
});

// Mirrors the server's rules so a rejection is caught before the round trip and
// shown next to the field that caused it.
const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;
const MIN_PASSWORD = 8;

// ---- resend ----------------------------------------------------------------

let resendTimer = null;
let resendLeft = 0;

function renderResend() {
  const btn = $('#resendCode');
  if (!btn) return;
  btn.disabled = resendLeft > 0;
  btn.textContent = resendLeft > 0 ? `Resend in ${resendLeft}s` : 'Resend code';
}

// Mirrors the server's cooldown so the button is disabled for exactly as long
// as another request would be refused.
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
  const btn = $('#resendCode');
  btn.disabled = true;
  btn.textContent = 'Sending…';

  try {
    const res = await fetch('/api/auth/email/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: codeEmail }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      // The server knows exactly how many seconds remain; honour that instead
      // of restarting a guess of our own.
      const wait = /Wait (\d+)s/.exec(data.error || '');
      authError(data.error || 'Could not resend the code.');
      if (wait) startResendCountdown(Number(wait[1]));
      else renderResend();
      return;
    }

    authError('');
    $('#hintCode').textContent = `New code sent to ${codeEmail}. It expires in 10 minutes.`;
    $('#authCode').value = '';
    $('#authCode').focus();
    startResendCountdown(45);
  } catch {
    authError('Cannot reach the server.');
    renderResend();
  }
}

$('#resendCode').addEventListener('click', resendCode);

// Two steps: ask for a code, then exchange it for a session. The same button
// drives both, because a second button in a two-field form is a puzzle.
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

    btn.disabled = true;
    btn.classList.add('is-loading');
    $('#authSubmit .btn-label').textContent = 'Sending…';
    try {
      const res = await fetch('/api/auth/email/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        authError(data.error || 'Could not send the code.');
        return;
      }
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

  btn.disabled = true;
  btn.classList.add('is-loading');
  $('#authSubmit .btn-label').textContent = 'Signing in…';
  try {
    const res = await fetch('/api/auth/email/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: codeEmail, code }),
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
    // Say so when a code made a new account, otherwise signing in with an
    // address that was never linked looks like it lost the old account.
    if (data.created) toast('New account created for that address');
    $('#authCode').value = '';
    codeSent = false;
  } catch {
    authError('Cannot reach the server.');
  } finally {
    done();
  }
}

$('#authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (authMode === 'code') return submitCode();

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

  if (authMode === 'register' && password !== $('#authPass2').value) {
    return authError('The two passwords do not match.');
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
        // Optional on register, but it is what lets this account use a code
        // later instead of creating a second account on the same address.
        ...(authMode === 'register' && $('#authEmail').value.trim()
          ? { email: $('#authEmail').value.trim() }
          : {}),
        // Only meaningful when the server is invite-only; empty everywhere else.
        ...(authMode === 'register' && $('#authInvite').value.trim()
          ? { invite: $('#authInvite').value.trim() }
          : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      // The server wants a code but the field was hidden — reveal it rather
      // than leaving someone with no way to enter one.
      if (/invite/i.test(data.error || '')) {
        regMode = 'invite';
        renderAuthFields();
        setTimeout(() => $('#authInvite').focus(), 40);
      }
      authError(data.error || 'Something went wrong.');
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
  } catch {
    authError('Cannot reach the server.');
  } finally {
    btn.disabled = false;
    btn.classList.remove("is-loading");
    $("#authSubmit .btn-label").textContent = label;
  }
});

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

// ---- gate ------------------------------------------------------------------
// A drag-the-piece challenge before the site. Shown on new addresses and
// occasionally after that; a pass is bound to the IP that solved it.

let cap = null;         // { id, x, moves, t0 }
let capPass = null;     // resolves when the gate is cleared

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

  // Dragging must not be the only way through: WCAG treats drag-only as a
  // failure, so the same control answers to the arrow keys.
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
      // The server tells us whether sign-up wants an invite code, so the field
      // is only shown when it is actually read.
      regMode = body.registration || 'open';
    }
  } catch {
    // If the gate itself is unreachable, do not lock the user out of their own
    // site over it.
    return true;
  }
  if (!required) return true;

  $('#captcha').hidden = false;
  await loadChallenge();
  $('#capPiece').focus();
  return new Promise((resolve) => { capPass = resolve; });
}

// ---- boot ------------------------------------------------------------------

function restoreAudio() {
  // Restore the last track without autoplaying: browsers block audio until a
  // gesture, and resuming something the user did not ask for is rude.
  if (S?.hasCurrent && S.current) {
    loadedId = S.current.videoId;
    audio.src = audioUrl(loadedId);
    audio.load();
  }
}

async function boot() {
  try {
    // The gate runs before anything else; a cleared gate resolves immediately
    // when the address already has a pass.
    await runGate();

    const meRes = await fetch('/api/auth/me');
    if (meRes.status === 401) {
      setUser(null);
      showAuth('login');
      return;
    }
    const info = await meRes.json();
    setUser(info.user);

    const res = await fetch('/api/state');
    if (res.status === 401) {
      showAuth('login');
      return;
    }
    apply(await res.json());
    connectStream();
    loadCatalog();
    restoreAudio();
  } catch {
    $('#view').innerHTML = `<div class="empty"><div class="big">Server not reachable</div><div>Start it with <code>npm start</code>, then reload.</div></div>`;
  } finally {
    // Until this point the shell is empty — showing it means the page snaps
    // into shape a moment after paint. Reveal it once there is something real.
    document.documentElement.classList.remove('booting');
  }
}

setUser(null);
requestAnimationFrame(frame);
boot();
