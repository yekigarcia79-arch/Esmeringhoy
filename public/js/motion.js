/* Esmeringhoy — motion layer.
 *
 * Three libraries, three jobs, no overlap:
 *   Motion   — choreography: the hero on load, words landing one at a time.
 *   GSAP     — anything tied to scroll position: the progress rail, the drift
 *              on the artwork, the parallax under the hero window.
 *   Lenis    — the scroll itself, wired into GSAP's ticker so the two agree.
 * CSS (site.css) keeps every state change: hover, focus, active.
 *
 * Nothing here is required for the page to work. If a library fails to load,
 * or the visitor asked for less motion, everything is simply shown. */

(() => {
  const root = document.documentElement;

  const revealEverything = () => {
    root.classList.add('hero-ready');
    document.querySelectorAll('[data-reveal]').forEach((el) => el.classList.add('in'));
  };

  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const M = window.Motion;
  const gsap = window.gsap;
  const ScrollTrigger = window.ScrollTrigger;
  const Lenis = window.Lenis;

  if (still || !M || !gsap || !ScrollTrigger) {
    revealEverything();
    return;
  }

  gsap.registerPlugin(ScrollTrigger);

  /* ── scroll ─────────────────────────────────────────────────────────────
     Lenis takes the wheel, so the native smooth-scroll has to stand down —
     site.css does that the moment Lenis adds its class. Touch is left alone:
     a phone's own scrolling is better than anything we can emulate. */

  if (Lenis) {
    try {
      const lenis = new Lenis({
        duration: 1.05,
        smoothWheel: true,
        syncTouch: false,
      });

      lenis.on('scroll', ScrollTrigger.update);
      gsap.ticker.add((time) => lenis.raf(time * 1000));
      gsap.ticker.lagSmoothing(0);

      document.addEventListener('click', (event) => {
        const link = event.target.closest('a[href^="#"]');
        if (!link) return;
        const hash = link.getAttribute('href');
        if (!hash || hash === '#') return;
        const target = document.querySelector(hash);
        if (!target) return;
        event.preventDefault();
        lenis.scrollTo(target, { offset: -74 });
      });
    } catch {
      /* Lenis refused to start — native scrolling is still fine. */
    }
  }

  /* ── hero ───────────────────────────────────────────────────────────────
     The copy is hidden by CSS until `hero-ready` lands. site.js sets that
     class after 1.5s no matter what, so a slow CDN cannot leave the page
     blank; this just does it sooner and with movement. */

  const hero = document.querySelector('.hero-copy');
  if (hero && !root.classList.contains('hero-ready')) {
    M.animate(
      [...hero.children],
      { opacity: [0, 1], y: [26, 0] },
      { delay: M.stagger(0.07), duration: 0.9, ease: [0.16, 1, 0.3, 1] },
    );
    root.classList.add('hero-ready');
  }

  /* ── headings ───────────────────────────────────────────────────────────
     Each word gets its own clipping box so it can rise from under a mask.
     Split once, at load, then never touched again — re-splitting on resize
     would restart the animation for no reason. */

  document.querySelectorAll('[data-split]').forEach((heading) => {
    const words = heading.textContent.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return;

    heading.textContent = '';
    words.forEach((word, index) => {
      const box = document.createElement('span');
      box.className = 'w';
      const inner = document.createElement('span');
      inner.textContent = word;
      box.appendChild(inner);
      heading.appendChild(box);
      if (index < words.length - 1) heading.appendChild(document.createTextNode(' '));
    });

    const inners = [...heading.querySelectorAll('.w > span')];
    inners.forEach((el) => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(110%)';
    });

    const showNow = () => inners.forEach((el) => {
      el.style.opacity = '1';
      el.style.transform = 'none';
    });

    try {
      const stop = M.inView(
        heading,
        () => {
          M.animate(
            inners,
            { opacity: [0, 1], y: ['110%', '0%'] },
            { delay: M.stagger(0.045), duration: 0.8, ease: [0.16, 1, 0.3, 1] },
          );
          if (typeof stop === 'function') stop();
        },
        { amount: 0.35 },
      );
    } catch {
      // inView missing or refused: the words must not stay invisible.
      showNow();
    }
  });

  /* ── section furniture ──────────────────────────────────────────────────
     Eyebrow, lede and the point list arrive just behind their heading. These
     blocks no longer carry [data-reveal]; Motion owns them. */

  document.querySelectorAll('.section-head, .showcase-copy').forEach((block) => {
    const bits = [...block.children].filter(
      (el) => !el.matches('h2') && !el.matches('[data-split]'),
    );
    if (!bits.length) return;

    bits.forEach((el) => {
      el.style.opacity = '0';
      el.style.transform = 'translateY(16px)';
    });

    const showNow = () => bits.forEach((el) => {
      el.style.opacity = '1';
      el.style.transform = 'none';
    });

    try {
      const stop = M.inView(
        block,
        () => {
          M.animate(
            bits,
            { opacity: [0, 1], y: [16, 0] },
            { delay: M.stagger(0.07), duration: 0.75, ease: [0.16, 1, 0.3, 1] },
          );
          if (typeof stop === 'function') stop();
        },
        { amount: 0.25 },
      );
    } catch {
      showNow();
    }
  });

  /* ── scroll-linked (GSAP) ───────────────────────────────────────────────
     All three are transform-only and scrubbed, so they cost nothing per
     frame beyond a style write. */

  const rail = document.querySelector('.progress i');
  if (rail) {
    gsap.to(rail, {
      scaleX: 1,
      ease: 'none',
      scrollTrigger: { start: 0, end: 'max', scrub: 0.35 },
    });
  }

  const window_ = document.querySelector('.preview .win');
  if (window_) {
    gsap.to(window_, {
      y: -34,
      ease: 'none',
      scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true },
    });
  }

  const art = document.querySelector('.lyr-art');
  if (art) {
    gsap.to(art, {
      y: -22,
      ease: 'none',
      scrollTrigger: { trigger: '.showcase', start: 'top bottom', end: 'bottom top', scrub: true },
    });
  }

  /* ── housekeeping ───────────────────────────────────────────────────────
     Images change the page height, which invalidates every trigger start. */

  window.addEventListener('load', () => ScrollTrigger.refresh(), { once: true });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => ScrollTrigger.refresh());
  }
})();
