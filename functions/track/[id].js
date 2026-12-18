/**
 * The page behind a shared track: https://esmeringhoy.pages.dev/track/<id>
 *
 * On a phone with the app installed the verified app link means this page is
 * never seen — Android hands the URL straight to the player. It exists for
 * everyone else: a browser tab that still shows what was shared, and a button
 * that opens the app (or the download page) instead of a dead end.
 */
import { sharedTrack, isTrackId, thumbFor } from '../_lib/share.js';

const esc = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const shell = ({ title, head, body }) => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="theme-color" content="#050505">
${head}
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Archivo+Black&family=Inter:wght@400;500;600&display=swap" rel="stylesheet">
<link rel="icon" type="image/png" sizes="64x64" href="/img/icon.png">
<link rel="apple-touch-icon" href="/img/icon-180.png">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; min-height: 100%; }
  body {
    background: #050505;
    color: #f4f4f5;
    font-family: Inter, system-ui, -apple-system, "Segoe UI", sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 20px calc(32px + env(safe-area-inset-bottom));
  }
  .card { width: 100%; max-width: 420px; text-align: center; }
  .art {
    width: 100%;
    aspect-ratio: 1;
    border-radius: 18px;
    object-fit: cover;
    background: #141416;
    box-shadow: 0 24px 60px rgba(0, 0, 0, 0.65);
  }
  .eyebrow {
    margin: 28px 0 10px;
    font-family: "Archivo Black", Inter, sans-serif;
    font-size: 11px;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    color: #8a8a90;
  }
  h1 { margin: 0; font-size: 26px; line-height: 1.2; font-weight: 600; overflow-wrap: anywhere; }
  .artist { margin: 8px 0 0; color: #a1a1a6; font-size: 16px; }
  .actions { margin-top: 30px; display: grid; gap: 12px; }
  .btn {
    display: block;
    padding: 16px 20px;
    border-radius: 999px;
    font-size: 15px;
    font-weight: 600;
    text-decoration: none;
    transition: transform 0.15s ease, background 0.15s ease;
  }
  .btn:active { transform: scale(0.985); }
  .primary { background: #f4f4f5; color: #08080a; }
  .secondary { background: #17171a; color: #f4f4f5; border: 1px solid #26262b; }
  .note { margin: 22px 0 0; color: #6f6f76; font-size: 13px; line-height: 1.5; }
  .brand {
    margin-top: 34px;
    display: inline-flex;
    align-items: center;
    gap: 8px;
    color: #6f6f76;
    font-size: 12px;
    letter-spacing: 0.14em;
    text-transform: uppercase;
    text-decoration: none;
  }
  .brand img { width: 18px; height: 18px; border-radius: 4px; }
</style>
</head>
<body>
<main class="card">
${body}
<a class="brand" href="/"><img src="/img/mark.jpg" alt="">Esmeringhoy</a>
</main>
</body>
</html>`;

const missing = () =>
  shell({
    title: 'Track not found — Esmeringhoy',
    head: '<meta name="robots" content="noindex">',
    body: `<p class="eyebrow">Esmeringhoy</p>
<h1>That link does not point at a track</h1>
<p class="artist">It may have been mistyped, or the track is no longer available.</p>
<div class="actions"><a class="btn primary" href="/">Open Esmeringhoy</a></div>`,
  });

export async function onRequestGet(ctx) {
  const { params, env, request } = ctx;
  const videoId = String(params.id || '');
  const origin = new URL(request.url).origin;
  const track = isTrackId(videoId) ? await sharedTrack(env, videoId).catch(() => null) : null;

  if (!track) {
    return new Response(missing(), {
      status: 404,
      headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  const title = track.title || 'Track';
  const artist = track.artist || 'Esmeringhoy';
  const image = track.thumb || thumbFor(videoId);
  const pageUrl = `${origin}/track/${videoId}`;
  const host = origin.replace(/^https?:\/\//, '');
  const fallback = encodeURIComponent(`${origin}/download.html`);
  const intent = `intent://${host}/track/${videoId}#Intent;scheme=https;package=dev.esmeringhoy.mobile;S.browser_fallback_url=${fallback};end`;

  const head = `<meta name="description" content="${esc(`${title} — ${artist} on Esmeringhoy`)}">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(`${artist} on Esmeringhoy`)}">
<meta property="og:type" content="music.song">
<meta property="og:url" content="${esc(pageUrl)}">
<meta property="og:image" content="${esc(image)}">
<meta property="og:site_name" content="Esmeringhoy">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="${esc(title)}">
<meta name="twitter:description" content="${esc(`${artist} on Esmeringhoy`)}">
<meta name="twitter:image" content="${esc(image)}">
<link rel="canonical" href="${esc(pageUrl)}">`;

  const body = `<img class="art" src="${esc(image)}" alt="${esc(`${title} artwork`)}" width="420" height="420">
<p class="eyebrow">Shared track</p>
<h1>${esc(title)}</h1>
<p class="artist">${esc(artist)}</p>
<div class="actions">
  <a class="btn primary" id="open" href="${esc(pageUrl)}">Open in Esmeringhoy</a>
  <a class="btn secondary" href="/download.html">Get the app</a>
</div>
<p class="note">The link opens the track in the app on a phone that has it. Everywhere else, the app is one download away.</p>
<script>
  (function () {
    var open = document.getElementById('open');
    if (/Android/i.test(navigator.userAgent)) open.href = ${JSON.stringify(intent)};
  })();
</script>`;

  return new Response(shell({ title: `${title} — ${artist} · Esmeringhoy`, head, body }), {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'public, max-age=300',
    },
  });
}
