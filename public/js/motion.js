/* Esmeringhoy — homepage motion.
 *
 * GSAP and ScrollTrigger, both vendored in /vendor: no CDN, no second
 * animation library, no smooth-scroll hijack. Two jobs here:
 *
 *   choreography — the hero on load, headings rising out of their masks,
 *                  feature cards and panels landing as they enter;
 *   scroll links — the progress rail and two slow drifts.
 *
 * CSS keeps every hover, focus and press state. The only thing hidden by CSS
 * before this file runs is the hero (and site.js releases that on a timer
 * whether or not this file ever arrives). Everything else is hidden here, at
 * the moment this file starts, and revealed by its own trigger — or right
 * away when a missing library asks us to stand down. The OS-level
 * `prefers-reduced-motion` preference is intentionally not consulted: this
 * page is a showreel and keeps its motion. */

(() => {
  const root = document.documentElement;
  const gsap = window.gsap;
  const ScrollTrigger = window.ScrollTrigger;

  if (!gsap || !ScrollTrigger) {
    root.classList.add('hero-ready');
    return;
  }

  gsap.registerPlugin(ScrollTrigger);
  gsap.defaults({ ease: 'power3.out', duration: 0.9 });

  const all = (sel, ctx = document) => [...ctx.querySelectorAll(sel)];

  /* Split a heading into masked words. Runs once, never re-split on resize:
     the spans stay put and the trigger only ever plays them in. */
  const split = (heading) => {
    const words = heading.textContent.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [];

    heading.textContent = '';
    return words.map((word, index) => {
      const mask = document.createElement('span');
      mask.className = 'w';
      const inner = document.createElement('span');
      inner.textContent = word;
      mask.appendChild(inner);
      heading.appendChild(mask);
      if (index < words.length - 1) heading.appendChild(document.createTextNode(' '));
      return inner;
    });
  };

  /* ── hero ───────────────────────────────────────────────────────────────
     Everything below-the-fold uses triggers; the hero is on a timeline that
     starts immediately. Site.js already added `hero-ready` at 1.5 s as a
     safety net, so the copy cannot stay hidden if this script dies. */

  const title = document.querySelector('.home-title');
  const titleWords = title ? split(title) : [];
  const copyBits = all('.hero-copy > *').filter((el) => el !== title);
  const stageWrap = document.querySelector('.stage-wrap');
  const navBits = all('.nav > .brand, .nav-links');

  if (navBits.length) {
    gsap.set(navBits, { y: -10, opacity: 0 });
  }
  if (titleWords.length) {
    gsap.set(titleWords, { yPercent: 118 });
  }
  if (copyBits.length) {
    gsap.set(copyBits, { y: 16, opacity: 0 });
  }
  if (stageWrap) {
    gsap.set(stageWrap, { y: 26, scale: 0.965, opacity: 0 });
  }

  root.classList.add('hero-ready');

  const intro = gsap.timeline({ delay: 0.08 });
  if (navBits.length) {
    intro.to(navBits, { y: 0, opacity: 1, duration: 0.7, stagger: 0.09 }, 0);
  }
  if (titleWords.length) {
    intro.to(titleWords, { yPercent: 0, duration: 1.05, stagger: 0.055 }, 0.1);
  }
  if (copyBits.length) {
    intro.to(copyBits, { y: 0, opacity: 1, duration: 0.85, stagger: 0.075 }, 0.34);
  }
  if (stageWrap) {
    intro.to(stageWrap, { y: 0, scale: 1, opacity: 1, duration: 1.2 }, 0.26);
  }

  /* ── headings ───────────────────────────────────────────────────────────
     The hero's h1 was handled above; every other [data-split] waits for its
     own scroll position. */

  all('[data-split]').forEach((heading) => {
    if (heading === title) return;
    const words = split(heading);
    if (!words.length) return;

    gsap.set(words, { yPercent: 118 });
    ScrollTrigger.create({
      trigger: heading,
      start: 'top 84%',
      once: true,
      onEnter: () => gsap.to(words, { yPercent: 0, duration: 1.05, stagger: 0.06 }),
    });
  });

  /* ── supporting copy ────────────────────────────────────────────────────
     Eyebrow, lede, metadata rows, the point list and CTA rows follow their
     heading by a beat. The hero's copies were handled above and are excluded
     by scope: these selectors only match sections below it. */

  const fadeIn = (els, trigger) => {
    if (!els.length) return;
    gsap.set(els, { y: 26, opacity: 0 });
    ScrollTrigger.create({
      trigger,
      start: 'top 84%',
      once: true,
      onEnter: () => gsap.to(els, { y: 0, opacity: 1, duration: 0.95, stagger: 0.08 }),
    });
  };

  all('.section-head, .lyrics-copy, .android-copy, .download-card > div').forEach((block) => {
    fadeIn(all('.eyebrow, .lede, .head-meta, .points, .hero-actions, .dl-note', block), block);
  });

  /* ── feature cards ──────────────────────────────────────────────────────
     The grid enters as a group. Once a card has landed its inline transform
     is cleared, because home.css owns the hover lift. */

  const cards = all('.feature');
  if (cards.length) {
    gsap.set(cards, { y: 48, opacity: 0 });
    ScrollTrigger.batch(cards, {
      start: 'top 85%',
      once: true,
      onEnter: (batch) => gsap.to(batch, {
        y: 0,
        opacity: 1,
        duration: 1.05,
        stagger: 0.1,
        onComplete: () => gsap.set(batch, { clearProps: 'transform,opacity' }),
      }),
    });
  }

  /* ── panels ─────────────────────────────────────────────────────────────
     The recording's frame, the player notes, the lyrics panel, the download
     card. Same contract as the cards: hand the transform back to CSS. */

  all('[data-reveal]').forEach((el) => {
    gsap.set(el, { y: 44, opacity: 0 });
    ScrollTrigger.create({
      trigger: el,
      start: 'top 86%',
      once: true,
      onEnter: () => gsap.to(el, {
        y: 0,
        opacity: 1,
        duration: 1.1,
        onComplete: () => gsap.set(el, { clearProps: 'transform,opacity' }),
      }),
    });
  });

  /* ── scroll-linked ──────────────────────────────────────────────────────
     Transform only, scrubbed. The rail is the page's pulse; the two drifts
     give depth without moving anything you have to read. */

  const rail = document.querySelector('.progress i');
  if (rail) {
    gsap.to(rail, {
      scaleX: 1,
      ease: 'none',
      scrollTrigger: { start: 0, end: 'max', scrub: 0.25 },
    });
  }

  const stage = document.querySelector('.stage');
  if (stage) {
    gsap.to(stage, {
      yPercent: 10,
      ease: 'none',
      scrollTrigger: { trigger: '.home-hero', start: 'top top', end: 'bottom top', scrub: true },
    });
  }

  const art = document.querySelector('.lyr-art');
  if (art) {
    gsap.to(art, {
      y: -26,
      ease: 'none',
      scrollTrigger: { trigger: '.lyrics-section', start: 'top bottom', end: 'bottom top', scrub: true },
    });
  }

  /* ── magnetic buttons ───────────────────────────────────────────────────
     Pointer-only, a few pixels of lean. The transition-property for
     .is-magnetic is narrowed in home.css so this never fights a CSS
     transition on the same transform. */

  if (window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
    all('.is-magnetic').forEach((btn) => {
      const xTo = gsap.quickTo(btn, 'x', { duration: 0.5, ease: 'power3.out' });
      const yTo = gsap.quickTo(btn, 'y', { duration: 0.5, ease: 'power3.out' });

      btn.addEventListener('pointermove', (event) => {
        const box = btn.getBoundingClientRect();
        const dx = (event.clientX - (box.left + box.width / 2)) / box.width;
        const dy = (event.clientY - (box.top + box.height / 2)) / box.height;
        xTo(dx * 7);
        yTo(dy * 5);
      }, { passive: true });

      btn.addEventListener('pointerleave', () => {
        xTo(0);
        yTo(0);
      });
    });
  }

  /* ── housekeeping ───────────────────────────────────────────────────────
     Web fonts and the video change page height, which invalidates every
     trigger start. One refresh after each settles. */

  window.addEventListener('load', () => ScrollTrigger.refresh(), { once: true });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => ScrollTrigger.refresh());
  }
})();
