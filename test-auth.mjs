import { registerActivated } from './test-helpers.mjs';

const BASE = process.env.BASE || 'http://127.0.0.1:8788';

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

function makeClient() {
  let cookie = '';
  return async function call(path, opts = {}) {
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
  };
}

const jsonPost = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const tag = Date.now().toString(36).slice(-6);

// Registration now ends in a pending account. For tests that just need a
// working session, this registers, opens the emailed activation link, then
// signs in — returning the login response so the assertions below read the
// same fields they always did.
async function register(call, username, password, extra = {}) {
  return registerActivated((p, body) => call(p, jsonPost(body)), username, password, extra);
}

const run = async () => {
  console.log('\n[1] anonymous access is closed');
  const anon = makeClient();
  check('GET /api/state is 401', (await anon('/api/state')).status === 401);
  check('POST /api/cmd is 401', (await anon('/api/cmd', jsonPost({ cmd: 'togglePlay' }))).status === 401);
  check('GET /api/playlist/x is 401', (await anon('/api/playlist/x')).status === 401);
  check('GET /api/stream/x is 401', (await anon('/api/stream/dQw4w9WgXcQ')).status === 401);
  check('GET /api/auth/me is 401', (await anon('/api/auth/me')).status === 401);
  check('static index is public', (await anon('/')).status === 200);

  console.log('\n[2] registration rules');
  const a = makeClient();
  const userA = `ada_${tag}`;

  let r = await register(a, 'ab', 'longenough');
  check('short username rejected', r.res.status === 400, r.data.error);

  r = await register(a, 'bad name!', 'longenough');
  check('invalid characters rejected', r.res.status === 400);

  r = await register(a, `pw_${tag}`, 'short');
  check('short password rejected', r.res.status === 400, r.data.error);

  r = await register(a, userA, 'correct horse battery');
  check('account created and activated', r.res.status === 200 && r.data.user?.username === userA);
  check('session state returned after activation', !!r.data.state && r.data.state.artistGate === true);

  const dup = makeClient();
  r = await register(dup, userA.toUpperCase(), 'another password');
  check('username is case-insensitively unique', r.res.status === 409, r.data.error);

  console.log('\n[3] session cookie');
  const me = await a('/api/auth/me');
  check('me returns the user', me.status === 200 && (await me.json()).user.username === userA);
  const stateA = await a('/api/state');
  check('state readable while signed in', stateA.status === 200);

  console.log('\n[4] login');
  const b = makeClient();
  let res = await b('/api/auth/login', jsonPost({ username: userA, password: 'wrong password' }));
  check('wrong password is 401', res.status === 401);
  const wrongMsg = (await res.json()).error;

  res = await b('/api/auth/login', jsonPost({ username: `ghost_${tag}`, password: 'wrong password' }));
  check('unknown user is also 401', res.status === 401);
  const ghostMsg = (await res.json()).error;
  check('both failures give the same message', wrongMsg === ghostMsg, `"${wrongMsg}"`);

  res = await b('/api/auth/login', jsonPost({ username: userA.toUpperCase(), password: 'correct horse battery' }));
  check('login accepts a different case', res.status === 200);

  console.log('\n[5] per-account isolation');
  res = await a('/api/cmd', jsonPost({ cmd: 'playlistCreate', name: 'Ada only' }));
  const aState = await res.json();
  const adaList = aState.playlists.find((p) => p.name === 'Ada only');
  check('user A created a playlist', !!adaList);

  const userB = `bob_${tag}`;
  const c = makeClient();
  await register(c, userB, 'another good password');
  const bState = await (await c('/api/state')).json();
  check('user B starts with no playlists', bState.playlists.length === 0, `${bState.playlists.length}`);
  check('user B has their own empty queue', bState.queueCount === 0);

  const steal = await c(`/api/playlist/${adaList.id}`);
  check("user B cannot read user A's playlist", steal.status === 404);

  const aState2 = await (await a('/api/state')).json();
  check('user A still has their playlist', aState2.playlists.some((p) => p.id === adaList.id));

  await a('/api/cmd', jsonPost({ cmd: 'volume', pct: 23 }));
  const bVol = (await (await c('/api/state')).json()).volume;
  const aVol = (await (await a('/api/state')).json()).volume;
  check('volume is per account', aVol === 23 && bVol === 70, `A=${aVol} B=${bVol}`);

  console.log('\n[6] logout');
  res = await c('/api/auth/logout', jsonPost({}));
  check('logout returns ok', res.status === 200);
  check('session is dead afterwards', (await c('/api/state')).status === 401);

  const d = makeClient();
  await d('/api/auth/login', jsonPost({ username: userA, password: 'correct horse battery' }));
  await a('/api/auth/logout', jsonPost({}));
  check('logging out one session keeps the other', (await d('/api/state')).status === 200);

  console.log('\n[7] cross-origin guard');
  res = await d('/api/cmd', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://evil.example' },
    body: JSON.stringify({ cmd: 'togglePlay' }),
  });
  check('foreign Origin is refused', res.status === 403);

  console.log('\n[8] data survives a reload');
  const full = await (await d(`/api/playlist/${adaList.id}`)).json();
  check('playlist detail is intact', full.name === 'Ada only' && Array.isArray(full.tracks));

  console.log('\n[9] session token as first-party bearer (desktop)');
  // The desktop is a first-party client: it logs in with { token: true } and
  // uses the token in Authorization instead of cookies (no CORS/headers for
  // media, no cookie jar in a webview). It must pass the same routes the
  // cookie session passes.
  const e = makeClient();
  let bearerRes = await e('/api/auth/login', jsonPost({
    username: userA, password: 'correct horse battery', token: true,
  }));
  const bearerData = await bearerRes.json();
  check('login returns a token when asked', typeof bearerData.token === 'string' && bearerData.token.length > 20);
  const bearer = bearerData.token;
  const raw = async (path, opts = {}) =>
    fetch(BASE + path, { ...opts, headers: { ...(opts.headers || {}), authorization: `Bearer ${bearer}` } });

  check('GET /api/state with Bearer is 200', (await raw('/api/state')).status === 200);
  check('GET /api/auth/me with Bearer is 200', (await raw('/api/auth/me')).status === 200);
  const cmdRes = await raw('/api/cmd', jsonPost({ cmd: 'volume', pct: 42 }));
  check('POST /api/cmd with Bearer is 200', cmdRes.status === 200);
  check('volume persisted via Bearer', (await (await raw('/api/state')).json()).volume === 42);
  const badRes = await fetch(BASE + '/api/state', { headers: { authorization: 'Bearer nonsense-token' } });
  check('garbage Bearer is 401', badRes.status === 401);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => {
  console.error('ERROR', e);
  process.exit(1);
});
