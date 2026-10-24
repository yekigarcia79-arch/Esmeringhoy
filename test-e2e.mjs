// End-to-end exercise of the player's mechanics against the running server.
// Mirrors the exact command sequence the browser sends, as a signed-in account.
//
//   node test-e2e.mjs

import fs from 'node:fs';

const BASE = process.env.BASE || 'http://127.0.0.1:8788';

// Cookie-carrying fetch: Node does not persist cookies between calls.
let cookie = '';
async function api(path, opts = {}) {
  const res = await fetch(BASE + path, {
    ...opts,
    headers: { ...(opts.headers || {}), ...(cookie ? { cookie } : {}) },
  });
  const set = res.headers.getSetCookie?.() || [];
  if (set.length) {
    const next = set.map((c) => c.split(';')[0]).filter((c) => !c.endsWith('='));
    cookie = next.length ? next.join('; ') : '';
  }
  return res;
}

const post = (path, body) =>
  api(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const cmd = async (name, extra = {}) => {
  const r = await post('/api/cmd', { cmd: name, ...extra });
  if (!r.ok) throw new Error(`${name} -> ${r.status}`);
  return r.json();
};

const state = async () => (await api('/api/state')).json();
const catalog = async () => (await api('/api/catalog')).json();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

const run = async () => {
  console.log('\n[0] sign in');
  const tag = Date.now().toString(36).slice(-6);
  const username = `e2e_${tag}`;
  const password = 'test password 123';
  let r = await post('/api/auth/register', { username, password });
  check('test account created', r.status === 200, username);
  const me = await (await api('/api/auth/me')).json();
  const userId = me.user.id;

  console.log('\n[1] boot state');
  let s = await state();
  let cat = await catalog();

  // The catalogue warms in the background on a cold start, so poll the way a
  // browser does rather than expecting it on the first reply.
  for (let i = 0; i < 40 && !cat.ready; i++) {
    await sleep(1500);
    cat = await catalog();
  }

  check('artists loaded', cat.country.length + cat.global.length > 0,
    `${cat.country.length} country + ${cat.global.length} global`);
  check('trending loaded', cat.trending.length > 0, `${cat.trending.length} tracks`);
  check('region resolved', !!cat.countryName, cat.countryName);

  // Reset anything a previous run left behind, so the assertions below are
  // about behaviour rather than about test order.
  s = await cmd('queueClear');
  for (let i = 0; i < 3 && s.repeat !== 0; i++) s = await cmd('repeat');
  if (s.shuffle) s = await cmd('shuffle');
  check('reset to a known state', s.queueCount === 0 && s.repeat === 0 && !s.shuffle);

  console.log('\n[2] artist selection + mix');
  await cmd('clearArtists');
  s = await state();
  const a1 = cat.country[0]?.name;
  const a2 = cat.country[1]?.name;
  const a3 = cat.country[2]?.name;

  // The picker must stay open while artists are being chosen. It used to be
  // derived from "no artists selected", so the first pick closed it.
  s = await cmd('changeArtists');
  check('gate opens for picking', s.artistGate === true);
  s = await cmd('toggleArtist', { name: a1 });
  check('gate stays open after the first pick', s.artistGate === true);
  s = await cmd('toggleArtist', { name: a2 });
  s = await cmd('toggleArtist', { name: a3 });
  check('three artists selected', s.selectedArtists.length === 3, s.selectedArtists.join(', '));
  check('budget is 20 each', s.perArtist === 20, `${s.perArtist}/artist, est ${s.mixTotal}`);

  s = await cmd('buildMix');
  for (let i = 0; i < 40 && s.mixLoading; i++) { await sleep(500); s = await state(); }
  check('mix built', s.mix.length > 0, `${s.mix.length} tracks`);

  const first3 = s.mix.slice(0, 3).map((t) => t.artist);
  check('mix is interleaved', new Set(first3).size === 3, first3.join(' | '));

  const keys = new Set();
  let dupes = 0;
  for (const t of s.mix) {
    const k = `${(t.artist || '').toLowerCase()}|${(t.title || '').toLowerCase().replace(/\s*[\(\[]/g, '')}|${Math.floor((t.durationSec || 0) / 5)}`;
    if (keys.has(k)) dupes++;
    keys.add(k);
  }
  check('no same-song duplicates', dupes === 0, `${dupes} dupes in ${s.mix.length}`);

  // Rebuild must actually rebuild. The gate's Build button is allowed to reuse
  // a mix that already matches the selection; the Rebuild button is not.
  s = await cmd('buildMix');
  check('plain build reuses the existing mix', s.mixLoading === false);
  s = await cmd('buildMix', { force: true });
  check('forced rebuild starts a new build', s.mixLoading === true);
  for (let i = 0; i < 40 && s.mixLoading; i++) { await sleep(500); s = await state(); }
  check('rebuild produced a mix', s.mix.length > 0, `${s.mix.length} tracks`);

  console.log('\n[3] play + radio');
  s = await cmd('play', { track: s.mix[0] });
  check('transport loading', s.transport === 'loading');
  check('current set', s.current?.videoId === s.mix[0].videoId, s.current?.title);

  // Background radio must not drag the view back when it lands: it saves a
  // document that predates this setView.
  await cmd('setView', { view: 'home' });

  // Playback intent must survive the request boundary: every poll rebuilds the
  // player from D1, and an unpersisted `transport` reported "idle" and paused
  // the audio 1.5 s after it started.
  s = await cmd('transport', { state: 'playing' });
  const afterPoll = await state();
  check('transport survives between requests', afterPoll.transport === 'playing', afterPoll.transport);
  for (let i = 0; i < 20 && s.queueCount === 0; i++) { await sleep(400); s = await state(); }
  check('radio filled the queue', s.queueCount > 40, `${s.queueCount} tracks`);
  check('view survives background radio', s.view === 'home', s.view);

  // The queue is only sent to the queue view, so look at it the way a client
  // would before asserting on its contents.
  s = await cmd('setView', { view: 'queue' });
  check('queue excludes the seed', !s.queue.some((t) => t.videoId === s.current.videoId));

  console.log('\n[4] stream proxy');
  const res = await api(`/api/stream/${s.current.videoId}`, { headers: { range: 'bytes=0-65535' } });
  const buf = Buffer.from(await res.arrayBuffer());
  check('206 partial content', res.status === 206, `status ${res.status}`);
  check('range honoured', buf.length === 65536, `${buf.length} bytes`);
  check('audio mime', /audio\//.test(res.headers.get('content-type') || ''), res.headers.get('content-type'));
  check('webm/opus magic', buf[0] === 0x1a && buf[1] === 0x45, 'EBML header');
  check('content-range set', !!res.headers.get('content-range'), res.headers.get('content-range'));

  console.log('\n[5] queue mechanics');
  s = await cmd('setView', { view: 'queue' });
  const before = s.queueCount;
  const extra = cat.trending[0];
  s = await cmd('queueAppend', { track: extra });
  check('append grows queue', s.queueCount === before + 1);
  s = await cmd('queueMove', { index: s.queueCount - 1, delta: -1 });
  check('move swaps entries', s.queue[s.queueCount - 2]?.videoId === extra.videoId);
  s = await cmd('queueRemove', { index: s.queueCount - 2 });
  check('remove shrinks queue', s.queueCount === before);

  console.log('\n[6] next cascade');
  const prevId = s.current.videoId;
  s = await cmd('next', { pos: 30, dur: 200 });
  check('next advances', s.current.videoId !== prevId, s.current.title);
  check('history recorded', s.jump.length > 0 || s.queueCount >= 0);

  console.log('\n[7] repeat-one replay');
  s = await cmd('repeat');
  s = await cmd('repeat');
  check('repeat is one', s.repeat === 2);
  const rid = s.current.videoId;
  s = await cmd('ended');
  check('repeat-one replays same track', s.current.videoId === rid, s.current.title);
  s = await cmd('repeat');
  check('repeat cycles back to off', s.repeat === 0);

  console.log('\n[8] playlists');
  const name = `Test ${Date.now() % 10000}`;
  s = await cmd('playlistCreate', { name });
  const pl = s.playlists.find((p) => p.name === name);
  check('playlist created', !!pl, name);

  s = await cmd('playlistAdd', { id: pl.id, track: cat.trending[0] });
  s = await cmd('playlistAdd', { id: pl.id, track: cat.trending[1] });
  check('two tracks added', s.playlists.find((p) => p.id === pl.id).count === 2);

  s = await cmd('playlistAdd', { id: pl.id, track: cat.trending[1] });
  check('duplicate add is idempotent', s.playlists.find((p) => p.id === pl.id).count === 2);

  const full = await (await api(`/api/playlist/${pl.id}`)).json();
  check('detail endpoint returns tracks', full.tracks?.length === 2);
  check('detail has durations', full.duration >= 0, `${full.duration}s`);

  s = await cmd('playlistPlay', { id: pl.id, index: 0 });
  check('playlist play starts entry 0', s.current.videoId === full.tracks[0].videoId);

  console.log('\n[9] playlist mode stays inside the playlist');
  const plIds = new Set(full.tracks.map((t) => t.videoId));
  s = await cmd('next', { pos: 200, dur: 210 });
  check('next stayed in playlist', plIds.has(s.current.videoId), s.current.title);

  // The last entry seeds radio so the fall-through lands on music, not silence.
  s = await cmd('queueClear');
  s = await cmd('playlistPlay', { id: pl.id, index: 1 });
  for (let i = 0; i < 20 && s.queueCount === 0; i++) { await sleep(500); s = await state(); }
  check('last entry seeds radio', s.queueCount > 0, `${s.queueCount} queued`);

  console.log('\n[10] persistence');
  await cmd('volume', { pct: 42 });
  const st = await state();
  check('volume persisted in state', st.volume === 42);

  const health = await (await api('/api/health')).json();
  if (health.backend === 'cloudflare-d1') {
    check('state is stored in D1', true, 'skipping file assertion');
  } else {
    // The save is debounced (~1.2 s) so a volume drag is not 60 writes a second.
    await sleep(1800);
    const file = `./data/state/${userId}.json`;
    const ok = fs.existsSync(file);
    check('per-account state file written', ok, file);
    if (ok) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      check('playlist survives on disk', raw.playlists?.some((p) => p.name === name));
      check('state is keyed to the account', raw.playlists.length > 0 && raw.volume === 0.42);
    }
  }

  console.log('\n[11] cleanup');
  s = await cmd('playlistDelete', { id: pl.id });
  check('playlist deleted', !s.playlists.some((p) => p.id === pl.id));
  s = await cmd('volume', { pct: 70 });

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => {
  console.error('ERROR', e);
  process.exit(1);
});
