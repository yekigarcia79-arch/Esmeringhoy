/* Public site behaviour. Deliberately small: a nav that reacts to scroll, a
   reveal-on-scroll pass, and — on the download page — one request that keeps
   the build details honest as releases move. */

(() => {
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

  const reveals = document.querySelectorAll('[data-reveal]');
  if (reveals.length) {
    if ('IntersectionObserver' in window) {
      const io = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          entry.target.classList.add('in');
          io.unobserve(entry.target);
        }
      }, { rootMargin: '0px 0px -6% 0px', threshold: 0.06 });
      reveals.forEach((el) => io.observe(el));
    } else {
      reveals.forEach((el) => el.classList.add('in'));
    }
  }

  // The recording carries its own audio, so it wants to start unmuted. Chrome
  // and Edge refuse that until the visitor has touched the page, so the first
  // attempt is with sound; the fallback is a silent autoplay that goes loud on
  // the first scroll, tap or key press. There is no control on the frame — a
  // click gives the sound back, and the next one pauses.
  const film = document.getElementById('film');
  if (film) {
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let unlockQueued = false;

    const startWithSound = () => {
      film.muted = false;
      const attempt = film.play();
      if (!attempt) return;
      attempt.catch(() => {
        film.muted = true;
        film.play().catch(() => {});
        if (unlockQueued) return;
        unlockQueued = true;
        const unmute = () => { film.muted = false; };
        ['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach((type) =>
          window.addEventListener(type, unmute, { once: true, passive: true }));
      });
    };

    if (!still) {
      if ('IntersectionObserver' in window) {
        const io = new IntersectionObserver((entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) startWithSound();
            else film.pause();
          }
        }, { threshold: 0.3 });
        io.observe(film);
      } else {
        startWithSound();
      }
    }

    film.addEventListener('click', () => {
      if (film.muted) { film.muted = false; return; }
      if (film.paused) film.play().catch(() => {});
      else film.pause();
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
