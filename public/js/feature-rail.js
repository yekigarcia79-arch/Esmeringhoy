/* Esmeringhoy — feature rail.
 *
 * The four cards sit on one wide strip. A mouse drags it sideways and the
 * strip keeps its momentum after release; on touch the browser keeps its own
 * scrolling, and the arrow keys work because the rail is focusable.
 *
 * Hovering a card tilts it under the pointer and lets it settle back on an
 * underdamped spring, so the box wobbles like jelly before it stills. The
 * OS-level `prefers-reduced-motion` preference is intentionally not
 * consulted: this page is a showreel and keeps its motion. */

(() => {
  const rail = document.querySelector('[data-feature-rail]');
  if (!rail) return;

  const cards = [...rail.querySelectorAll('.feature')];
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)');

  /* ── drag ──────────────────────────────────────────────────────────────── */

  let dragging = false;
  let startX = 0;
  let startScroll = 0;
  let lastX = 0;
  let lastT = 0;
  let velocity = 0;
  let moved = 0;
  let fling = 0;

  const stopFling = () => {
    if (fling) cancelAnimationFrame(fling);
    fling = 0;
  };

  rail.addEventListener('pointerdown', (event) => {
    if (!fine.matches || event.pointerType !== 'mouse' || event.button !== 0) return;
    stopFling();
    dragging = true;
    moved = 0;
    velocity = 0;
    startX = lastX = event.clientX;
    lastT = event.timeStamp;
    startScroll = rail.scrollLeft;
    rail.classList.add('is-dragging');
    rail.setPointerCapture(event.pointerId);
    /* The strip is being moved, not a card: let every box straighten out. */
    states.forEach((state) => {
      state.rx.target = 0;
      state.ry.target = 0;
      state.lift.target = 0;
      state.zoom.target = 1;
    });
    wake();
    event.preventDefault();
  });

  rail.addEventListener('pointermove', (event) => {
    if (!dragging) return;
    const dt = Math.max(event.timeStamp - lastT, 1);
    velocity = velocity * 0.8 + ((event.clientX - lastX) / dt) * 0.2;
    lastX = event.clientX;
    lastT = event.timeStamp;
    const dx = event.clientX - startX;
    moved = Math.max(moved, Math.abs(dx));
    rail.scrollLeft = startScroll - dx;
  });

  const endDrag = (event) => {
    if (!dragging) return;
    dragging = false;
    rail.classList.remove('is-dragging');
    if (rail.hasPointerCapture(event.pointerId)) rail.releasePointerCapture(event.pointerId);

    if (moved > 6 && Math.abs(velocity) > 0.05) {
      let v = Math.max(-4, Math.min(4, velocity));
      let prev = performance.now();
      const step = (now) => {
        const dt = Math.min(now - prev, 48);
        prev = now;
        rail.scrollLeft -= v * dt;
        v *= Math.exp(-dt / 150);
        fling = Math.abs(v) > 0.02 ? requestAnimationFrame(step) : 0;
      };
      fling = requestAnimationFrame(step);
    }
  };

  rail.addEventListener('pointerup', endDrag);
  rail.addEventListener('pointercancel', endDrag);
  rail.addEventListener('dragstart', (event) => event.preventDefault());

  /* ── jelly ─────────────────────────────────────────────────────────────── */

  const spring = (value) => ({ value, target: value, velocity: 0 });
  const states = cards.map(() => ({
    rx: spring(0),
    ry: spring(0),
    lift: spring(0),
    zoom: spring(1),
    applied: '',
  }));

  const TILT_STIFF = 160;
  const TILT_DAMP = 11.5;
  /* The zoom spring is softer than the tilt springs, so the squash keeps
     jiggling for a beat after the tilt has mostly settled. */
  const SQUASH_STIFF = 80;
  const SQUASH_DAMP = 5.5;

  let frame = 0;
  let last = 0;

  const step = (state, stiffness, damping, dt) => {
    const accel = stiffness * (state.target - state.value) - damping * state.velocity;
    state.velocity += accel * dt;
    state.value += state.velocity * dt;
    return Math.abs(state.velocity) > 0.002 || Math.abs(state.target - state.value) > 0.004;
  };

  const tick = (now) => {
    const dt = Math.min((now - last) / 1000, 1 / 24) || 1 / 60;
    last = now;
    let busy = false;

    cards.forEach((card, index) => {
      const state = states[index];
      const rx = step(state.rx, TILT_STIFF, TILT_DAMP, dt);
      const ry = step(state.ry, TILT_STIFF, TILT_DAMP, dt);
      const lift = step(state.lift, TILT_STIFF, TILT_DAMP, dt);
      const zoom = step(state.zoom, SQUASH_STIFF, SQUASH_DAMP, dt);
      busy = busy || rx || ry || lift || zoom;

      const keep = !dragging && card.matches(':hover');
      const transform = busy || keep
        ? `perspective(1100px) rotateX(${state.rx.value.toFixed(3)}deg) ` +
          `rotateY(${state.ry.value.toFixed(3)}deg) ` +
          `translate3d(0, ${state.lift.value.toFixed(2)}px, 0) ` +
          `scale(${state.zoom.value.toFixed(4)})`
        : '';

      if (transform !== state.applied) {
        card.style.transform = transform;
        state.applied = transform;
      }
    });

    frame = busy ? requestAnimationFrame(tick) : 0;
  };

  const wake = () => {
    if (frame) return;
    last = performance.now();
    frame = requestAnimationFrame(tick);
  };

  cards.forEach((card, index) => {
    const state = states[index];

    /* The motion layer tweens the cards in with an inline transform; leave
       that tween alone and wait for the next hover once it has let go. */
    const held = () => card.style.transform && !card.style.transform.startsWith('perspective(');

    card.addEventListener('pointerenter', (event) => {
      if (!fine.matches || event.pointerType !== 'mouse' || dragging || held()) return;
      state.lift.target = -5;
      state.zoom.target = 1.015;
      /* A small squash impulse on entry so the box answers the cursor at
         once instead of easing in like a plain hover. */
      state.zoom.velocity += 0.4;
      wake();
    });

    card.addEventListener('pointermove', (event) => {
      if (!fine.matches || event.pointerType !== 'mouse' || dragging || held()) return;
      const rect = card.getBoundingClientRect();
      const px = ((event.clientX - rect.left) / rect.width) * 2 - 1;
      const py = ((event.clientY - rect.top) / rect.height) * 2 - 1;
      state.ry.target = px * 5;
      state.rx.target = py * -3.5;
      wake();
    });

    card.addEventListener('pointerleave', () => {
      state.rx.target = 0;
      state.ry.target = 0;
      state.lift.target = 0;
      state.zoom.target = 1;
      wake();
    });
  });
})();
