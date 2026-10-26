import { spawnSync } from 'node:child_process';

const PROJECT = process.env.PORTAL_PROJECT || 'esmeringhoy-portal';

const gen = spawnSync('node', ['scripts/gen-portal-config.mjs'], { stdio: 'inherit', shell: true });
if (gen.status !== 0) process.exit(gen.status ?? 1);

const run = spawnSync('npx', [
  'wrangler@4', 'pages', 'deploy', 'portal',
  '--project-name', PROJECT,
  '--branch', 'main',
  '--commit-dirty',
], { stdio: 'inherit', shell: true });
process.exit(run.status ?? 1);
