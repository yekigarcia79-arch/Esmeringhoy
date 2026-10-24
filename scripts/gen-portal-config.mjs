// Writes portal/config.js so a deployed portal knows where the API lives.
//
// Two callers:
//   * the portal's Cloudflare Pages Git build (its build command) — this is
//     what makes "push to the repo, both sites update" work
//   * scripts/deploy-portal.mjs, for a manual direct upload
//
// The file is gitignored on purpose: absent locally, so local dev keeps
// pointing at 127.0.0.1:8788.
//
//   ESM_API_BASE=https://test-esmeringhoy.pages.dev node scripts/gen-portal-config.mjs

import fs from 'node:fs';

const API_BASE = (process.env.ESM_API_BASE || 'https://test-esmeringhoy.pages.dev').replace(/\/+$/, '');

fs.writeFileSync(
  new URL('../portal/config.js', import.meta.url),
  `// Generated at build/deploy time — do not commit.\n` +
    `window.ESM_API_BASE = ${JSON.stringify(API_BASE)};\n`,
);
console.log(`portal/config.js -> ${API_BASE}`);
