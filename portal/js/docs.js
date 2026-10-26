// /docs page: API documentation + playground. The playground uses a pasted key,
// or the one just generated on the portal page in this tab (sessionStorage).

import { api, copy, esc, paintDocBases, toast, wireApiBase } from './shared.js';

let API = wireApiBase((v) => { API = v; paintDocBases(v); });
paintDocBases(API);

// ---- language switcher -------------------------------------------------------
// Every snippet on the page is already in the HTML, tagged with data-lang, and
// CSS shows the one matching <html data-lang>. That keeps the code readable
// with the script blocked and means switching costs nothing: no fetch, no
// re-render, no escaping. The <head> script has already applied a saved choice
// before first paint; this only has to keep the buttons in step with it.

const LANGS = ['curl', 'js', 'ts', 'python', 'go', 'csharp'];
const langBar = document.getElementById('langBar');

function setLang(lang) {
  if (!LANGS.includes(lang)) lang = 'curl';
  document.documentElement.dataset.lang = lang;

  langBar.querySelectorAll('.lang').forEach((b) => {
    const on = b.dataset.lang === lang;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', on ? 'true' : 'false');
    // Only the selected option is a stop in the tab order, so Tab moves past the
    // bar instead of through six languages; arrows move within it.
    b.tabIndex = on ? 0 : -1;
  });

  try { localStorage.setItem('esmDocsLang', lang); } catch {}
}

setLang(document.documentElement.dataset.lang || 'curl');

langBar.addEventListener('click', (e) => {
  const b = e.target.closest('.lang');
  if (b) setLang(b.dataset.lang);
});

// Arrow keys move between options, the way a radiogroup is expected to behave.
langBar.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
  e.preventDefault();
  const i = LANGS.indexOf(document.documentElement.dataset.lang || 'curl');
  const next = (i + (e.key === 'ArrowRight' ? 1 : LANGS.length - 1)) % LANGS.length;
  setLang(LANGS[next]);
  langBar.querySelector(`.lang[data-lang="${LANGS[next]}"]`)?.focus();
});

// Copy whichever block is currently visible for that step.
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-copy]');
  if (!btn) return;
  const step = btn.closest('.doc');
  const pre = step && [...step.querySelectorAll('.snip')].find((p) => p.offsetParent !== null);
  if (!pre) return;
  toast((await copy(pre.innerText)) ? 'Copied' : 'Select and copy manually');
});

// ---- playground ---------------------------------------------------------------

const keyInput = document.getElementById('pgKey');
// Pre-fill with the key generated on the portal page in this tab, if any.
const lastKey = sessionStorage.getItem('esmPortalLastKey');
if (lastKey && !keyInput.value) keyInput.value = lastKey;

function pgErr(msg) { document.getElementById('pgErr').textContent = msg || ''; }

document.getElementById('pgForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  pgErr('');
  const key = keyInput.value.trim();
  const q = document.getElementById('pgQ').value.trim();
  if (!key) return pgErr('Paste an API key first — generate one on the Keys page.');
  if (!q) return;

  const ul = document.getElementById('pgResults');
  ul.innerHTML = '<li style="color:var(--ink-3);font-size:12px">Searching…</li>';
  const r = await api(API, `/api/v1/search?q=${encodeURIComponent(q)}`, { key });
  if (!r.ok) {
    ul.innerHTML = '';
    return pgErr(r.data.error || `Search failed (${r.status}).`);
  }
  const tracks = (r.data.tracks || []).slice(0, 5);
  ul.innerHTML = tracks.length ? '' : '<li style="color:var(--ink-3);font-size:12px">No results.</li>';
  tracks.forEach((t) => {
    const li = document.createElement('li');
    li.innerHTML =
      `<div class="pg-r-text">` +
      `<div class="pg-r-title" title="${esc(t.title)}">${esc(t.title)}</div>` +
      `<div class="pg-r-sub">${esc(t.artist || '—')}${t.durationSec ? ` · ${Math.floor(t.durationSec / 60)}:${String(t.durationSec % 60).padStart(2, '0')}` : ''}</div>` +
      `</div>` +
      `<button class="btn sm" data-act="play">Play</button>` +
      `<button class="btn sm ghost" data-act="url">Get URL</button>`;
    li.dataset.videoId = t.videoId;
    li.dataset.title = t.title || '';
    li.dataset.artist = t.artist || '';
    ul.appendChild(li);
  });
});

document.getElementById('pgResults').addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const li = btn.closest('li');
  playTrack(li.dataset, btn.dataset.act === 'url', btn);
});

const audio = document.getElementById('pgAudio');

async function playTrack(t, urlOnly, btn) {
  pgErr('');
  const key = keyInput.value.trim();
  if (!key) return pgErr('Paste an API key first — generate one on the Keys page.');
  if (btn) { btn.disabled = true; setTimeout(() => { btn.disabled = false; }, 1500); }

  if (!urlOnly) {
    const r = await api(API, '/api/v1/play', {
      method: 'POST', body: { videoId: t.videoId, title: t.title, artist: t.artist }, key,
    });
    if (!r.ok) return pgErr(r.data.error || `Play failed (${r.status}).`);
  }

  const su = await api(API, `/api/v1/stream-url/${encodeURIComponent(t.videoId)}`, { method: 'POST', key });
  if (!su.ok) return pgErr(su.data.error || `Signed URL failed (${su.status}).`);

  const full = API + su.data.url;
  const now = document.getElementById('pgNow');
  now.hidden = false;
  // Playback started somewhere below the fold is playback nobody can find.
  now.scrollIntoView({ block: 'center', behavior: 'smooth' });
  document.getElementById('pgTitle').textContent = t.title || t.videoId;
  document.getElementById('pgArtist').textContent = t.artist || '';
  document.getElementById('pgUrl').value = full;
  audio.src = full;
  if (!urlOnly) audio.play().catch(() => pgErr('Signed URL is set — press play on the audio bar.'));
  toast(urlOnly ? 'Signed URL ready (5 min)' : 'Playing through the API');
}

document.getElementById('pgCopy').addEventListener('click', async () => {
  toast(await copy(document.getElementById('pgUrl').value) ? 'Copied' : 'Copy failed');
});
