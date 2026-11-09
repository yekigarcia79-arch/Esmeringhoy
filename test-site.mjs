// Checks that can run without a browser.
//
// The site is static, so most of it is only verifiable by eye. What can be
// pinned down here is the wiring that has broken before: the recording's
// play state, the motion layer's guard, and the absence of the pointer glows
// that were removed on purpose.

import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const siteJs = read('public/js/site.js');
const motionJs = read('public/js/motion.js');
const siteCss = read('public/css/site.css');
const indexHtml = read('public/index.html');
const downloadHtml = read('public/download.html');

let failed = 0;
const ok = (name, pass, detail = '') => {
  console.log(`${pass ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!pass) failed += 1;
};

/* ── the recording ──────────────────────────────────────────────────────── */

ok('the video starts unmuted and falls back when refused',
  /film\.muted = false/.test(siteJs) && /NotAllowedError/.test(siteJs));
ok('the video has no play control', !/filmToggle/.test(siteJs) && !/film-toggle/.test(siteCss));
ok('the video plays when it scrolls into view', /IntersectionObserver/.test(siteJs));

/* ── the motion layer ───────────────────────────────────────────────────── */

ok('motion.js bails out without a library', /if \(still \|\| !M \|\| !gsap \|\| !ScrollTrigger\)/.test(motionJs));
ok('motion.js releases the hero on that path', /root\.classList\.add\('hero-ready'\)/.test(motionJs));
ok('no CDN dependency remains', !/unpkg\.com|cdn\.jsdelivr/.test(indexHtml) && !/unpkg\.com|cdn\.jsdelivr/.test(downloadHtml));
ok('the libraries are vendored', fs.existsSync(path.join(root, 'public/vendor/motion.js'))
  && fs.existsSync(path.join(root, 'public/vendor/gsap.min.js')));

/* ── the pointer glows stay gone ────────────────────────────────────────── */

ok('no card spotlight', !/--mx|--my/.test(siteCss) && !/--mx|--my/.test(motionJs));
ok('no glow over the hero window', !/\.preview::before/.test(siteCss));
ok('no radial wash on ghost buttons', !/\.btn-ghost::after/.test(siteCss));
ok('no tilt wrapper left behind', !/preview-3d/.test(indexHtml) && !/preview-3d/.test(siteCss) && !/preview-3d/.test(siteJs));
ok('no ambient glow layer', !/class="ambient"/.test(indexHtml) && !/class="ambient"/.test(downloadHtml) && !/\.ambient/.test(siteCss));
ok('no sheen over the hero window', !/\.preview::after/.test(siteCss));
ok('cards are solid, not glass', !/\.card \{[^}]*backdrop-filter/.test(siteCss));

/* ── the page still holds together ──────────────────────────────────────── */

ok('the hero window is a direct grid child', /<div class="preview" data-reveal/.test(indexHtml));
ok('the headings are still marked for the word reveal', (indexHtml.match(/data-split/g) || []).length >= 3);
ok('the download button points at a real asset', /releases\/download\/v[\d.]+\/Esmeringhoy_[\d._a-z-]+\.exe/.test(downloadHtml));

const dlVersion = (/data-dl-version>([\d.]+)</.exec(downloadHtml) || [])[1];
ok('the download page version matches its link',
  !!dlVersion && downloadHtml.includes(`releases/download/v${dlVersion}/`),
  dlVersion ? `v${dlVersion}` : 'no version found');
ok('the recording is referenced', /video\/esmeringhoy\.mp4/.test(indexHtml));
ok('the nav links to the repository', /class="nav-github"[\s\S]{0,200}github\.com\/yekigarcia79-arch\/Esmeringhoy-Exe/.test(indexHtml)
  && /class="nav-github"[\s\S]{0,200}github\.com\/yekigarcia79-arch\/Esmeringhoy-Exe/.test(downloadHtml));
ok('the repository link opens safely', /class="nav-github"[\s\S]{0,200}rel="noopener"/.test(indexHtml));
ok('the github button resets the nav padding', /\.nav-links a\.nav-github \{[^}]*padding: 0/.test(siteCss));
ok('the github button is round and fixed size', /\.nav-links a\.nav-github \{[^}]*width: 34px[^}]*border-radius: 50%/.test(siteCss));

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
