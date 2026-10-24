// Shared between the portal (keys) and the /docs page: API base persistence,
// the fetch helper, toast, clipboard. Loaded as an ES module by both pages.

export const esc = (s) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Same-origin when the portal is served by the main app; localhost guesses the
// dev server; otherwise the operator tells it where the API lives (?api= or the
// header input, persisted per browser).
export function defaultBase() {
  const q = new URLSearchParams(location.search).get('api');
  if (q) return q.replace(/\/+$/, '');
  if (location.hostname === 'localhost' || location.hostname === '127.0.0.1') {
    return `${location.protocol}//127.0.0.1:8788`;
  }
  return '';
}

export const loadBase = () => localStorage.getItem('esmPortalBase') ?? defaultBase();
export const saveBase = (v) => localStorage.setItem('esmPortalBase', v);

// Paints the API base into every <span data-base> (the "…" in curl examples).
export function paintDocBases(API) {
  const shown = API || 'https://your-esmeringhoy.pages.dev';
  document.querySelectorAll('[data-base]').forEach((el) => { el.textContent = shown; });
}

export async function api(API, path, { method = 'GET', body, key, token } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  const bearer = key || token;
  if (bearer) headers.authorization = `Bearer ${bearer}`;
  const res = await fetch(API + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, data };
}

let toastTimer = null;
export function toast(msg) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 2600);
}

export async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

// Wire the header input on whichever page is open.
export function wireApiBase(onChange) {
  const input = document.getElementById('apiBase');
  const API = loadBase();
  input.value = API;
  input.addEventListener('change', () => {
    const v = input.value.trim().replace(/\/+$/, '');
    saveBase(v);
    toast(v ? `API base set to ${v}` : 'API base cleared — same origin');
    onChange(v);
  });
  return API;
}
