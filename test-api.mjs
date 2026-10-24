// Developer API: keys, bearer auth, /api/v1, CORS, signed stream URLs.
//
//   node test-api.mjs
//
// Runs against the dev server like the other suites. Does not need a browser:
// the portal is static, and every behaviour it depends on is exercised here.

const BASE = process.env.BASE || 'http://127.0.0.1:8788';

async function post(path, body, opts = {}) {
  return fetch(BASE + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(opts.headers || {}) },
    body: JSON.stringify(body),
  });
}

let pass = 0;
let fail = 0;
function check(label, ok, detail = '') {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
}

const run = async () => {
  console.log('\n[1] login token (the portal path)');
  const username = `dev_${Date.now().toString(36).slice(-6)}`;
  let r = await post('/api/auth/register', { username, password: 'test password 123', token: true });
  check('register with token:true', r.status === 200, username);
  const reg = await r.json();
  check('token returned in body', typeof reg.token === 'string' && reg.token.length > 20);

  const auth = { authorization: `Bearer ${reg.token}` };
  r = await fetch(`${BASE}/api/auth/me`, { headers: auth });
  const me = await r.json();
  check('bearer session works on /auth/me', r.status === 200 && me.user?.username === username, me.user?.username);

  // Without token:true the secret must not appear in the body.
  r = await post('/api/auth/login', { username, password: 'test password 123' });
  const plain = await r.json();
  check('plain login leaks no token', plain.token === undefined);

  console.log('\n[2] key management');
  r = await post('/api/keys', { name: 'test key' });
  check('create key without auth -> 401', r.status === 401);

  r = await post('/api/keys', { name: 'test key' }, { headers: auth });
  const created = await r.json();
  check('key created', r.status === 201 && !!created.key?.token, created.key?.prefix);
  check('key has the esm_ shape', /^esm_[A-Za-z0-9_-]{40,}$/.test(created.key?.token || ''));
  const KEY = created.key.token;

  r = await fetch(`${BASE}/api/keys`, { headers: auth });
  const list = await r.json();
  check('list shows the key', list.keys?.length === 1);
  check('list shows prefix, never the key', list.keys?.[0]?.prefix === created.key.prefix && !JSON.stringify(list).includes(KEY));

  console.log('\n[3] /api/v1 with a key');
  r = await fetch(`${BASE}/api/v1/search?q=daft+punk`);
  check('no key -> 401', r.status === 401);

  r = await fetch(`${BASE}/api/v1/search?q=daft+punk`, { headers: { authorization: `Bearer ${KEY}` } });
  const found = await r.json();
  check('search with key', r.status === 200 && found.tracks?.length > 0, `${found.tracks?.length} tracks`);
  const track = found.tracks[0];

  r = await fetch(`${BASE}/api/v1/search?q=x`, { headers: { authorization: 'Bearer esm_bogusbogusbogus' } });
  check('unknown key -> 401', r.status === 401);

  r = await post('/api/v1/play', { track }, { headers: { authorization: `Bearer ${KEY}` } });
  const played = await r.json();
  check('play with key', r.status === 200 && played.state?.current?.videoId === track.videoId, played.state?.current?.title);

  r = await fetch(`${BASE}/api/v1/state`, { headers: { authorization: `Bearer ${KEY}` } });
  const st = await r.json();
  check('state with key', r.status === 200 && st.state?.hasCurrent === true);

  console.log('\n[4] signed stream URLs');
  r = await post(`/api/v1/stream-url/${track.videoId}`, {}, { headers: { authorization: `Bearer ${KEY}` } });
  const su = await r.json();
  check('signed url issued', r.status === 200 && /\/api\/v1\/stream\/.+st=/.test(su.url || ''), `ttl ${su.expiresInSeconds}s`);

  r = await fetch(BASE + su.url, { headers: { range: 'bytes=0-65535' } });
  const buf = Buffer.from(await r.arrayBuffer());
  check('signed stream: 206 partial', r.status === 206, `status ${r.status}`);
  check('signed stream: audio mime', /audio\//.test(r.headers.get('content-type') || ''));
  check('signed stream: CORS header', r.headers.get('access-control-allow-origin') === '*');

  // A signed token for one video must not open another.
  r = await post(`/api/v1/stream-url/${track.videoId}`, {}, { headers: { authorization: `Bearer ${KEY}` } });
  const su2 = (await r.json()).url;
  const otherId = found.tracks[1]?.videoId || 'dQw4w9WgXcQ';
  const stolen = su2.replace(`/stream/${track.videoId}`, `/stream/${otherId}`);
  r = await fetch(BASE + stolen);
  check('signed token is bound to its video', r.status === 401, `status ${r.status}`);

  r = await fetch(`${BASE}/api/v1/stream/${track.videoId}`);
  check('stream without st and without key -> 401', r.status === 401);

  console.log('\n[5] CORS + origin rules');
  r = await fetch(`${BASE}/api/v1/search?q=test`, {
    headers: { authorization: `Bearer ${KEY}`, origin: 'https://evil.example' },
  });
  check('cross-origin WITH bearer is allowed', r.status === 200 && r.headers.get('access-control-allow-origin') === '*');

  r = await post('/api/cmd', { cmd: 'togglePlay' }, { headers: { origin: 'https://evil.example' } });
  check('cross-origin POST without bearer still refused', r.status === 403, `status ${r.status}`);

  r = await post('/api/auth/login', { username, password: 'test password 123', token: true }, { headers: { origin: 'https://portal.example' } });
  check('cross-origin login (portal) allowed', r.status === 200 && r.headers.get('access-control-allow-origin') === '*');

  // Failures have to be readable too. The portal shows the reply, so a missing
  // header here reaches the user as "Cannot reach the API" — indistinguishable
  // from a dead server, and it hid a wrong password, a rate limit and a broken
  // mail provider behind one misleading message.
  r = await post('/api/auth/login', { username, password: 'wrong password' }, { headers: { origin: 'https://portal.example' } });
  check('login failure carries CORS', r.status === 401 && r.headers.get('access-control-allow-origin') === '*', `status ${r.status}`);

  r = await post('/api/auth/email/start', { email: 'not-an-address' }, { headers: { origin: 'https://portal.example' } });
  check('code-send failure carries CORS', r.status === 400 && r.headers.get('access-control-allow-origin') === '*', `status ${r.status}`);

  r = await post('/api/auth/email/verify', { email: 'nobody@example.com', code: '000000' }, { headers: { origin: 'https://portal.example' } });
  check('code-verify failure carries CORS', r.status === 401 && r.headers.get('access-control-allow-origin') === '*', `status ${r.status}`);

  r = await post('/api/auth/register', { username: 'x', password: 'longenough' }, { headers: { origin: 'https://portal.example' } });
  check('register failure carries CORS', r.status === 400 && r.headers.get('access-control-allow-origin') === '*', `status ${r.status}`);

  r = await fetch(`${BASE}/api/gate`, { headers: { origin: 'https://portal.example' } });
  check('/api/gate carries CORS', r.status === 200 && r.headers.get('access-control-allow-origin') === '*', `status ${r.status}`);

  r = await fetch(`${BASE}/api/v1/search?q=x`, { method: 'OPTIONS' });
  check('OPTIONS preflight answered', r.status === 204 && /authorization/.test(r.headers.get('access-control-allow-headers') || ''));

  console.log('\n[6] keys work on the full command surface');
  r = await post('/api/cmd', { cmd: 'queueAppend', track }, { headers: { authorization: `Bearer ${KEY}` } });
  const q = await r.json();
  check('key drives /api/cmd', r.status === 200 && q.queueCount >= 1);

  console.log('\n[7] revocation');
  r = await fetch(`${BASE}/api/keys/${created.key.id}`, { method: 'DELETE', headers: auth });
  check('revoke with session', r.status === 200);
  r = await fetch(`${BASE}/api/v1/state`, { headers: { authorization: `Bearer ${KEY}` } });
  check('revoked key -> 401', r.status === 401);

  console.log('\n[8] per-key rate limit (this takes a few seconds)');
  r = await post('/api/keys', { name: 'rl key' }, { headers: auth });
  const rl = await r.json();
  const RL_KEY = rl.key.token;
  let last = 0;
  for (let i = 0; i < 62; i++) {
    last = (await fetch(`${BASE}/api/v1/state`, { headers: { authorization: `Bearer ${RL_KEY}` } })).status;
    if (last === 429) break;
  }
  check('burst hits the limiter', last === 429, last === 429 ? 'rate-limited' : 'never limited');
  await fetch(`${BASE}/api/keys/${rl.key.id}`, { method: 'DELETE', headers: auth }).catch(() => {});

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => {
  console.error('ERROR', e);
  process.exit(1);
});
