// Access rules and rate-limit counters, tested without a server.
//
//   node test-rules.mjs
//
// Two things live here because both are pure: what the fixed-window counter
// does over time, and who is allowed to stream or register. D1 is stubbed with
// a Map and Date.now is pinned, so a ten-minute window can be walked in
// milliseconds. The live behaviour of the same rules is test-access.mjs.

import { hit, reset, peek, commit } from './functions/_lib/limits.js';
import { mayStream, registrationRefusal, registrationMode } from './functions/_lib/access.js';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

// ---- the stub --------------------------------------------------------------

function fakeDb() {
  const rows = new Map();
  let broken = false;

  const DB = {
    prepare(sql) {
      let args = [];
      const stmt = {
        bind(...a) { args = a; return stmt; },
        async first() {
          if (broken) throw new Error('d1 unavailable');
          if (!/FROM cache WHERE key/.test(sql)) throw new Error(`unexpected first(): ${sql}`);
          const r = rows.get(args[0]);
          return r ? { value: r.value, expires_at: r.expires_at } : null;
        },
        async run() {
          if (broken) throw new Error('d1 unavailable');
          if (!/INSERT INTO cache/.test(sql)) throw new Error(`unexpected run(): ${sql}`);
          rows.set(args[0], { value: args[1], expires_at: args[2] });
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  };

  return { env: { DB }, rows, breakIt() { broken = true; } };
}

// Pin the clock: limits.js reads Date.now()/1000.
const realNow = Date.now;
let clock = 1_700_000_000;
Date.now = () => clock * 1000;
const advance = (sec) => { clock += sec; };

// ---- counters --------------------------------------------------------------

async function counters() {
  console.log('\n[1] counting inside one window');
  const { env, rows } = fakeDb();

  let r = await hit(env, 'k', 3, 60);
  check('first hit counts 1 and passes', r.count === 1 && r.over === false, `count ${r.count}`);
  check('window opens at t+60', rows.get('k').expires_at === clock + 60, `exp ${rows.get('k').expires_at - clock}s`);

  r = await hit(env, 'k', 3, 60);
  check('second hit counts 2 and passes', r.count === 2 && r.over === false, `count ${r.count}`);
  check('expiry did not move', rows.get('k').expires_at === clock + 60, `exp ${rows.get('k').expires_at - clock}s`);

  r = await hit(env, 'k', 3, 60);
  check('third hit is at the limit, still passes', r.count === 3 && r.over === false, `count ${r.count}`);

  r = await hit(env, 'k', 3, 60);
  check('fourth hit is refused', r.count === 4 && r.over === true, `count ${r.count}`);

  console.log('\n[2] the window actually ends');
  advance(30);
  r = await hit(env, 'k', 3, 60);
  check('mid-window, still refused', r.over === true, `count ${r.count}`);

  advance(31); // 61s past the window's start
  r = await hit(env, 'k', 3, 60);
  check('after the window, counting starts over', r.count === 1 && r.over === false, `count ${r.count}`);
  check('and a fresh window was opened', rows.get('k').expires_at === clock + 60);

  console.log('\n[3] steady traffic behaves');
  const under = fakeDb();
  let refused = 0;
  for (let i = 0; i < 20; i++) {
    advance(30);
    if ((await hit(under.env, 'under', 5, 60)).over) refused++;
  }
  check('2 hits per window against a limit of 5: never refused', refused === 0, `${refused} refusals`);

  // The regression: a sliding expiry pushed the boundary forward on every
  // write, so a client that kept asking never reached the end of its window.
  const cont = fakeDb();
  let overAtSixty = null;
  for (let t = 0; t <= 70; t += 10) {
    if (t) advance(10);
    const res = await hit(cont.env, 'cont', 3, 60);
    if (t === 60) overAtSixty = res.over;
  }
  check('a window that is still being hit still ends', overAtSixty === false, `over=${overAtSixty}`);

  console.log('\n[4] a broken counter fails open');
  const broken = fakeDb();
  broken.breakIt();
  r = await hit(broken.env, 'x', 1, 60);
  check('unreadable cache does not lock anyone out', r.over === false && r.count === 0);

  console.log('\n[5] reset');
  const rs = fakeDb();
  await hit(rs.env, 'r', 1, 60);
  r = await hit(rs.env, 'r', 1, 60);
  check('two hits against a limit of 1 is over', r.over === true);
  await reset(rs.env, 'r');
  r = await hit(rs.env, 'r', 1, 60);
  check('reset forgives earlier hits', r.count === 1 && r.over === false);
}

// ---- who may stream --------------------------------------------------------

function streaming() {
  console.log('\n[6] a stream request has to name a track you have');
  const track = (id) => ({ videoId: id, title: id, artist: 'x' });

  check('no document, no stream', mayStream(null, 'abc') === false);
  check('empty document, no stream', mayStream({}, 'abc') === false);
  check('empty id is never allowed', mayStream({ current: track('abc') }, '') === false);

  check('the current track is allowed', mayStream({ current: track('abc') }, 'abc') === true);
  check('a queued track is allowed', mayStream({ queue: [track('abc')] }, 'abc') === true);
  check('a track just played is allowed', mayStream({ history: [track('abc')] }, 'abc') === true);

  const browsed = { results: [track('abc')], mix: [track('abc')] };
  check('a search result is NOT allowed on its own', mayStream(browsed, 'abc') === false);
  check('a mix entry is NOT allowed on its own', mayStream({ mix: [track('abc')] }, 'abc') === false);

  const full = { current: track('cur'), queue: [track('q1')], history: [track('h1')] };
  check('another id in the same document is refused', mayStream(full, 'other') === false);
  check('the current one still is', mayStream(full, 'cur') === true);

  check('malformed entries do not throw', mayStream({ queue: [null, 3, 'x'], current: null }, 'abc') === false);
  check('a non-object document is refused', mayStream('nope', 'abc') === false);
}

// ---- the audio budget ------------------------------------------------------

async function budgets() {
  console.log('\n[8] the 4 GB audio budget');
  const { env } = fakeDb();
  const TRACK = 5_400_000;          // a 3.5-minute track at ~207 kbps
  const CAP = 4_000_000_000;        // STREAM_MAX_BYTES in the router

  let s = await peek(env, 'stream:1');
  check('an unseen account starts at zero', s.count === 0 && s.bytes === 0 && !s.failed);

  await commit(env, 'stream:1', s, { requests: 1, bytes: TRACK }, 86400);
  s = await peek(env, 'stream:1');
  check('one track recorded', s.count === 1 && s.bytes === TRACK, `${s.bytes} bytes`);
  check('the window is a day', s.expiresAt === clock + 86400);

  // A heavy day: 70 tracks is about four hours of playback, five Range
  // requests each. That is the realistic ceiling for one person.
  for (let i = 1; i < 70; i++) {
    s = await peek(env, 'stream:1');
    await commit(env, 'stream:1', s, { requests: 5, bytes: TRACK }, 86400);
  }
  s = await peek(env, 'stream:1');
  check('a four-hour day costs under a tenth of the budget',
    s.bytes === 70 * TRACK && s.bytes < CAP * 0.10,
    `${(s.bytes / 1e6).toFixed(0)} MB, ${((s.bytes / CAP) * 100).toFixed(1)}%`);

  // A ripper: tracks as fast as the key limit allows, until it stops.
  let taken = 70;
  while (s.bytes < CAP && taken < 2000) {
    s = await peek(env, 'stream:1');
    await commit(env, 'stream:1', s, { requests: 2, bytes: TRACK }, 86400);
    s = await peek(env, 'stream:1');
    taken++;
  }
  check('it stops at roughly 740 tracks, not 36,000', taken > 700 && taken < 800, `${taken} tracks`);
  check('and the cap is what stopped it', s.bytes >= CAP, `${(s.bytes / 1e9).toFixed(2)} GB`);
  check('the window never slid forward', s.expiresAt === clock + 86400);

  advance(86401);
  s = await peek(env, 'stream:1');
  check('after a day the allowance is back', s.count === 0 && s.bytes === 0);

  console.log('\n[9] a broken budget fails open');
  const broken = fakeDb();
  broken.breakIt();
  const st = await peek(broken.env, 'stream:9');
  check('an unreadable budget does not silence the account', st.failed === true && st.bytes === 0);
}

// ---- who may register ------------------------------------------------------

function registration() {
  console.log('\n[7] registration modes');
  check('defaults to open', registrationMode({}) === 'open');
  check('an unknown value falls back to open', registrationMode({ REGISTRATION: 'banana' }) === 'open');
  check('case does not matter', registrationMode({ REGISTRATION: 'CLOSED' }) === 'closed');

  check('open lets anyone in', registrationRefusal({}, {}) === null);
  check('closed refuses', /closed/i.test(registrationRefusal({ REGISTRATION: 'closed' }, {}) || ''));
  check('closed refuses even with a code',
    /closed/i.test(registrationRefusal({ REGISTRATION: 'closed', REGISTRATION_INVITE: 'x' }, { invite: 'x' }) || ''));

  const invite = { REGISTRATION: 'invite', REGISTRATION_INVITE: 'sesame' };
  check('invite accepts the right code', registrationRefusal(invite, { invite: 'sesame' }) === null);
  check('invite refuses a wrong code', registrationRefusal(invite, { invite: 'wrong' }) !== null);
  check('invite refuses a missing code', registrationRefusal(invite, {}) !== null);
  check('an unset invite code does not mean "anyone"',
    registrationRefusal({ REGISTRATION: 'invite' }, { invite: '' }) !== null);
  check('an unset invite code rejects a guess',
    registrationRefusal({ REGISTRATION: 'invite' }, { invite: 'sesame' }) !== null);
}

// ---- run -------------------------------------------------------------------

const run = async () => {
  await counters();
  streaming();
  await budgets();
  registration();
  Date.now = realNow;
  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => {
  Date.now = realNow;
  console.error('ERROR', e);
  process.exit(1);
});
