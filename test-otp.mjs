// Email-code tests.
//
// The code is emailed, so a test cannot read it. Instead this plants a known
// code directly into the local D1, which is the same thing the server would
// have stored. Needs `wrangler pages dev` running locally.
//
//   node test-otp.mjs

import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.BASE || 'http://127.0.0.1:8788';
const PROJ = path.resolve('.');
const EMAIL = `otp-${Date.now().toString(36)}@example.com`;
const CODE = '123456';

let pass = 0;
let fail = 0;
const check = (label, ok, detail = '') => {
  if (ok) { pass++; console.log(`  PASS  ${label}${detail ? '  ·  ' + detail : ''}`); }
  else { fail++; console.log(`  FAIL  ${label}${detail ? '  ·  ' + detail : ''}`); }
};

const post = async (p, body) => {
  // Planting a code shells out to `wrangler d1 execute`, which briefly locks the
  // local database; a request landing in that window fails to connect. Retry
  // rather than report a product failure that is really test setup.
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
  // Outside the project: a cancelled run would otherwise leave a stray .sql in
  // the repo root, which happened once.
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
  // Let the write settle before the next request hits the same database.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
}

const run = async () => {
  console.log('\n[1] input validation');
  let r = await post('/api/auth/email/start', { email: 'not-an-email' });
  check('malformed address rejected', r.status === 400, r.json.error);
  r = await post('/api/auth/email/start', { email: '' });
  check('empty address rejected', r.status === 400);

  console.log('\n[2] wrong code');
  plant(EMAIL, CODE);
  r = await post('/api/auth/email/verify', { email: EMAIL, code: '000000' });
  check('rejected', r.status === 401, r.json.error);

  console.log('\n[3] correct code creates the account');
  plant(EMAIL, CODE);
  r = await post('/api/auth/email/verify', { email: EMAIL, code: CODE });
  check('accepted', r.status === 200);
  check('account created', r.json.created === true);
  check('username derived from the address', /^otp-/.test(r.json.user?.username || ''), r.json.user?.username);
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
