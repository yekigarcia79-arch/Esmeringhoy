import { api, copy, esc, toast, wireApiBase } from './shared.js';

let API = wireApiBase((v) => { API = v; });

let TOKEN = sessionStorage.getItem('esmPortalToken') || '';
export const LAST_KEY_STORAGE = 'esmPortalLastKey';

const USERNAME_RE = /^[a-zA-Z0-9_.-]{3,24}$/;
const MIN_PASSWORD = 8;

let mode = 'login';
let codeSent = false;
let codeEmail = '';

let regMode = 'open';

// `/keys` is the signed-in page and `/login` is the form; `/` settles into one
// of them once the session is known, so the address bar always says which.
const here = () => location.pathname.replace(/\/+$/, '') || '/';

function toPath(p) {
  if (location.pathname === p) return;
  history.replaceState(null, '', p);
}

if (!TOKEN) toPath('/login');

(async () => {
  try {
    const r = await api(API, '/api/health');
    if (r.ok && r.data?.registration) {
      regMode = r.data.registration;
      renderAuthFields();
    }
  } catch {}
})();

function authErr(msg) {
  const el = document.getElementById('authErr');
  el.textContent = msg || '';
}

function renderAuthFields() {
  const isCode = mode === 'code';
  const isRegister = mode === 'register';
  const sent = isCode && codeSent;

  document.getElementById('fUser').hidden = isCode;
  document.getElementById('fPass').hidden = isCode;
  document.getElementById('fConfirm').hidden = !isRegister;
  document.getElementById('fInvite').hidden = !isRegister || regMode !== 'invite';
  document.getElementById('fEmail').hidden = !(isRegister || (isCode && !sent));
  document.getElementById('fCode').hidden = !sent;
  document.getElementById('hEmail').textContent = isRegister
    ? 'Optional — lets you sign in with a code instead of a password.'
    : 'The code goes to this address.';
  document.getElementById('authGoLabel').textContent = isCode ? (sent ? 'Sign in' : 'Email me a code')
    : (isRegister ? 'Create account' : 'Sign in');
  document.getElementById('auPass').setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
}

document.querySelectorAll('.tabs .tab').forEach((t) => {
  t.addEventListener('click', () => {
    mode = t.dataset.mode;
    codeSent = false;
    codeEmail = '';
    document.querySelectorAll('.tabs .tab').forEach((x) => {
      const on = x === t;
      x.classList.toggle('on', on);
      x.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    renderAuthFields();
    authErr('');
  });
});
renderAuthFields();

function signedIn(user, token) {
  TOKEN = token;
  sessionStorage.setItem('esmPortalToken', token);
  document.getElementById('authCard').hidden = true;
  document.getElementById('keysCard').hidden = false;
  document.getElementById('who').textContent = `@${user.username}`;
  toPath('/keys');
  loadKeys();
}

document.getElementById('signOut').addEventListener('click', async () => {
  try { await api(API, '/api/auth/logout', { method: 'POST', token: TOKEN }); } catch {}
  TOKEN = '';
  sessionStorage.removeItem('esmPortalToken');
  document.getElementById('keysCard').hidden = true;
  document.getElementById('authCard').hidden = false;
  document.getElementById('auPass').value = '';
  document.getElementById('auPass2').value = '';
  document.getElementById('keyList').innerHTML = '';
  toPath('/login');
});

document.getElementById('authForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const go = document.getElementById('authGo');
  const label = document.getElementById('authGoLabel');

  const busy = (b, text) => { go.disabled = b; label.textContent = text || label.textContent; };
  const finish = () => { go.disabled = false; renderAuthFields(); };

  if (mode === 'code' && !codeSent) {
    const email = document.getElementById('auEmail').value.trim();
    if (!email) return authErr('Enter your email address.');
    busy(true, 'Sending…');
    try {
      const r = await api(API, '/api/auth/email/start', { method: 'POST', body: { email } });
      if (!r.ok) return authErr(r.data.error || 'Could not send the code.');
      codeSent = true;
      codeEmail = email;
      authErr('');
      renderAuthFields();
      document.getElementById('auCode').focus();
    } catch { authErr('Cannot reach the API. Check the API base.'); }
    finally { finish(); }
    return;
  }

  if (mode === 'code') {
    const code = document.getElementById('auCode').value.replace(/\D/g, '');
    if (code.length !== 6) return authErr('Enter the 6-digit code.');
    busy(true, 'Signing in…');
    try {
      const r = await api(API, '/api/auth/email/verify', { method: 'POST', body: { email: codeEmail, code, token: true } });
      if (!r.ok) return authErr(r.data.error || 'That code did not work.');
      signedIn(r.data.user, r.data.token);
      document.getElementById('auCode').value = '';
      codeSent = false;
    } catch { authErr('Cannot reach the API. Check the API base.'); }
    finally { finish(); }
    return;
  }

  const username = document.getElementById('auUser').value.trim();
  const password = document.getElementById('auPass').value;
  if (!username || !password) return authErr('Enter a username and password.');
  if (mode === 'register') {
    if (!USERNAME_RE.test(username)) return authErr('Username: 3–24 chars — letters, numbers, dot, dash, underscore.');
    if (password.length < MIN_PASSWORD) return authErr(`Password must be at least ${MIN_PASSWORD} characters.`);
    if (password !== document.getElementById('auPass2').value) return authErr('The two passwords do not match.');
  }

  busy(true, mode === 'register' ? 'Creating…' : 'Signing in…');
  try {
    const body = { username, password, token: true };
    if (mode === 'register') {
      const email = document.getElementById('auEmail').value.trim();
      if (email) body.email = email;
      const invite = document.getElementById('auInvite').value.trim();
      if (invite) body.invite = invite;
    }
    const r = await api(API, `/api/auth/${mode === 'register' ? 'register' : 'login'}`, { method: 'POST', body });
    if (!r.ok) {
      if (/invite/i.test(r.data.error || '')) {
        regMode = 'invite';
        renderAuthFields();
        document.getElementById('auInvite').focus();
      }
      return authErr(r.data.error || 'Something went wrong.');
    }
    if (!r.data.token) return authErr('This server has no developer API yet — redeploy it.');
    signedIn(r.data.user, r.data.token);
  } catch { authErr('Cannot reach the API. Check the API base.'); }
  finally { finish(); }
});

const fmtDate = (sec) => {
  const d = new Date(Number(sec) * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const fmtAgo = (sec) => {
  if (!sec) return 'never used';
  const s = Math.max(0, Math.floor(Date.now() / 1000) - Number(sec));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
};

async function loadKeys() {
  const r = await api(API, '/api/keys', { token: TOKEN });
  if (!r.ok) {
    if (r.status === 401) document.getElementById('signOut').click();
    return;
  }
  const ul = document.getElementById('keyList');
  ul.innerHTML = r.data.keys.length ? '' : '<li class="key-empty" style="color:var(--ink-3);font-size:12px">No keys yet.</li>';
  for (const k of r.data.keys) {
    const li = document.createElement('li');
    if (k.revoked) li.classList.add('revoked');
    li.innerHTML =
      `<span class="key-id">${k.id}</span>` +
      `<span class="key-name" title="${esc(k.name)}">${esc(k.name)}</span>` +
      `<span class="key-prefix">${esc(k.prefix)}…</span>` +
      `<span class="key-used" title="created ${esc(fmtDate(k.createdAt))}">${esc(fmtAgo(k.lastUsedAt))}</span>` +
      `<button class="key-revoke" data-id="${k.id}">revoke</button>`;
    ul.appendChild(li);
  }
}

document.getElementById('newKeyForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = document.getElementById('newKeyName').value.trim();
  const go = document.getElementById('newKeyGo');
  go.disabled = true;
  try {
    const r = await api(API, '/api/keys', { method: 'POST', body: { name: name || 'Untitled key' }, token: TOKEN });
    if (!r.ok) { toast(r.data.error || 'Could not create the key.'); return; }
    document.getElementById('newKeyName').value = '';
    sessionStorage.setItem(LAST_KEY_STORAGE, r.data.key.token);
    showReveal(r.data.key.token);
    loadKeys();
  } finally {
    go.disabled = false;
  }
});

document.getElementById('keyList').addEventListener('click', async (e) => {
  const btn = e.target.closest('.key-revoke');
  if (!btn) return;
  if (!confirm('Revoke this key? Apps using it stop working immediately.')) return;
  const r = await api(API, `/api/keys/${btn.dataset.id}`, { method: 'DELETE', token: TOKEN });
  if (r.ok) { toast('Key revoked'); loadKeys(); }
});

function showReveal(token) {
  document.getElementById('revealKey').textContent = token;
  document.getElementById('reveal').hidden = false;
}
document.getElementById('revealCopy').addEventListener('click', async () => {
  toast(await copy(document.getElementById('revealKey').textContent) ? 'Copied' : 'Select and copy manually');
});
document.getElementById('revealDone').addEventListener('click', () => {
  document.getElementById('reveal').hidden = true;
});
document.getElementById('revealTry').addEventListener('click', () => {
  location.href = '/docs';
});

(async () => {
  if (!TOKEN) return;
  const r = await api(API, '/api/auth/me', { token: TOKEN });
  if (r.ok && r.data.user) {
    document.getElementById('authCard').hidden = true;
    document.getElementById('keysCard').hidden = false;
    document.getElementById('who').textContent = `@${r.data.user.username}`;
    toPath('/keys');
    loadKeys();
  } else {
    TOKEN = '';
    sessionStorage.removeItem('esmPortalToken');
    toPath('/login');
  }
})();
