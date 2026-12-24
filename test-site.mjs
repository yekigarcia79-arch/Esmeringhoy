// Checks that can run without a browser.
//
// The site is static, so most of it is only verifiable by eye. What can be
// pinned down here is the wiring that has broken before: the recording's
// play state, the motion layer's guard, the homepage-only boundary of the
// redesign, and the absence of the pointer glows that were removed on purpose.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const exists = (p) => fs.existsSync(path.join(root, p));

const siteJs = read('public/js/site.js');
const motionJs = read('public/js/motion.js');
const vinylJs = read('public/js/vinyl.js');
const wavesJs = read('public/js/waves.js');
const lyricsJs = read('public/js/lyrics3d.js');
const featuresJs = read('public/js/feature-rail.js');
const siteCss = read('public/css/site.css');
const homeCss = read('public/css/home.css');
const wavesCss = read('public/css/waves.css');
const indexHtml = read('public/index.html');
const downloadHtml = read('public/download.html');
const appHtml = read('public/app.html');
const termsHtml = read('public/terms.html');
const androidTermsHtml = read('public/terms-android.html');
const portalHtml = read('portal/index.html');
const portalJs = read('portal/js/portal.js');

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
ok('the recording is referenced', /video\/esmeringhoy\.mp4/.test(indexHtml));

/* ── the motion layer ───────────────────────────────────────────────────── */

ok('motion.js bails out without a library', /if \(!gsap \|\| !ScrollTrigger\)/.test(motionJs));
ok('motion.js releases the hero on that path', /root\.classList\.add\('hero-ready'\)/.test(motionJs));
ok('motion.js keeps moving under an OS reduce preference',
  !/matchMedia\(['"]\(prefers-reduced-motion/.test(motionJs));
ok('the motion layer no longer loads a second animation library',
  !/window\.Motion/.test(motionJs) && !/window\.Lenis/.test(motionJs));
ok('no CDN dependency remains', !/unpkg\.com|cdn\.jsdelivr|cdnjs\.cloudflare\.com/.test(indexHtml) && !/unpkg\.com|cdn\.jsdelivr/.test(downloadHtml));
ok('the libraries are vendored', exists('public/vendor/gsap.min.js')
  && exists('public/vendor/ScrollTrigger.min.js')
  && exists('public/vendor/three.module.min.js'));

/* ── the 3D hero ────────────────────────────────────────────────────────── */

const parse = (file) => {
  const tmp = path.join(os.tmpdir(), `esmeringhoy-parse-${process.pid}-${path.basename(file)}.mjs`);
  fs.copyFileSync(path.join(root, file), tmp);
  const res = spawnSync(process.execPath, ['--check', tmp], { encoding: 'utf8' });
  fs.rmSync(tmp, { force: true });
  return {
    pass: res.status === 0,
    detail: res.status === 0 ? '' : (res.stderr || '').trim().split('\n').slice(0, 2).join(' '),
  };
};

const vinylParse = parse('public/js/vinyl.js');
ok('the 3D module parses cleanly', vinylParse.pass, vinylParse.detail);
const motionParse = parse('public/js/motion.js');
ok('the motion module parses cleanly', motionParse.pass, motionParse.detail);

ok('the stage canvas is real, not a CSS mock',
  /<canvas class="stage-canvas"[^>]*role="img"/.test(indexHtml) && /aria-label="A black vinyl record/.test(indexHtml));
ok('the scene loads three.js from the local vendor copy',
  /import \* as THREE from '\.\.\/vendor\/three\.module\.min\.js'/.test(vinylJs) && !/https?:\/\//.test(vinylJs));
ok('three.js is preloaded on the homepage', /rel="modulepreload" href="\/vendor\/three\.module\.min\.js"/.test(indexHtml));
ok('the scene disposes its own resources', /renderer\.dispose\(\)/.test(vinylJs) && /texture\.dispose\(\)/.test(vinylJs));
ok('the scene pauses when hidden or off screen',
  /visibilitychange/.test(vinylJs) && /IntersectionObserver/.test(vinylJs) && /webglcontextlost/.test(vinylJs));
ok('the scene keeps turning under an OS reduce preference',
  !/matchMedia\(['"]\(prefers-reduced-motion/.test(vinylJs)
  && /shouldRun = \(\) => !document\.hidden && inView/.test(vinylJs));
ok('the scene degrades to the CSS record without WebGL', /is-fallback/.test(vinylJs) && /\.stage\.is-fallback \.disc-fallback/.test(homeCss));

/* ── the background sea ─────────────────────────────────────────────────── */

ok('the background sea is a decorative real canvas on both pages',
  /<canvas class="wave-bg" aria-hidden="true"><\/canvas>/.test(indexHtml)
  && /<canvas class="wave-bg" aria-hidden="true"><\/canvas>/.test(downloadHtml));
ok('the background sea loads three.js from the local vendor copy',
  /import \* as THREE from '\.\.\/vendor\/three\.module\.min\.js'/.test(wavesJs)
  && !/https?:\/\//.test(wavesJs));
ok('the background sea pauses when the tab hides', /visibilitychange/.test(wavesJs));
ok('the background sea keeps moving under an OS reduce preference',
  !/matchMedia\(['"]\(prefers-reduced-motion/.test(wavesJs));
ok('the background sea is a shared fixed layer behind the content',
  /\.wave-bg \{[\s\S]*?position: fixed/.test(wavesCss)
  && /body > main,\nbody > \.foot \{ position: relative; z-index: 1; \}/.test(wavesCss)
  && /waves\.css/.test(indexHtml) && /waves\.js/.test(indexHtml)
  && /waves\.css/.test(downloadHtml) && /waves\.js/.test(downloadHtml));
ok('the background sea stays off the app and terms pages',
  !/waves\.(js|css)/.test(appHtml) && !/waves\.(js|css)/.test(termsHtml));

/* ── the lyrics view in 3D ──────────────────────────────────────────────── */

ok('the lyrics view is a decorative real canvas',
  /<canvas class="lyr-canvas" aria-hidden="true"><\/canvas>/.test(indexHtml));
ok('the lyrics scene loads three.js from the local vendor copy',
  /import \* as THREE from '\.\.\/vendor\/three\.module\.min\.js'/.test(lyricsJs)
  && !/https?:\/\//.test(lyricsJs));
ok('the lyrics scene keeps moving under an OS reduce preference',
  !/matchMedia\(['"]\(prefers-reduced-motion/.test(lyricsJs));
ok('the lyrics scene pauses off screen and when the tab hides',
  /IntersectionObserver/.test(lyricsJs) && /visibilitychange/.test(lyricsJs));
ok('the lyrics mockup stays as the fallback until a frame exists',
  /\.lyr\.is-live \.lyr-side,/.test(homeCss)
  && /class="lyr-side"/.test(indexHtml) && /class="lyr-rows"/.test(indexHtml));
ok('the lyrics scene is homepage-only',
  /lyrics3d\.js/.test(indexHtml)
  && !/lyrics3d\.js/.test(downloadHtml) && !/lyrics3d\.js/.test(appHtml) && !/lyrics3d\.js/.test(termsHtml));

/* ── the Android phone ──────────────────────────────────────────────────── */

const androidJs = read('public/js/android3d.js');
const appJs = read('public/js/app.js');
const apiJs = read('functions/api/[[path]].js');
const androidParse = parse('public/js/android3d.js');
ok('the Android phone module parses cleanly', androidParse.pass, androidParse.detail);
ok('the Android phone loads three.js from the local vendor copy',
  /import \* as THREE from '\.\.\/vendor\/three\.module\.min\.js'/.test(androidJs) && !/https?:\/\//.test(androidJs));
ok('the Android phone is a real canvas with a CSS fallback',
  /<canvas class="phone-canvas"[^>]*role="img"/.test(indexHtml)
  && /class="phone-fallback"/.test(indexHtml)
  && /\.phone-stage\.is-fallback \.phone-fallback/.test(homeCss));
ok('the Android phone pauses off screen and when the tab hides',
  /IntersectionObserver/.test(androidJs) && /visibilitychange/.test(androidJs) && /webglcontextlost/.test(androidJs));
ok('the Android phone disposes its own resources',
  /renderer\.dispose\(\)/.test(androidJs) && /texture\.dispose\(\)/.test(androidJs));
ok('the Android phone keeps turning under an OS reduce preference',
  !/matchMedia\(['"]\(prefers-reduced-motion/.test(androidJs));
ok('the Android phone is homepage-only',
  /android3d\.js\?v=/.test(indexHtml)
  && !/android3d\.js/.test(downloadHtml) && !/android3d\.js/.test(appHtml) && !/android3d\.js/.test(termsHtml));
ok('the Android download button points at a real APK asset',
  /<a class="btn btn-primary is-magnetic"[\s\S]{0,300}data-android-link/.test(indexHtml)
  && /releases\/download\/v[\d.]+\/Esmeringhoy\.apk/.test(indexHtml));
ok('the Android section shows the real app screenshot',
  /class="phone-fallback"[\s\S]{0,300}src="\/img\/android-home\.jpg"/.test(indexHtml)
  && exists('public/img/android-home.jpg'));
ok('the Android release info comes from the API, not a hard-coded tag',
  /\/api\/android-info/.test(siteJs) && /\/api\/android-info/.test(appJs)
  && /path === '\/android-info'/.test(apiJs)
  && /Esmeringhoy-Mobile\/releases\/latest/.test(apiJs));
ok('the mobile app sheet offers the APK instead of "coming soon"',
  /const ANDROID_APP_URL = 'https:\/\/github\.com\/yekigarcia79-arch\/Esmeringhoy-Mobile\/releases\/download\//.test(appJs));
ok('the Android terms page exists and is linked from the Android section',
  exists('public/terms-android.html')
  && /href="\/terms-android"/.test(indexHtml)
  && /Android terms of service/.test(indexHtml)
  && /href="\/terms-android"/.test(termsHtml));
ok('the Android terms page is a standalone legal page',
  /href="\/css\/legal\.css\?v=/.test(androidTermsHtml)
  && /<h1>Android Terms of Service<\/h1>/.test(androidTermsHtml)
  && /href="\/terms"/.test(androidTermsHtml)
  && !/<script[^>]+src=/.test(androidTermsHtml));

/* ── the feature rail ───────────────────────────────────────────────────── */

ok('the four feature cards sit on a draggable rail',
  /<div class="feature-rail" data-feature-rail tabindex="0" role="region"/.test(indexHtml)
  && (indexHtml.match(/<article class="feature" data-num=/g) || []).length === 4
  && /\.feature-rail \{[\s\S]*?overflow-x: auto/.test(homeCss));
ok('the rail drags with the pointer and keeps momentum',
  /pointerdown/.test(featuresJs) && /setPointerCapture/.test(featuresJs)
  && /scrollLeft/.test(featuresJs) && /requestAnimationFrame/.test(featuresJs));
ok('the jelly is a real spring, not a CSS transition',
  /TILT_STIFF/.test(featuresJs) && /TILT_DAMP/.test(featuresJs)
  && /step\(state\.zoom/.test(featuresJs) && /perspective\(1100px\)/.test(featuresJs));
ok('the rail keeps wobbling under an OS reduce preference',
  !/matchMedia\(['"]\(prefers-reduced-motion/.test(featuresJs));
ok('the rail leaves native scrolling to touch and the keyboard',
  /event\.pointerType !== 'mouse'/.test(featuresJs) && /tabindex="0"/.test(indexHtml));
ok('the feature rail is homepage-only',
  /feature-rail\.js/.test(indexHtml)
  && !/feature-rail\.js/.test(downloadHtml) && !/feature-rail\.js/.test(appHtml)
  && !/feature-rail\.js/.test(termsHtml));
const featuresParse = parse('public/js/feature-rail.js');
ok('the feature rail module parses cleanly', featuresParse.pass, featuresParse.detail);

/* ── the homepage stays the homepage ────────────────────────────────────── */

ok('home.css is loaded by the landing page', /href="\/css\/home\.css\?v=/.test(indexHtml));
ok('home.css is not loaded by the download page', !/home\.css/.test(downloadHtml));
ok('home.css is not loaded by the app', !/home\.css/.test(appHtml));
ok('home.css is not loaded by the terms page', !/home\.css/.test(termsHtml));
ok('the 3D module is homepage-only', /vinyl\.js\?v=/.test(indexHtml)
  && !/vinyl\.js/.test(downloadHtml) && !/vinyl\.js/.test(appHtml));
ok('the shared stylesheet is untouched by the homepage tokens', !/--home-bg/.test(siteCss));
ok('sign in still points at the app route', /class="nav-cta" href="\/login"/.test(indexHtml));
ok('download still points at the download page',
  /class="btn btn-primary is-magnetic" href="\/download"/.test(indexHtml));
ok('the homepage keeps its own title and canonical', /<title>Esmeringhoy/.test(indexHtml)
  && /rel="canonical" href="https:\/\/esmeringhoy\.pages\.dev\/"/.test(indexHtml));
ok('the skip link leads to the main content', /class="skip-link" href="#main"/.test(indexHtml) && /<main id="main">/.test(indexHtml));
ok('the headings are still marked for the word reveal', (indexHtml.match(/data-split/g) || []).length >= 3);

/* ── the portal takes the same bot check ────────────────────────────────── */

ok('the portal has a Turnstile slot', /id="turnstileSlot"/.test(portalHtml));
ok('the portal reads the site key from the API server',
  /\/api\/auth\/config/.test(portalJs) && /turnstileSiteKey/.test(portalJs));
ok('the portal sends the token on register and email code',
  (portalJs.match(/turnstileToken/g) || []).length >= 4);
ok('a failed challenge is surfaced, not silently skipped',
  /mountTurnstile\(\);\s*\n\s*return authErr\('Complete the verification challenge first\.'\)/.test(portalJs));
ok('the portal does not hard-code a Turnstile key', !/sitekey:\s*['"]/.test(portalJs));
const portalParse = parse('portal/js/portal.js');
ok('the portal module parses cleanly', portalParse.pass, portalParse.detail);

/* ── the pointer glows stay gone ────────────────────────────────────────── */

ok('no card spotlight', !/--mx|--my/.test(siteCss) && !/--mx|--my/.test(motionJs) && !/--mx|--my/.test(homeCss));
ok('no glow over the hero window', !/\.preview::before/.test(siteCss));
ok('no radial wash on ghost buttons', !/\.btn-ghost::after/.test(siteCss));
ok('no tilt wrapper left behind', !/preview-3d/.test(indexHtml) && !/preview-3d/.test(siteCss) && !/preview-3d/.test(siteJs));
ok('no ambient glow layer', !/class="ambient"/.test(indexHtml) && !/class="ambient"/.test(downloadHtml) && !/\.ambient/.test(siteCss));
ok('no sheen over the hero window', !/\.preview::after/.test(siteCss));
ok('cards are solid, not glass', !/\.card \{[^}]*backdrop-filter/.test(siteCss));

/* ── the download page still holds together ─────────────────────────────── */

ok('the download button points at a real asset', /releases\/download\/v[\d.]+\/Esmeringhoy_[\d._a-z-]+\.exe/.test(downloadHtml));

const dlVersion = (/data-dl-version>([\d.]+)</.exec(downloadHtml) || [])[1];
ok('the download page version matches its link',
  !!dlVersion && downloadHtml.includes(`releases/download/v${dlVersion}/`),
  dlVersion ? `v${dlVersion}` : 'no version found');
ok('the nav links to the repository', /class="nav-github"[\s\S]{0,200}github\.com\/yekigarcia79-arch\/Esmeringhoy-Exe/.test(indexHtml)
  && /class="nav-github"[\s\S]{0,200}github\.com\/yekigarcia79-arch\/Esmeringhoy-Exe/.test(downloadHtml));
ok('the repository link opens safely', /class="nav-github"[\s\S]{0,200}rel="noopener"/.test(indexHtml));
ok('the github button resets the nav padding', /\.nav-links a\.nav-github \{[^}]*padding: 0/.test(siteCss));
ok('the github button is round and fixed size', /\.nav-links a\.nav-github \{[^}]*width: 34px[^}]*border-radius: 50%/.test(siteCss));

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
