import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:8788';
const PROJ = path.resolve('.');
const EMAIL = `otp-${Date.now().toString(36)}@gmail.com`;
const CODE = '123456';

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
};

const post = async (p, body) => {
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(`${BASE}${p}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json().catch(() => ({})), cookie: (res.headers.getSetCookie?.() || [])[0] || '' };
    } catch (e) {
      if (attempt >= 3) throw e;
      await new Promise((r) => setTimeout(r, 500));
    }
  }
};

function plant(email, code) {
  const h = crypto.createHash('sha256').update(`${email}:${code}`).digest('hex');
  const exp = Math.floor(Date.now() / 1000) + 600;
  const value = JSON.stringify({ h, a: 0, ip: '127.0.0.1' });
  const file = path.join(os.tmpdir(), `esmeringhoy-otp-${Date.now()}.sql`);
  fs.writeFileSync(file, `INSERT OR REPLACE INTO cache (key, value, expires_at) VALUES ('otp:${email}', '${value}', ${exp});\n`);
  try {
    execSync(`npx wrangler@4 d1 execute esmeringhoy --local --file="${file}"`, {
      cwd: PROJ,
      stdio: 'ignore',
      env: { ...process.env, WRANGLER_SEND_METRICS: 'false' },
    });
  } finally {
    fs.unlinkSync(file);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
}

const run = async () => {
  // OTP is a way into an existing account, not a way to make one. Create and
  // activate the account up front, exactly as a person would.
  console.log('\n[0] create and activate the account');
  const username = `otp_${Date.now().toString(36).slice(-6)}`;
  const regRes = await fetch(`${BASE}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, email: EMAIL, password: 'test password 123' }),
  });
  const reg = await regRes.json().catch(() => ({}));
  check('registered as pending', regRes.status === 200 && reg.pending === true, reg.error || '');

  const mail = await fetch(`${BASE}/api/auth/dev/last-mail?email=${encodeURIComponent(EMAIL)}`).then((r) => (r.ok ? r.json() : null));
  const token = /\/api\/auth\/activate\?token=([A-Za-z0-9_-]+)/.exec(mail?.text || '')?.[1] || '';
  await fetch(`${BASE}/api/auth/activate?token=${token}`, { redirect: 'manual' });
  check('account activated', token.length > 20);

  console.log('\n[1] input validation');
  let r = await post('/api/auth/email/start', { email: 'not-an-email' });
  check('malformed address rejected', r.status === 400, r.json.error);
  r = await post('/api/auth/email/start', { email: '' });
  check('empty address rejected', r.status === 400);

  console.log('\n[2] wrong code');
  plant(EMAIL, CODE);
  r = await post('/api/auth/email/verify', { email: EMAIL, code: '000000' });
  check('rejected', r.status === 401, r.json.error);

  console.log('\n[3] correct code signs in');
  plant(EMAIL, CODE);
  r = await post('/api/auth/email/verify', { email: EMAIL, code: CODE });
  check('accepted', r.status === 200);
  check('OTP does not create an account', r.json.created === false);
  check('signs in as the registered account', r.json.user?.username === username, r.json.user?.username);
  const firstId = r.json.user?.id;

  const st = await (await fetch(`${BASE}/api/state`, { headers: { cookie: r.cookie.split(';')[0] } })).json();
  check('session works', typeof st.view === 'string', `view=${st.view}`);

  console.log('\n[4] a second code logs in, it does not duplicate');
  plant(EMAIL, CODE);
  r = await post('/api/auth/email/verify', { email: EMAIL, code: CODE });
  check('accepted', r.status === 200);
  check('no new account', r.json.created === false);
  check('same user id', r.json.user?.id === firstId, `${r.json.user?.id} vs ${firstId}`);

  console.log('\n[5] single use');
  r = await post('/api/auth/email/verify', { email: EMAIL, code: CODE });
  check('replay rejected', r.status === 401, r.json.error);

  console.log('\n[6] expired code');
  plant(EMAIL, CODE);
  execSync(
    `npx wrangler@4 d1 execute esmeringhoy --local --command "UPDATE cache SET expires_at = 1 WHERE key = 'otp:${EMAIL}'"`,
    { cwd: PROJ, stdio: 'ignore', env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
  );
  r = await post('/api/auth/email/verify', { email: EMAIL, code: CODE });
  check('rejected', r.status === 401, r.json.error);

  console.log('\n[7] attempts are capped');
  plant(EMAIL, CODE);
  for (let i = 0; i < 5; i++) await post('/api/auth/email/verify', { email: EMAIL, code: '000001' });
  r = await post('/api/auth/email/verify', { email: EMAIL, code: CODE });
  check('correct code refused after 5 wrong', r.status === 401, r.json.error);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
};

run().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
