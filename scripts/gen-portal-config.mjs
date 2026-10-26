import fs from 'node:fs';

const API_BASE = (process.env.ESM_API_BASE || 'https://esmeringhoy.pages.dev').replace(/\/+$/, '');

fs.writeFileSync(
  new URL('../portal/config.js', import.meta.url),
  `// Generated at build/deploy time — do not commit.\n` +
    `window.ESM_API_BASE = ${JSON.stringify(API_BASE)};\n`,
);
console.log(`portal/config.js -> ${API_BASE}`);
