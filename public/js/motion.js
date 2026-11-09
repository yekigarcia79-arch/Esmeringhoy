/* Esmeringhoy — motion layer.
 *
 * Everything here is vendored in /vendor: no CDN, no blocked request, no
 * silent fallback to a static page. Three libraries, three jobs:
 *
 *   Motion — choreography. The hero on load, words rising out of a mask,
 *            cards landing one after another, panels easing in.
 *   GSAP   — anything bound to scroll position: the progress rail, the hero
 *            window drifting away, the artwork easing against the lyrics.
 *   Lenis  — the scroll itself, pumped by GSAP's ticker so both agree.
 *
 * CSS (site.css) keeps every state change: hover, focus, active, and the
 * spotlight that follows the pointer across a card.
 *
 * Nothing is hidden by CSS. This file hides things at the moment it starts,
 * so a missing library or reduced motion leaves a readable page, never a
 * blank one. */

(() => {
  const root = document.documentElement;
  const M = window.Motion;
  const gsap = window.gsap;
  const ScrollTrigger = window.ScrollTrigger;
  const Lenis = window.Lenis;
  const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  /* No library, or the visitor asked for less: hand the page back untouched.
     Nothing was hidden by CSS, so there is nothing to undo — except the hero,
     which site.js releases on its own timer. */
  if (still || !M || !gsap || !ScrollTrigger) {
    root.classList.add('hero-ready');
    return;
  }

  gsap.registerPlugin(ScrollTrigger);

  const EASE = [0.16, 1, 0.3, 1];
  const hide = (el, distance) => {
    el.style.opacity = '0';
    el.style.transform = `translateY(${distance}px)`;
  };
  const show = (list) => list.forEach((el) => {
    el.style.opacity = '1';
    el.style.transform = 'none';
  });

  /* ── scroll ─────────────────────────────────────────────────────────────
     Lenis takes the wheel; touch is left to the device, whose scrolling is
     better than anything we can emulate. */

  if (Lenis) {
    try {
      const lenis = new Lenis({ duration: 1.05, smoothWheel: true, syncTouch: false });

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
      /* Lenis refused: native scrolling is still fine. */
    }
  }

  /* ── hero ───────────────────────────────────────────────────────────────
     The copy is held at zero opacity by CSS until `hero-ready`; the window
     scales up behind it. This is the first thing anyone sees, so it is the
     one place the timing is deliberately slow. */

  const hero = document.querySelector('.hero-copy');
  if (hero) {
    M.animate(
      [...hero.children],
      { opacity: [0, 1], y: [30, 0] },
      { delay: M.stagger(0.085), duration: 0.95, ease: EASE },
    );
  }

  const preview = document.querySelector('.preview');
  if (preview) {
    M.animate(
      preview,
      { opacity: [0, 1], y: [54, 0], scale: [0.955, 1] },
      { duration: 1.2, delay: 0.16, ease: EASE },
    );
  }

  root.classList.add('hero-ready');

  /* ── headings ───────────────────────────────────────────────────────────
     Split once, at load. Re-splitting on resize would restart the animation
     for no reason, so the spans stay put. */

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
      el.style.transform = 'translateY(115%)';
    });

    try {
      const stop = M.inView(
        heading,
        () => {
          M.animate(
            inners,
            { opacity: [0, 1], y: ['115%', '0%'] },
            { delay: M.stagger(0.05), duration: 0.85, ease: EASE },
          );
          if (typeof stop === 'function') stop();
        },
        { amount: 0.3 },
      );
    } catch {
      show(inners);
    }
  });

  /* ── section furniture ──────────────────────────────────────────────────
     Eyebrow, lede and the point list follow their heading by a beat. */

  document.querySelectorAll('.section-head, .showcase-copy').forEach((block) => {
    const bits = [...block.children].filter((el) => !el.matches('h2') && !el.matches('[data-split]'));
    if (!bits.length) return;

    bits.forEach((el) => hide(el, 18));

    try {
      const stop = M.inView(
        block,
        () => {
          M.animate(
            bits,
            { opacity: [0, 1], y: [18, 0] },
            { delay: M.stagger(0.075), duration: 0.8, ease: EASE },
          );
          if (typeof stop === 'function') stop();
        },
        { amount: 0.2 },
      );
    } catch {
      show(bits);
    }
  });

  /* ── cards and steps ────────────────────────────────────────────────────
     A grid lands as a group: the container is observed and the children are
     staggered by index. Observing each card on its own would fire them at
     four slightly different scroll positions and lose the rhythm. */

  const grouped = new Set();

  document.querySelectorAll('.cards, .steps').forEach((grid) => {
    const items = [...grid.children];
    if (!items.length) return;
    items.forEach((el) => { grouped.add(el); hide(el, 44); });

    try {
      const stop = M.inView(
        grid,
        () => {
          M.animate(
            items,
            { opacity: [0, 1], y: [44, 0] },
            { delay: M.stagger(0.095), duration: 0.9, ease: EASE },
          );
          if (typeof stop === 'function') stop();
        },
        { amount: 0.1 },
      );
    } catch {
      show(items);
    }
  });

  /* ── everything else that was marked ────────────────────────────────────
     Panels, the recording's frame, the closing block. */

  document.querySelectorAll('[data-reveal]').forEach((el) => {
    if (grouped.has(el)) return;
    hide(el, 34);

    try {
      const stop = M.inView(
        el,
        () => {
          M.animate(el, { opacity: [0, 1], y: [34, 0] }, { duration: 0.95, ease: EASE });
          if (typeof stop === 'function') stop();
        },
        { amount: 0.1 },
      );
    } catch {
      show([el]);
    }
  });

  /* ── scroll-linked ──────────────────────────────────────────────────────
     Transform only, scrubbed. The rail is the page's pulse; the two drifts
     give the layout depth without moving anything you have to read. */

  const rail = document.querySelector('.progress i');
  if (rail) {
    gsap.to(rail, {
      scaleX: 1,
      ease: 'none',
      scrollTrigger: { start: 0, end: 'max', scrub: 0.3 },
    });
  }

  const heroWindow = document.querySelector('.preview .win');
  if (heroWindow) {
    gsap.to(heroWindow, {
      y: -60,
      ease: 'none',
      scrollTrigger: { trigger: '.hero', start: 'top top', end: 'bottom top', scrub: true },
    });
  }

  const art = document.querySelector('.lyr-art');
  if (art) {
    gsap.to(art, {
      y: -34,
      ease: 'none',
      scrollTrigger: { trigger: '.showcase', start: 'top bottom', end: 'bottom top', scrub: true },
    });
  }

  /* ── pointer ────────────────────────────────────────────────────────────
     Two things that make the page feel handled rather than painted. Both are
     pointer-only, and both write one property per frame at most. */

  if (fine) {
    document.querySelectorAll('.card').forEach((card) => {
      let frame = 0;
      card.addEventListener('pointermove', (event) => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          const box = card.getBoundingClientRect();
          card.style.setProperty('--mx', `${event.clientX - box.left}px`);
          card.style.setProperty('--my', `${event.clientY - box.top}px`);
        });
      });
    });

    document.querySelectorAll('.btn-primary, .btn-ghost').forEach((btn) => {
      let frame = 0;
      btn.addEventListener('pointermove', (event) => {
        if (frame) return;
        frame = requestAnimationFrame(() => {
          frame = 0;
          const box = btn.getBoundingClientRect();
          const dx = (event.clientX - (box.left + box.width / 2)) / box.width;
          const dy = (event.clientY - (box.top + box.height / 2)) / box.height;
          btn.style.transform = `translate3d(${dx * 7}px, ${dy * 5}px, 0)`;
        });
      });
      btn.addEventListener('pointerleave', () => { btn.style.transform = ''; });
    });
  }

  /* ── housekeeping ───────────────────────────────────────────────────────
     Fonts and images change the page height, which invalidates every trigger
     start. One refresh after each. */

  window.addEventListener('load', () => ScrollTrigger.refresh(), { once: true });
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(() => ScrollTrigger.refresh());
  }
})();
