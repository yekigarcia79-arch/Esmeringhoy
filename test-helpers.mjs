// Shared plumbing for the suites that need a signed-in user.
//
// Registration now produces a pending account, so a test that wants a session
// has to do what a person does: register, open the emailed link, sign in. The
// link is read from /api/auth/dev/last-mail, which only exists when the dev
// server runs with AUTH_TEST_MODE=1 (see .dev.vars).

const BASE = process.env.BASE || 'http://127.0.0.1:8788';

export const rand = () => Math.random().toString(36).slice(2, 7);

export async function lastMail(email) {
  const res = await fetch(`${BASE}/api/auth/dev/last-mail?email=${encodeURIComponent(email)}`);
  if (!res.ok) return null;
  return res.json().catch(() => null);
}

export function extractToken(text, kind = 'activation') {
  const re = kind === 'reset'
    ? /\/reset\?token=([A-Za-z0-9_-]+)/
    : /\/api\/auth\/activate\?token=([A-Za-z0-9_-]+)/;
  const m = re.exec(text || '');
  return m ? m[1] : '';
}

export const testEmail = (username) =>
  `esm.${String(username).replace(/[^a-z0-9]/gi, '').toLowerCase() || 'user'}.${rand()}@gmail.com`;

// `call(path, bodyObject)` must return a Response.
// Returns { res, data } from the *login* when activation succeeded, so callers
// that previously used the register response keep working unchanged.
export async function registerActivated(call, username, password, extra = {}) {
  const email = extra.email || testEmail(username);
  const payload = { username, password, email, ...extra };
  delete payload.email_override;

  const regRes = await call('/api/auth/register', payload);
  const regData = await regRes.json().catch(() => ({}));

  // Validation failures, duplicate usernames, invite refusals — hand the
  // original response back untouched so the caller can assert on it.
  if (!regRes.ok) return { res: regRes, data: regData, email, activated: false };

  const mail = await lastMail(email);
  const token = extractToken(mail?.text, 'activation');
  if (!token) return { res: regRes, data: regData, email, activated: false, error: 'no activation mail' };

  await fetch(`${BASE}/api/auth/activate?token=${token}`, { redirect: 'manual' });

  const loginRes = await call('/api/auth/login', {
    username,
    password,
    ...(extra.token === true ? { token: true } : {}),
  });
  const loginData = await loginRes.json().catch(() => ({}));

  return { res: loginRes, data: loginData, email, activated: true, regRes, regData };
}
