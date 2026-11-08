// End-to-end checks for the activation / reset / OTP workflow.
//
// Requires the dev server running with AUTH_TEST_MODE=1 (see .dev.vars), which
// parks outbound mail in the D1 cache and exposes /api/auth/dev/last-mail so
// these tests can follow the links a real user would click.
//
//   npx wrangler pages dev public --port 8788
//   node test-auth-v2.mjs

const BASE = process.env.BASE || 'http://127.0.0.1:8788';

let pass = 0;
let fail = 0;
const failures = [];

function check(label, ok, detail = '') {
  if (ok) {
    pass++;
    console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`);
  } else {
    fail++;
    failures.push(label + (detail ? `  ·  ${detail}` : ''));
    console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`);
  }
}

function makeClient() {
  let cookie = '';
  const call = async function (path, opts = {}) {
    const res = await fetch(BASE + path, {
      ...opts,
      redirect: opts.redirect || 'manual',
      headers: { ...(opts.headers || {}), ...(cookie ? { cookie } : {}) },
    });
    const set = res.headers.getSetCookie?.() || [];
    if (set.length) {
      const next = set.map((c) => c.split(';')[0]).filter((c) => !c.endsWith('='));
      cookie = next.length ? next.join('; ') : '';
    }
    return res;
  };
  call.getCookie = () => cookie;
  return call;
}

const jsonPost = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const tag = Date.now().toString(36).slice(-6) + Math.random().toString(36).slice(2, 5);

async function lastMail(email) {
  const res = await fetch(`${BASE}/api/auth/dev/last-mail?email=${encodeURIComponent(email)}`);
  if (!res.ok) return null;
  return res.json();
}

const extractToken = (text, kind) => {
  const re = kind === 'reset'
    ? /\/reset\?token=([A-Za-z0-9_-]+)/
    : /\/api\/auth\/activate\?token=([A-Za-z0-9_-]+)/;
  const m = re.exec(text || '');
  return m ? m[1] : '';
};

async function register(call, username, email, password = 'longenough123') {
  const res = await call('/api/auth/register', jsonPost({ username, email, password }));
  const data = await res.json().catch(() => ({}));
  return { res, data };
}

const run = async () => {
  console.log('\n[1] email provider policy');
  {
    const c = makeClient();
    let r = await register(c, `u1_${tag}`, `u1_${tag}@yahoo.com`);
    check('yahoo.com rejected', r.res.status === 400, r.data.error || '');

    r = await register(c, `u2_${tag}`, `u2_${tag}@mailinator.com`);
    check('disposable domain rejected', r.res.status === 400, r.data.error || '');

    r = await register(c, `u3_${tag}`, 'not-an-email');
    check('malformed address rejected', r.res.status === 400, r.data.error || '');

    const cfg = await fetch(`${BASE}/api/auth/config`).then((x) => x.json());
    check('config lists providers', Array.isArray(cfg.providers) && cfg.providers.length === 4, JSON.stringify(cfg.providers));
  }

  console.log('\n[2] registration is pending, not signed in');
  const gmail = `esm.${tag}@gmail.com`;
  const userA = `ada_${tag}`;
  const a = makeClient();

  let r = await register(a, userA, gmail);
  check('register returns pending', r.data.pending === true, JSON.stringify(r.data).slice(0, 120));
  check('register sets no session cookie', !/esm_sid=[^;]+/.test(a.getCookie() || ''), a.getCookie() || '(none)');
  check('register returns no user object', !r.data.user);

  let me = await a('/api/auth/me');
  check('pending account has no session', me.status === 401);

  r = await a('/api/auth/login', jsonPost({ username: userA, password: 'longenough123' }));
  let loginData = await r.json().catch(() => ({}));
  check('pending account cannot sign in', r.status === 403, loginData.error || '');
  check('login names the pending state', loginData.code === 'pending');

  console.log('\n[3] activation link');
  const mail = await lastMail(gmail);
  check('activation email delivered', Boolean(mail), mail?.subject || 'no mail');
  check('email names the product', /Esmeringhoy/i.test(mail?.subject || ''), mail?.subject || '');

  const actToken = extractToken(mail?.text, 'activation');
  check('activation token present in mail', actToken.length > 20);

  let act = await a(`/api/auth/activate?token=${actToken}`);
  check('activation redirects', act.status === 302, String(act.status));
  check('activation lands on login?activated=1', /\/login\?activated=1/.test(act.headers.get('location') || ''), act.headers.get('location') || '');

  act = await a(`/api/auth/activate?token=${actToken}`);
  check('activation token is single-use', /activation=used/.test(act.headers.get('location') || ''), act.headers.get('location') || '');

  act = await a('/api/auth/activate?token=not-a-real-token');
  check('bogus activation token rejected', /activation=invalid/.test(act.headers.get('location') || ''), act.headers.get('location') || '');

  r = await a('/api/auth/login', jsonPost({ username: userA, password: 'longenough123' }));
  loginData = await r.json().catch(() => ({}));
  check('activated account can sign in', r.status === 200, loginData.error || '');
  check('sign in returns a session cookie', /esm_sid=[^;]+/.test(a.getCookie() || ''));

  console.log('\n[4] Gmail dot-variants are one account');
  {
    const dotted = `esm.${tag.split('').join('.')}@gmail.com`;
    const b = makeClient();
    const dup = await register(b, `dup_${tag}`, dotted);
    check('dot-variant rejected as duplicate', dup.res.status === 409, dup.data.error || '');
    check('duplicate error is explicit', dup.data.code === 'duplicate', JSON.stringify(dup.data).slice(0, 80));
  }

  console.log('\n[5] password reset');
  const c = makeClient();
  let f = await c('/api/auth/forgot', jsonPost({ email: gmail }));
  let fData = await f.json().catch(() => ({}));
  check('forgot answers 200', f.status === 200);
  check('forgot does not confirm existence', /If that address has an account/.test(fData.message || ''), fData.message || '');

  const unknown = await c('/api/auth/forgot', jsonPost({ email: `nobody.${tag}@gmail.com` }));
  const unknownData = await unknown.json().catch(() => ({}));
  check('unknown address gets the same answer', unknown.status === 200 && unknownData.message === fData.message);

  const resetMail = await lastMail(gmail);
  const resetTok = extractToken(resetMail?.text, 'reset');
  check('reset token present in mail', resetTok.length > 20, resetMail?.subject || '');
  check('reset mail is not a login code', !/login code/i.test(resetMail?.subject || ''), resetMail?.subject || '');

  let chk = await fetch(`${BASE}/api/auth/reset/check?token=${resetTok}`).then((x) => x.json());
  check('reset token validates before use', chk.valid === true, JSON.stringify(chk));

  let rs = await c('/api/auth/reset', jsonPost({ token: resetTok, password: 'brandnewpass1', confirm: 'brandnewpass1' }));
  let rsData = await rs.json().catch(() => ({}));
  check('reset accepted', rs.status === 200, rsData.error || '');

  rs = await c('/api/auth/reset', jsonPost({ token: resetTok, password: 'anotherpass1', confirm: 'anotherpass1' }));
  check('reset token is single-use', rs.status === 400, (await rs.json().catch(() => ({}))).error || '');

  chk = await fetch(`${BASE}/api/auth/reset/check?token=${resetTok}`).then((x) => x.json());
  check('used token reports used', chk.valid === false && chk.reason === 'used', JSON.stringify(chk));

  let old = await a('/api/auth/login', jsonPost({ username: userA, password: 'longenough123' }));
  check('old password no longer works', old.status === 401);

  let fresh = await c('/api/auth/login', jsonPost({ username: userA, password: 'brandnewpass1' }));
  check('new password works', fresh.status === 200);

  console.log('\n[6] reset revokes existing sessions');
  {
    const s = makeClient();
    const l = await s('/api/auth/login', jsonPost({ username: userA, password: 'brandnewpass1' }));
    check('session established', l.status === 200);
    check('session works', (await s('/api/auth/me')).status === 200);

    const f2 = await s('/api/auth/forgot', jsonPost({ email: gmail }));
    check('second reset requested', f2.status === 200);
    const mail2 = await lastMail(gmail);
    const tok2 = extractToken(mail2?.text, 'reset');
    const r2 = await s('/api/auth/reset', jsonPost({ token: tok2, password: 'thirdpassword1', confirm: 'thirdpassword1' }));
    check('second reset accepted', r2.status === 200);
    check('previous session revoked', (await s('/api/auth/me')).status === 401);
  }

  console.log('\n[7] OTP sign-in');
  {
    const o = makeClient();
    let st = await o('/api/auth/email/start', jsonPost({ email: gmail }));
    let stData = await st.json().catch(() => ({}));
    check('otp start accepted', st.status === 200, stData.error || '');

    const otpMail = await lastMail(gmail);
    const codeMatch = /\b(\d{6})\b/.exec(otpMail?.text || '');
    const code = codeMatch ? codeMatch[1] : '';
    check('otp code delivered', code.length === 6, otpMail?.subject || '');

    // The copy-code button has to carry the address too, otherwise the client
    // lands on /login?code=… with no idea which mailbox it belongs to and
    // posts an empty email.
    check(
      'copy-code link carries the address',
      /login\?code=\d{6}&(amp;)?email=/.test(otpMail?.html || ''),
      (otpMail?.html || '').match(/login\?code=[^"]{0,80}/)?.[0] || 'no link',
    );

    let bad = await o('/api/auth/email/verify', jsonPost({ email: gmail, code: '000000' }));
    check('wrong otp rejected', bad.status === 401);

    let good = await o('/api/auth/email/verify', jsonPost({ email: gmail, code }));
    let goodData = await good.json().catch(() => ({}));
    check('correct otp signs in', good.status === 200, goodData.error || '');
    check('otp sign-in returns a session', /esm_sid=[^;]+/.test(o.getCookie() || ''));

    let reuse = await o('/api/auth/email/verify', jsonPost({ email: gmail, code }));
    check('otp is single-use', reuse.status === 401);
  }

  console.log('\n[8] OTP cannot create accounts, but does invite');
  {
    const ghost = `ghost.${tag}@gmail.com`;
    const n = makeClient();
    const st = await n('/api/auth/email/start', jsonPost({ email: ghost }));
    const stData = await st.json().catch(() => ({}));
    check('unknown address gets a generic answer', st.status === 200 && stData.ok === true, JSON.stringify(stData));

    const invite = await lastMail(ghost);
    check('unknown address is emailed an invite', /finish setting up/i.test(invite?.subject || ''), invite?.subject || 'no mail');
    check('invite links to register with the address', /\/register\?email=/.test(invite?.text || ''));

    const v = await n('/api/auth/email/verify', jsonPost({ email: ghost, code: '123456' }));
    check('unknown address cannot verify a code', v.status === 401);
  }

  console.log('\n[9] existing accounts still work');
  {
    const legacy = makeClient();
    const res = await legacy('/api/auth/login', jsonPost({ username: userA, password: 'thirdpassword1' }));
    check('account created before activation still signs in', res.status === 200);
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  if (fail) {
    console.log('\nFailures:');
    for (const f of failures) console.log('  - ' + f);
  }
  process.exit(fail ? 1 : 0);
};

run().catch((e) => {
  console.error('\ntest run crashed:', e);
  process.exit(1);
});
