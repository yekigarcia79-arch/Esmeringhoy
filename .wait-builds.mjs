// One-off: wait for both Git builds to finish. Delete after use.
import fs from 'node:fs';

const toml = fs.readFileSync(
  String(process.env.USERPROFILE) + '\\AppData\\Roaming\\xdg.config\\.wrangler\\config\\default.toml',
  'utf8',
);
const token = /oauth_token\s*=\s*"([^"]+)"/.exec(toml)[1];
const acct = 'cf98c01f68b846049811979f70b7cb74';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

async function poll(project) {
  const res = await fetch(
    `https://api.cloudflare.com/client/v4/accounts/${acct}/pages/projects/${project}/deployments?env=production`,
    { headers: { authorization: `Bearer ${token}` } },
  );
  const j = await res.json();
  return j.result?.deployments || [];
}

const state = { esmeringhoy: 'waiting', 'esmeringhoy-portal': 'waiting' };

for (let i = 0; i < 40; i++) {
  for (const project of Object.keys(state)) {
    if (['success', 'failure'].includes(state[project])) continue;
    try {
      const ds = await poll(project);
      if (!ds.length) continue;
      const d = ds[0];
      const stages = d.stages || [];
      const line = stages.map((s) => `${s.name}:${s.status}`).join(' ');
      const ok = stages.some((s) => s.name === 'deploy' && s.status === 'success');
      const bad = stages.some((s) => s.status === 'failure');
      if (ok || bad) {
        state[project] = ok ? 'success' : 'failure';
        console.log(project, '=>', state[project].toUpperCase(), '|', line);
        if (bad) for (const s of stages) if (s.status === 'failure') console.log('  failed stage:', s.name, JSON.stringify(s.source ?? '').slice(0, 300));
      } else if (i % 3 === 0) {
        console.log(project, 'building…', line || d.latest_stage?.name);
      }
    } catch (e) {
      // transient fetch failure — keep polling
    }
  }
  if (Object.values(state).every((v) => ['success', 'failure'].includes(v))) {
    process.exit(Object.values(state).includes('failure') ? 2 : 0);
  }
  await wait(10000);
}
console.log('timed out:', JSON.stringify(state));
process.exit(1);
