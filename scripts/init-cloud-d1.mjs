// Apply schema.sql to the REAL Cloudflare D1 over its REST API.
// No wrangler, no local emulation.
//
// Reads schema.sql rather than keeping its own copy: the two drifted once, and
// the copy that people actually run was the stale one.
//
//   CF_TOKEN=... node scripts/init-cloud-d1.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const schemaPath = path.join(here, '..', 'schema.sql');

const ACC = process.env.CLOUDFLARE_ACCOUNT_ID || 'cf98c01f68b846049811979f70b7cb74';
const DB = process.env.D1_DATABASE_ID || '6089c0f7-7ea7-4ae2-849c-c8dbe1c0367b';
const TOKEN = process.env.CF_TOKEN;

const url = `https://api.cloudflare.com/client/v4/accounts/${ACC}/d1/database/${DB}/query`;

async function q(sql, params = []) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sql, params }),
    signal: AbortSignal.timeout(20000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.success) {
    const msg = body?.errors?.[0]?.message || `HTTP ${res.status}`;
    throw new Error(`${msg}  [sql: ${sql.slice(0, 60)}…]`);
  }
  return body.result?.[0]?.results ?? [];
}

// Strip line comments, then split. Safe here: the schema has no semicolons or
// '--' inside string literals.
function statements(file) {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

if (!TOKEN) {
  console.error('CF_TOKEN is required. It needs D1 Edit permission on the account.');
  process.exit(1);
}

try {
  const stmts = statements(schemaPath);

  console.log('1. connecting to D1…');
  console.log('   connected:', JSON.stringify(await q('SELECT 1 AS ok')));

  console.log(`2. applying ${stmts.length} statements from schema.sql…`);
  for (const stmt of stmts) await q(stmt);

  console.log('3. tables now in the cloud database:');
  const tables = await q(
    `SELECT name FROM sqlite_master
      WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf%'
      ORDER BY name`,
  );
  for (const t of tables) console.log('   -', t.name);

  const counts = await q(
    `SELECT (SELECT COUNT(*) FROM users) AS users,
            (SELECT COUNT(*) FROM sessions) AS sessions,
            (SELECT COUNT(*) FROM player_state) AS states`,
  );
  console.log('4. current rows:', JSON.stringify(counts[0]));
} catch (e) {
  console.error('\nFAILED:', e.message);
  process.exit(1);
}
