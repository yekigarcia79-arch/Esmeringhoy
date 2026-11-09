// The site's JavaScript has no DOM to run against here, so this drives the
// pieces that can be isolated: the hero lean, the video's play/pause state
// machine, and the shape of the motion layer's guards.
//
// It exists because a lean that wrote to its own current value instead of its
// target shipped and did nothing — the transform stayed at 0deg while the
// glare moved, so it looked half-wired. This catches that.

import fs from 'node:fs';
import path from 'node:path';

const root = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const siteJs = fs.readFileSync(path.join(root, 'public/js/site.js'), 'utf8');

let failed = 0;
const ok = (name, pass, detail = '') => {
  console.log(`${pass ? '  ok  ' : ' FAIL '} ${name}${detail ? ` — ${detail}` : ''}`);
  if (!pass) failed += 1;
};

/* ── the hero lean ──────────────────────────────────────────────────────── */

const slice = (from, to) => {
  const a = siteJs.indexOf(from);
  const b = siteJs.indexOf(to);
  if (a < 0 || b < 0) throw new Error(`block not found: ${from}`);
  return siteJs.slice(a, b);
};

const block = slice('  const preview = document.querySelector', '  // The recording starts when it comes into view');

const handlers = {};
const style = {
  props: {},
  transform: '',
  setProperty(key, value) { this.props[key] = value; },
};
const preview = {
  style,
  addEventListener(type, fn) { (handlers[type] ||= []).push(fn); },
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 600, height: 400 }),
};

const queue = [];
const raf = (fn) => { queue.push(fn); return queue.length; };
const flush = (n = 200) => { for (let i = 0; i < n && queue.length; i += 1) queue.shift()(); };

const document = { querySelector: (sel) => (sel === '.preview-3d' ? preview : null) };
const window = { matchMedia: (q) => ({ matches: !/reduce/.test(q) }) };

new Function('document', 'window', 'requestAnimationFrame', block)(document, window, raf);

const fire = (type, x, y) => (handlers[type] || []).forEach((fn) => fn({ clientX: x, clientY: y }));
const angles = () => {
  const m = /rotateX\((-?[\d.]+)deg\) rotateY\((-?[\d.]+)deg\)/.exec(style.transform);
  return m ? { x: Number(m[1]), y: Number(m[2]) } : null;
};

fire('pointermove', 590, 10);
flush();
const corner = angles();
ok('top-right corner tilts the window', !!corner && Math.abs(corner.x) > 3 && Math.abs(corner.y) > 4,
  corner ? `rotateX ${corner.x}° rotateY ${corner.y}°` : 'no transform');

fire('pointermove', 10, 390);
flush();
const opposite = angles();
ok('bottom-left tilts the other way', !!opposite && Math.sign(opposite.x) === -Math.sign(corner.x)
  && Math.sign(opposite.y) === -Math.sign(corner.y),
  opposite ? `rotateX ${opposite.x}° rotateY ${opposite.y}°` : 'no transform');

fire('pointerleave', 0, 0);
flush();
const rest = angles();
ok('returns flat when the pointer leaves', !!rest && rest.x === 0 && rest.y === 0,
  rest ? `rotateX ${rest.x}° rotateY ${rest.y}°` : 'no transform');

ok('the glare tracks the pointer', style.props['--gx'] !== undefined && style.props['--gy'] !== undefined);

/* ── the recording ──────────────────────────────────────────────────────── */

ok('the video starts unmuted and falls back', /film\.muted = false/.test(siteJs) && /NotAllowedError/.test(siteJs));
ok('the video has no play control', !/filmToggle/.test(siteJs));

/* ── the motion layer's guard ───────────────────────────────────────────── */

const motionJs = fs.readFileSync(path.join(root, 'public/js/motion.js'), 'utf8');
ok('motion.js bails out without a library', /if \(still \|\| !M \|\| !gsap \|\| !ScrollTrigger\)/.test(motionJs));
ok('motion.js releases the hero on that path', /root\.classList\.add\('hero-ready'\)/.test(motionJs));
ok('no CDN dependency remains', !/unpkg\.com|cdn\.jsdelivr/.test(fs.readFileSync(path.join(root, 'public/index.html'), 'utf8')));

console.log(failed ? `\n${failed} failed` : '\nall passed');
process.exit(failed ? 1 : 0);
