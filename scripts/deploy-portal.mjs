// Manual, direct-upload deploy of the portal — used when you want to ship the
// portal without a Git push. The normal workflow is: push to the repo and let
// the Git-connected portal project build itself (its build command runs
// gen-portal-config.mjs). This script is the same thing, from your machine.
//
//   node scripts/deploy-portal.mjs
//   ESM_API_BASE=https://test-esmeringhoy.pages.dev node scripts/deploy-portal.mjs

import { spawnSync } from 'node:child_process';

const PROJECT = process.env.PORTAL_PROJECT || 'test-esmeringhoy-portal';

const gen = spawnSync('node', ['scripts/gen-portal-config.mjs'], { stdio: 'inherit', shell: true });
if (gen.status !== 0) process.exit(gen.status ?? 1);

const run = spawnSync('npx', [
  'wrangler@4', 'pages', 'deploy', 'portal',
  '--project-name', PROJECT,
  '--branch', 'main',
  '--commit-dirty',
], { stdio: 'inherit', shell: true });
process.exit(run.status ?? 1);
