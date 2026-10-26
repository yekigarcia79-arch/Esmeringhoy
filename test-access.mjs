// Who may stream, and who may register. Run against a live server:
//
//   node test-access.mjs
//
// Optional, to test a locked-down deployment instead of the default:
//
//   EXPECT_REGISTRATION=closed node test-access.mjs
//   EXPECT_REGISTRATION=invite INVITE_CODE=… node test-access.mjs
//
// Each run uses a throwaway username, so it is safe to repeat.

const BASE = process.env.BASE || 'http://127.0.0.1:8788';
const EXPECT = process.env.EXPECT_REGISTRATION || 'open';
const INVITE = process.env.INVITE_CODE || '';

// A known-good YouTube id. The point is that it is NOT this account's track.
const STRANGER_ID = 'dQw4w9WgXcQ';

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

const range = { headers: { range: 'bytes=0-4095' } };

const run = async () => {
  console.log('\n[1] anonymous streaming is closed');
  const anon = makeClient();
  const anonRes = await anon(`/api/stream/${STRANGER_ID}`, range);
  check('no session -> 401', anonRes.status === 401, `status ${anonRes.status}`);

  console.log(`\n[2] registration (server expects "${EXPECT}")`);
  const me = makeClient();
  const user = `acc_${Date.now().toString(36).slice(-6)}`;
  const body = { username: user, password: 'test password 123' };

  let res = await me('/api/auth/register', jsonPost(
    EXPECT === 'invite' && INVITE ? { ...body, invite: INVITE } : body,
  ));
  const reg = await res.json().catch(() => ({}));

  if (EXPECT === 'open') {
    check('register is open by default', res.status === 200, reg.error || user);
  } else if (EXPECT === 'invite') {
    check('register without an invite is refused', res.status === 403, reg.error || `status ${res.status}`);
    if (INVITE) {
      const ok = makeClient();
      const r2 = await ok('/api/auth/register', jsonPost({
        username: `${user}b`, password: 'test password 123', invite: INVITE,
      }));
      check('register with the right invite succeeds', r2.status === 200, `status ${r2.status}`);
    } else {
      console.log('  SKIP  no INVITE_CODE given — cannot test the success path');
    }
  } else {
    check('register is closed', res.status === 403, reg.error || `status ${res.status}`);
  }

  if (res.status !== 200) {
    console.log('\n  (no session to test streaming with — stopping here)\n');
    console.log(`${pass} passed, ${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  }

  console.log('\n[3] an empty player grants nothing');
  res = await me(`/api/stream/${STRANGER_ID}`, range);
  check('streaming a stranger id -> 403', res.status === 403, `status ${res.status}`);
  const denial = await res.json().catch(() => ({}));
  check('the refusal says why', /not in this account/i.test(denial.error || ''), denial.error || '');

  console.log('\n[4] searching does not grant streaming rights');
  res = await me('/api/cmd', jsonPost({ cmd: 'search', q: 'daft punk' }));
  const searched = await res.json().catch(() => ({}));
  const tracks = searched.results || [];
  check('search returned tracks', tracks.length > 0, `${tracks.length} results`);

  if (!tracks.length) {
    console.log('\n  (search returned nothing — skipping the playback assertions)\n');
    console.log(`${pass} passed, ${fail} failed\n`);
    process.exit(fail ? 1 : 0);
  }

  const [first, second] = tracks;
  res = await me(`/api/stream/${first.videoId}`, range);
  check('a search result is not yet streamable -> 403', res.status === 403, `status ${res.status}`);

  console.log('\n[5] playing grants exactly that track');
  res = await me('/api/cmd', jsonPost({ cmd: 'play', track: first }));
  const played = await res.json().catch(() => ({}));
  check('play set the current track', played.current?.videoId === first.videoId);

  res = await me(`/api/stream/${first.videoId}`, range);
  check('the current track streams', res.status !== 401 && res.status !== 403,
    `status ${res.status}`);
  // 206 is the real answer; 502 means the upstream relay failed, which is a
  // YouTube problem rather than an access one, so it is reported but not fatal.
  if (res.status === 502) console.log('  note  upstream relay failed — access was allowed');

  if (second) {
    res = await me(`/api/stream/${second.videoId}`, range);
    check('a different result is still refused -> 403', res.status === 403, `status ${res.status}`);
  }

  console.log('\n[6] the queue is streamable, because prefetch needs it');
  if (second) {
    res = await me('/api/cmd', jsonPost({ cmd: 'queueAppend', track: second }));
    check('queued', res.status === 200);

    res = await me(`/api/stream/${second.videoId}`, range);
    check('a queued track streams', res.status !== 401 && res.status !== 403, `status ${res.status}`);
  }

  console.log('\n[7] the id has to belong to THIS account');
  const other = makeClient();
  const otherName = `oth_${Date.now().toString(36).slice(-6)}`;
  const otherReg = await other('/api/auth/register', jsonPost(
    EXPECT === 'invite' && INVITE
      ? { username: otherName, password: 'test password 123', invite: INVITE }
      : { username: otherName, password: 'test password 123' },
  ));

  if (otherReg.status === 200) {
    res = await other(`/api/stream/${first.videoId}`, range);
    check("another account cannot stream the first one's track", res.status === 403, `status ${res.status}`);
  } else {
    console.log('  SKIP  registration is restricted — cannot create the second account');
  }

  console.log('\n[8] a session token cannot drive the player');
  const tokClient = makeClient();
  const tokUser = `tok_${Date.now().toString(36).slice(-6)}`;
  const tokRes = await tokClient('/api/auth/register', jsonPost(
    EXPECT === 'invite' && INVITE
      ? { username: tokUser, password: 'test password 123', token: true, invite: INVITE }
      : { username: tokUser, password: 'test password 123', token: true },
  ));
  const tokBody = await tokRes.json().catch(() => ({}));

  if (tokBody.token) {
    const bearer = { authorization: `Bearer ${tokBody.token}` };

    res = await fetch(`${BASE}/api/cmd`, {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: JSON.stringify({ cmd: 'togglePlay' }),
    });
    check('session token on /api/cmd -> 401', res.status === 401, `status ${res.status}`);

    res = await fetch(`${BASE}/api/stream/${STRANGER_ID}`, { headers: bearer });
    check('session token on /api/stream -> 401', res.status === 401, `status ${res.status}`);

    res = await fetch(`${BASE}/api/keys`, { headers: bearer });
    check('it still manages keys, which is what it is for', res.status === 200, `status ${res.status}`);
  } else {
    console.log('  SKIP  no token issued — registration is restricted');
  }

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => {
  console.error('ERROR', e);
  process.exit(1);
});
