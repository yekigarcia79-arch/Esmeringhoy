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

  // Never let an endpoint talk the page backwards. It caches its answer,
  // and a cached 1.0.0 once overwrote a page that already said 1.0.1.
  const newer = (a, b) => {
    const pa = String(a).split('.').map((n) => parseInt(n, 10) || 0);
    const pb = String(b).split('.').map((n) => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i += 1) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d > 0;
    }
    return false;
  };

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
        const shown = document.querySelector('[data-dl-version]');
        if (shown && info.version && !newer(info.version, shown.textContent.trim())) return;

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

  // Same contract for the Android APK: the newest published release in the
  // app repository is the source of truth, the markup carries the verified
  // fallback so the button works even when GitHub is unreachable.
  const androidLink = document.querySelector('[data-android-link]');
  if (androidLink) {
    fetch('/api/android-info', { headers: { accept: 'application/json' } })
      .then((res) => (res.ok ? res.json() : null))
      .catch(() => null)
      .then((info) => {
        if (!info || !info.url) return;
        const shown = document.querySelector('[data-android-version]');
        const current = shown ? shown.textContent.trim().replace(/^v/i, '') : '';
        if (shown && info.version && !newer(info.version, current)) return;

        androidLink.href = info.url;
        if (info.version) {
          document.querySelectorAll('[data-android-version]').forEach((node) => {
            node.textContent = `v${info.version}`;
          });
          const notes = document.querySelector('[data-android-notes]');
          if (notes) notes.href = `https://github.com/yekigarcia79-arch/Esmeringhoy-Mobile/releases/tag/v${info.version}`;
        }
        const size = Number(info.size);
        if (size > 0) {
          const label = `${(size / 1048576).toFixed(1)} MiB`;
          document.querySelectorAll('[data-android-size]').forEach((node) => {
            node.textContent = label;
          });
        }
      });
  }
})();
