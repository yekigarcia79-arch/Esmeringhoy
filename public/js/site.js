/* Public site behaviour. Deliberately small: a nav that reacts to scroll, a
   reveal-on-scroll pass, and — on the download page — one request that keeps
   the build details honest as releases move. */

(() => {
  // The motion layer hides the hero until it is ready to animate it. If that
  // layer never arrives — a blocked CDN, an old browser — this puts the copy
  // back on screen regardless. It is the only reason the hero is ever hidden.
  window.setTimeout(() => document.documentElement.classList.add('hero-ready'), 1500);

  const nav = document.getElementById('nav');
  if (nav) {
    const onScroll = () => nav.classList.toggle('is-stuck', window.scrollY > 8);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
  }

  const toggle = document.getElementById('navToggle');
  const links = document.getElementById('navLinks');
  if (toggle && links) {
    toggle.addEventListener('click', () => {
      const open = links.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    links.addEventListener('click', (e) => {
      if (!e.target.closest('a')) return;
      links.classList.remove('open');
      toggle.setAttribute('aria-expanded', 'false');
    });
    window.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape' || !links.classList.contains('open')) return;
      links.classList.remove('open');
      toggle.setAttribute('aria-expanded', 'false');
      toggle.focus();
    });
  }

  /* The hero window leans towards the pointer — 7° across, 5° down, eased
     rather than snapped. Written here rather than in the motion layer so it
     still works when the animation libraries are absent, and skipped for
     touch and for reduced motion. */
  const preview = document.querySelector('.preview');
  const canLean = window.matchMedia('(hover: hover) and (pointer: fine)').matches
    && !window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  if (preview && canLean) {
    let frame = 0;
    let rx = 0;
    let ry = 0;
    let tx = 0;
    let ty = 0;

    const paint = () => {
      preview.style.transform =
        `perspective(1200px) rotateX(${rx.toFixed(2)}deg) rotateY(${ry.toFixed(2)}deg)`;
    };

    const glide = () => {
      rx += (tx - rx) * 0.14;
      ry += (ty - ry) * 0.14;
      paint();
      if (Math.abs(tx - rx) > 0.04 || Math.abs(ty - ry) > 0.04) {
        frame = requestAnimationFrame(glide);
      } else {
        rx = tx;
        ry = ty;
        paint();
        frame = 0;
      }
    };

    const wake = () => {
      if (!frame) frame = requestAnimationFrame(glide);
    };

    preview.addEventListener('pointermove', (event) => {
      const box = preview.getBoundingClientRect();
      const nx = (event.clientX - box.left) / box.width;
      const ny = (event.clientY - box.top) / box.height;
      ry = (nx - 0.5) * 14;
      rx = (0.5 - ny) * 10;
      preview.style.setProperty('--gx', `${nx * 100}%`);
      preview.style.setProperty('--gy', `${ny * 100}%`);
      wake();
    });

    preview.addEventListener('pointerleave', () => {
      tx = 0;
      ty = 0;
      wake();
    });
  }

  // The recording starts when it comes into view and stops when it leaves.
  //
  // Two things made the old version look dead. The observer needed 30% of a
  // 690px frame on screen, which a short window never reaches; and when the
  // browser refused the first play() because it had sound, the silent retry
  // was fired immediately, rejected as an interruption, and swallowed. This
  // one observes any overlap, and keeps retrying until the frame is actually
  // moving instead of trusting a single promise.
  const film = document.getElementById('film');
  if (film) {
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let wanted = false;
    let armed = false;

    const armUnmute = () => {
      if (armed) return;
      armed = true;
      const unmute = () => { film.muted = false; };
      ['pointerdown', 'keydown', 'touchstart', 'wheel', 'scroll'].forEach((type) =>
        window.addEventListener(type, unmute, { once: true, passive: true }));
    };

    const attempt = () => {
      if (!wanted) return;
      const started = film.play();
      if (!started || !started.catch) return;
      started.catch((err) => {
        if (err && err.name === 'NotAllowedError' && !film.muted) {
          // Sound before any interaction is refused: go silent, then try again
          // on the next tick rather than in the same rejected breath.
          film.muted = true;
          armUnmute();
          setTimeout(() => { if (wanted && film.paused) attempt(); }, 0);
        }
      });
    };

    const start = () => {
      wanted = true;
      attempt();
      // The first call can land while the header is still being parsed.
      setTimeout(() => { if (wanted && film.paused) attempt(); }, 400);
      setTimeout(() => { if (wanted && film.paused) attempt(); }, 1200);
    };

    const stop = () => {
      wanted = false;
      film.pause();
    };

    if (!still) {
      film.addEventListener('loadeddata', () => { if (wanted && film.paused) attempt(); });
      film.addEventListener('canplay', () => { if (wanted && film.paused) attempt(); });

      if ('IntersectionObserver' in window) {
        const io = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) start();
            else stop();
          }
        }, { threshold: 0, rootMargin: '0px 0px -10% 0px' });
        io.observe(film);
      } else {
        start();
      }
    }

    // One click is enough: sound back if it was silent, otherwise play/pause.
    film.addEventListener('click', () => {
      if (film.muted) film.muted = false;
      if (film.paused) start();
      else stop();
    });
  }

  // The release is the source of truth for version, size and URL. The markup
  // carries verified values so the page is complete without this request; it
  // only exists so a new tag does not need a code change.
  const dlLink = document.querySelector('[data-dl-link]');
  if (dlLink) {
    fetch('/api/download-info', { headers: { accept: 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((info) => {
        if (!info) return;
        if (info.url) dlLink.href = info.url;
        if (info.version) {
          document.querySelectorAll('[data-dl-version]').forEach((node) => {
            node.textContent = info.version;
          });
          const notes = document.querySelector('a[href*="/releases/tag/"]');
          if (notes) notes.href = `https://github.com/yekigarcia79-arch/Esmeringhoy-Exe/releases/tag/v${info.version}`;
        }
        const size = Number(info.size);
        if (size > 0) {
          const label = `${(size / 1048576).toFixed(2)} MiB`;
          document.querySelectorAll('[data-dl-size]').forEach((node) => {
            node.textContent = label;
          });
        }
      });
  }
})();
