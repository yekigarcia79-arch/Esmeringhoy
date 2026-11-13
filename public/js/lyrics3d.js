/* Esmeringhoy — the lyrics view, as an object.
 *
 * The lyrics mockup is rebuilt as a real scene: an extruded slab with a
 * floating cover, engraved transport, and a lyric wall where the current
 * line steps forward out of the panel whenever playback moves on. Textures
 * are drawn with canvas 2D from the page's own fonts; the only image is the
 * project's portrait. three.js is vendored, so nothing is fetched remotely.
 *
 * It renders only while the section is on screen and the tab is visible,
 * falls back to the DOM mockup if WebGL is unavailable, and disposes itself
 * on pagehide. The loop is not gated on `prefers-reduced-motion`: this is
 * the product shot and it keeps moving. */

import * as THREE from '../vendor/three.module.min.js';

const host = document.querySelector('.lyr');
const canvas = host ? host.querySelector('.lyr-canvas') : null;

if (host && canvas) {
  const fine = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      powerPreference: 'high-performance',
    });
  } catch {
    renderer = null;
  }

  if (renderer) {
    /* ── panel geometry ───────────────────────────────────────────────── */

    const PANEL_W = 7.1;
    const PANEL_H = 4.5;
    const THICK = 0.16;
    const CORNER = 0.34;

    const rounded = (w, h, r) => {
      const s = new THREE.Shape();
      s.moveTo(-w / 2 + r, -h / 2);
      s.lineTo(w / 2 - r, -h / 2);
      s.quadraticCurveTo(w / 2, -h / 2, w / 2, -h / 2 + r);
      s.lineTo(w / 2, h / 2 - r);
      s.quadraticCurveTo(w / 2, h / 2, w / 2 - r, h / 2);
      s.lineTo(-w / 2 + r, h / 2);
      s.quadraticCurveTo(-w / 2, h / 2, -w / 2, h / 2 - r);
      s.lineTo(-w / 2, -h / 2 + r);
      s.quadraticCurveTo(-w / 2, -h / 2, -w / 2 + r, -h / 2);
      return s;
    };

    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(32, 1, 0.1, 60);

    scene.add(new THREE.HemisphereLight(0xffffff, 0x0a0a0a, 0.9));

    const key = new THREE.DirectionalLight(0xffffff, 1.6);
    key.position.set(4, 6, 7);
    scene.add(key);

    const rim = new THREE.DirectionalLight(0xffffff, 1.4);
    rim.position.set(-6, 2, -4);
    scene.add(rim);

    const low = new THREE.DirectionalLight(0xffffff, 0.35);
    low.position.set(0, -4, 5);
    scene.add(low);

    const rig = new THREE.Group();
    scene.add(rig);

    const slabGeo = new THREE.ExtrudeGeometry(rounded(PANEL_W, PANEL_H, CORNER), {
      depth: THICK,
      bevelEnabled: true,
      bevelThickness: 0.02,
      bevelSize: 0.02,
      bevelSegments: 3,
      curveSegments: 24,
    });
    slabGeo.computeBoundingBox();
    /* The bevel reaches past `depth`; seat the front-most point at z = 0 so
       every drawn layer (face, lyrics, cover) stacks in front of the slab. */
    slabGeo.translate(0, 0, -slabGeo.boundingBox.max.z);

    const slab = new THREE.Mesh(
      slabGeo,
      new THREE.MeshStandardMaterial({ color: 0x0b0b0b, roughness: 0.55, metalness: 0.3 }),
    );
    rig.add(slab);

    const maxAniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());

    /* ── face: the panel's own texture ────────────────────────────────── */

    const S = 216;
    const FW = Math.round(PANEL_W * S);
    const FH = Math.round(PANEL_H * S);

    const faceCanvas = document.createElement('canvas');
    faceCanvas.width = FW;
    faceCanvas.height = FH;
    const faceCtx = faceCanvas.getContext('2d');
    const faceTex = new THREE.CanvasTexture(faceCanvas);
    faceTex.colorSpace = THREE.SRGBColorSpace;
    faceTex.anisotropy = maxAniso;

    const roundPath = (ctx, x, y, w, h, r) => {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.arcTo(x + w, y, x + w, y + h, r);
      ctx.arcTo(x + w, y + h, x, y + h, r);
      ctx.arcTo(x, y + h, x, y, r);
      ctx.arcTo(x, y, x + w, y, r);
      ctx.closePath();
    };

    const fx = (x) => (x + PANEL_W / 2) * S;
    const fy = (y) => (PANEL_H / 2 - y) * S;

    const ART_C = [-2.215, 0.906];
    const ART_SIZE = 2.22;
    const TRACK_X0 = -3.09;
    const TRACK_X1 = -1.09;
    const TRACK_Y = -1.1;

    const clock = (sec) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;

    let portrait = null;

    const drawFace = () => {
      const c = faceCtx;
      c.clearRect(0, 0, FW, FH);
      c.save();
      roundPath(c, 0, 0, FW, FH, CORNER * S - 2);
      c.clip();

      const base = c.createLinearGradient(0, 0, 0, FH);
      base.addColorStop(0, '#0c0c0c');
      base.addColorStop(0.52, '#0a0a0a');
      base.addColorStop(1, '#070707');
      c.fillStyle = base;
      c.fillRect(0, 0, FW, FH);

      /* The artwork, blown up behind everything at a whisper — the room
         takes the cover, as the copy says. */
      if (portrait && portrait.complete && portrait.naturalWidth) {
        const iw = portrait.naturalWidth;
        const ih = portrait.naturalHeight;
        const cover = Math.max(FW / iw, FH / ih);
        const dw = iw * cover;
        const dh = ih * cover;
        c.globalAlpha = 0.055;
        c.drawImage(portrait, (FW - dw) / 2, (FH - dh) / 2, dw, dh);
        c.globalAlpha = 1;

        const veil = c.createLinearGradient(0, 0, 0, FH);
        veil.addColorStop(0, 'rgba(9,9,9,0.25)');
        veil.addColorStop(0.6, 'rgba(8,8,8,0.8)');
        veil.addColorStop(1, 'rgba(8,8,8,0.96)');
        c.fillStyle = veil;
        c.fillRect(0, 0, FW, FH);
      }

      /* A soft pool of shadow where the floating cover hangs. */
      const as = ART_SIZE * S;
      const ax = fx(ART_C[0]) - as / 2;
      const ay = fy(ART_C[1]) - as / 2;
      c.save();
      c.shadowColor = 'rgba(0,0,0,0.6)';
      c.shadowBlur = 44;
      c.shadowOffsetY = 26;
      c.fillStyle = 'rgba(9,9,9,0.92)';
      roundPath(c, ax + 8, ay + 10, as - 16, as - 16, 0.1 * S);
      c.fill();
      c.restore();

      c.textAlign = 'left';
      c.fillStyle = 'rgba(244,244,242,0.96)';
      c.font = `500 ${Math.round(0.145 * S)}px Inter, system-ui, sans-serif`;
      c.fillText('The Cure', fx(-3.09), fy(-0.6));

      c.fillStyle = 'rgba(244,244,240,0.42)';
      c.font = `400 ${Math.round(0.105 * S)}px Inter, system-ui, sans-serif`;
      c.fillText('Olivia Rodrigo', fx(-3.09), fy(-0.83));

      c.fillStyle = 'rgba(244,244,240,0.4)';
      c.font = `400 ${Math.round(0.095 * S)}px "JetBrains Mono", ui-monospace, monospace`;
      c.fillText(clock(songTime), fx(TRACK_X0), fy(-1.34));
      c.textAlign = 'right';
      c.fillText('4:05', fx(TRACK_X1), fy(-1.34));
      c.textAlign = 'left';

      c.restore();

      roundPath(c, 1, 1, FW - 2, FH - 2, CORNER * S - 1);
      c.strokeStyle = 'rgba(255,255,255,0.06)';
      c.lineWidth = 2;
      c.stroke();

      faceTex.needsUpdate = true;
    };

    const face = new THREE.Mesh(
      new THREE.PlaneGeometry(PANEL_W, PANEL_H),
      new THREE.MeshBasicMaterial({ map: faceTex, transparent: true, toneMapped: false }),
    );
    face.position.z = 0.004;
    rig.add(face);

    /* ── the cover, floating above the face ───────────────────────────── */

    const artCanvas = document.createElement('canvas');
    artCanvas.width = 640;
    artCanvas.height = 640;
    const artCtx = artCanvas.getContext('2d');
    const artTex = new THREE.CanvasTexture(artCanvas);
    artTex.colorSpace = THREE.SRGBColorSpace;
    artTex.anisotropy = maxAniso;

    const drawArt = () => {
      const c = artCtx;
      c.clearRect(0, 0, 640, 640);
      c.save();
      roundPath(c, 3, 3, 634, 634, 36);
      c.clip();
      c.fillStyle = '#131313';
      c.fillRect(0, 0, 640, 640);
      if (portrait && portrait.complete && portrait.naturalWidth) {
        const iw = portrait.naturalWidth;
        const ih = portrait.naturalHeight;
        const cover = Math.max(640 / iw, 640 / ih);
        const dw = iw * cover;
        const dh = ih * cover;
        c.drawImage(portrait, (640 - dw) / 2, (640 - dh) / 2, dw, dh);
      }
      c.restore();
      roundPath(c, 2, 2, 636, 636, 37);
      c.strokeStyle = 'rgba(255,255,255,0.16)';
      c.lineWidth = 3;
      c.stroke();
      artTex.needsUpdate = true;
    };

    const art = new THREE.Mesh(
      new THREE.PlaneGeometry(ART_SIZE, ART_SIZE),
      new THREE.MeshBasicMaterial({ map: artTex, transparent: true, toneMapped: false }),
    );
    art.position.set(ART_C[0], ART_C[1], 0.085);
    rig.add(art);

    /* ── the transport ────────────────────────────────────────────────── */

    const trackMat = new THREE.MeshBasicMaterial({ color: 0x2b2b2b, toneMapped: false });
    const track = new THREE.Mesh(new THREE.BoxGeometry(TRACK_X1 - TRACK_X0, 0.026, 0.014), trackMat);
    track.position.set((TRACK_X0 + TRACK_X1) / 2, TRACK_Y, 0.03);
    rig.add(track);

    const fill = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.026, 0.016),
      new THREE.MeshBasicMaterial({ color: 0xf2f2f0, toneMapped: false }),
    );
    fill.position.set(TRACK_X0, TRACK_Y, 0.034);
    rig.add(fill);

    const knob = new THREE.Mesh(
      new THREE.CylinderGeometry(0.055, 0.055, 0.03, 24),
      new THREE.MeshStandardMaterial({ color: 0xf4f4f2, roughness: 0.32, metalness: 0.1 }),
    );
    knob.rotation.x = Math.PI / 2;
    knob.position.set(TRACK_X0, TRACK_Y, 0.045);
    rig.add(knob);

    /* ── the lyric wall ───────────────────────────────────────────────── */

    const LINES = [
      'But my head is full of poison',
      'And my heart is full of doubt',
      'I got toxins in my bloodstream',
      'You tried hard to suck them out',
      'And it feels like medication',
      "And it's good for me I'm sure",
      "But it don't matter how your love feels anymore",
      "It'll never be the cure",
      "It'll never be the cure",
    ];

    const LYR_W = 4.05;
    const LYR_H = 4.1;
    const LYR_X0 = -0.75;
    const LYR_Y1 = 2.05;
    const LS = 250;
    const LPW = Math.round(LYR_W * LS);
    const LPH = Math.round(LYR_H * LS);

    const LYRIC_X = -0.4;
    const ROW_TOP = 1.72;
    const ROW_STEP = 0.41;
    const MAX_W = 3.55;
    const REST_PX = Math.round(0.185 * LS);
    const NOW_PX = Math.round(0.205 * LS);

    const lx = (x) => (x - LYR_X0) * LS;
    const ly = (y) => (LYR_Y1 - y) * LS;

    const makeLyricCanvas = () => {
      const el = document.createElement('canvas');
      el.width = LPW;
      el.height = LPH;
      const tex = new THREE.CanvasTexture(el);
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = maxAniso;
      return { el, ctx: el.getContext('2d'), tex };
    };

    const rest = makeLyricCanvas();
    const now = makeLyricCanvas();

    const restMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(LYR_W, LYR_H),
      new THREE.MeshBasicMaterial({ map: rest.tex, transparent: true, toneMapped: false, depthWrite: false }),
    );
    restMesh.position.set(LYR_X0 + LYR_W / 2, LYR_Y1 - LYR_H / 2, 0.012);
    rig.add(restMesh);

    const nowMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(LYR_W, LYR_H),
      new THREE.MeshBasicMaterial({ map: now.tex, transparent: true, toneMapped: false, depthWrite: false }),
    );
    nowMesh.position.set(LYR_X0 + LYR_W / 2, LYR_Y1 - LYR_H / 2, 0.05);
    rig.add(nowMesh);

    const SONG_LEN = 245;
    const SPEED = 4;
    const LINE_TIME = 6.8;

    let songTime = 72;
    let shownSecond = 72;
    let active = 4;
    let pulse = 0;
    let lineClock = 0;

    const wrapLine = (ctx, text, maxW) => {
      const words = text.split(' ');
      const rows = [];
      let row = '';
      for (const word of words) {
        const next = row ? `${row} ${word}` : word;
        if (row && ctx.measureText(next).width > maxW) {
          rows.push(row);
          row = word;
        } else {
          row = next;
        }
      }
      if (row) rows.push(row);
      return rows;
    };

    /* Row slots are measured at the active size so both textures agree on
       where every entry sits, wrapped lines included. Re-measured on each
       redraw, because font metrics change once Inter arrives. */
    const layoutRows = () => {
      const probe = now.ctx;
      probe.font = `500 ${NOW_PX}px Inter, system-ui, sans-serif`;
      const rows = LINES.map((line) => wrapLine(probe, line, MAX_W * LS));
      const start = [];
      let row = 0;
      for (const entry of rows) {
        start.push(row);
        row += entry.length;
      }
      return { rows, start };
    };

    const drawLyrics = () => {
      const { rows, start } = layoutRows();

      const c = rest.ctx;
      c.clearRect(0, 0, LPW, LPH);
      c.textAlign = 'left';
      c.font = `400 ${REST_PX}px Inter, system-ui, sans-serif`;
      for (let i = 0; i < LINES.length; i++) {
        if (i === active) continue;
        c.fillStyle = i < active ? 'rgba(244,244,240,0.2)' : 'rgba(244,244,240,0.46)';
        for (let r = 0; r < rows[i].length; r += 1) {
          const baseline = ROW_TOP - (start[i] + r) * ROW_STEP;
          c.fillText(rows[i][r], lx(LYRIC_X), ly(baseline));
        }
      }
      rest.tex.needsUpdate = true;

      const n = now.ctx;
      n.clearRect(0, 0, LPW, LPH);
      n.textAlign = 'left';
      n.font = `500 ${NOW_PX}px Inter, system-ui, sans-serif`;
      n.fillStyle = 'rgba(247,247,244,0.98)';
      for (let r = 0; r < rows[active].length; r += 1) {
        const baseline = ROW_TOP - (start[active] + r) * ROW_STEP;
        n.fillText(rows[active][r], lx(LYRIC_X), ly(baseline));
        if (r === 0) {
          const dashW = 0.16 * LS;
          const dashH = 0.014 * LS;
          n.fillStyle = 'rgba(247,247,244,0.9)';
          roundPath(n, lx(LYRIC_X - 0.26), ly(baseline) - 0.36 * NOW_PX, dashW, dashH, dashH / 2);
          n.fill();
          n.fillStyle = 'rgba(247,247,244,0.98)';
        }
      }
      now.tex.needsUpdate = true;
    };

    const artImageLoader = new Image();
    artImageLoader.decoding = 'async';
    portrait = artImageLoader;
    artImageLoader.onload = () => {
      drawArt();
      drawFace();
      if (!raf) renderer.render(scene, camera);
    };
    artImageLoader.src = '/img/logo.jpg';

    drawFace();
    drawArt();
    drawLyrics();

    /* ── sizing ───────────────────────────────────────────────────────── */

    let raf = 0;
    let inView = false;
    let disposed = false;

    const fit = () => {
      const w = host.clientWidth;
      const h = host.clientHeight;
      if (!w || !h) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;

      const margin = 1.16;
      const vFov = (camera.fov * Math.PI) / 180;
      const distH = (PANEL_H * margin) / (2 * Math.tan(vFov / 2));
      const distW = (PANEL_W * margin) / (2 * Math.tan(vFov / 2) * camera.aspect);
      const dist = Math.max(distH, distW);

      camera.position.set(0.42, 0.24, dist);
      camera.lookAt(0, 0, 0);
      camera.updateProjectionMatrix();
      if (!raf) renderer.render(scene, camera);
    };

    const ro = new ResizeObserver(fit);
    ro.observe(host);
    fit();

    /* ── interaction ──────────────────────────────────────────────────── */

    let tiltX = 0;
    let tiltY = 0;
    let scrollKick = 0;
    let lastScrollY = window.scrollY;

    if (fine) {
      host.addEventListener('pointermove', (event) => {
        const box = host.getBoundingClientRect();
        const px = ((event.clientX - box.left) / box.width) * 2 - 1;
        const py = ((event.clientY - box.top) / box.height) * 2 - 1;
        tiltY = Math.max(-1, Math.min(1, px)) * 0.1;
        tiltX = Math.max(-1, Math.min(1, py)) * 0.08;
      }, { passive: true });

      host.addEventListener('pointerleave', () => {
        tiltX = 0;
        tiltY = 0;
      });
    }

    window.addEventListener('scroll', () => {
      const delta = Math.abs(window.scrollY - lastScrollY);
      lastScrollY = window.scrollY;
      scrollKick = Math.min(5, scrollKick + delta * 0.004);
    }, { passive: true });

    /* ── loop, visibility ─────────────────────────────────────────────── */

    const clock3d = new THREE.Clock();

    const shouldRun = () => !document.hidden && inView;

    const setActive = (index) => {
      active = index;
      pulse = 1;
      drawLyrics();
      if (!raf) renderer.render(scene, camera);
    };

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(clock3d.getDelta(), 0.05);
      const t = clock3d.elapsedTime;

      songTime += dt * SPEED;
      if (songTime >= SONG_LEN) {
        songTime -= SONG_LEN;
        lineClock = 0;
        setActive(0);
        drawFace();
        shownSecond = Math.floor(songTime);
      }

      lineClock += dt;
      if (lineClock >= LINE_TIME) {
        lineClock -= LINE_TIME;
        setActive((active + 1) % LINES.length);
      }

      const second = Math.floor(songTime);
      if (second !== shownSecond) {
        shownSecond = second;
        drawFace();
      }

      const fraction = songTime / SONG_LEN;
      const trackW = TRACK_X1 - TRACK_X0;
      fill.scale.x = Math.max(0.0001, trackW * fraction);
      fill.position.x = TRACK_X0 + (trackW * fraction) / 2;
      knob.position.x = TRACK_X0 + trackW * fraction;

      pulse *= Math.exp(-dt * 3.4);

      rig.rotation.y = -0.15 + Math.sin(t * 0.26) * 0.05 + tiltY + scrollKick * 0.012;
      rig.rotation.x = -0.04 + Math.sin(t * 0.34 + 0.9) * 0.022 + tiltX + scrollKick * 0.007;
      rig.rotation.z = Math.sin(t * 0.21 + 0.4) * 0.012;
      rig.position.y = Math.sin(t * 0.55) * 0.05;

      art.position.z = 0.085 + Math.sin(t * 0.9 + 0.5) * 0.012 + pulse * 0.012;
      art.rotation.z = Math.sin(t * 0.6) * 0.004;

      nowMesh.position.z = 0.05 + pulse * 0.07;
      const pop = 1 + pulse * 0.018;
      nowMesh.scale.set(pop, pop, 1);

      scrollKick = Math.max(0, scrollKick - dt * 1.5);

      renderer.render(scene, camera);
    };

    const start = () => {
      if (raf || disposed || !shouldRun()) return;
      clock3d.getDelta();
      raf = requestAnimationFrame(loop);
    };

    const stop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    renderer.render(scene, camera);
    host.classList.add('is-live');

    if (document.fonts && document.fonts.ready) {
      document.fonts.ready.then(() => {
        if (disposed) return;
        drawFace();
        drawLyrics();
        if (!raf) renderer.render(scene, camera);
      });
    }

    let io = null;
    if ('IntersectionObserver' in window) {
      io = new IntersectionObserver((entries) => {
        inView = entries[entries.length - 1].isIntersecting;
        if (inView) start();
        else stop();
      }, { rootMargin: '180px 0px' });
      io.observe(host);
    } else {
      inView = true;
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop();
      else start();
    });

    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      stop();
      host.classList.remove('is-live');
    });

    start();

    /* ── teardown ─────────────────────────────────────────────────────── */

    window.addEventListener('pagehide', (event) => {
      if (event.persisted || disposed) return;
      disposed = true;
      stop();
      if (io) io.disconnect();
      ro.disconnect();
      slabGeo.dispose();
      slab.material.dispose();
      face.geometry.dispose();
      face.material.dispose();
      art.geometry.dispose();
      art.material.dispose();
      track.geometry.dispose();
      trackMat.dispose();
      fill.geometry.dispose();
      fill.material.dispose();
      knob.geometry.dispose();
      knob.material.dispose();
      restMesh.geometry.dispose();
      restMesh.material.dispose();
      nowMesh.geometry.dispose();
      nowMesh.material.dispose();
      faceTex.dispose();
      artTex.dispose();
      rest.tex.dispose();
      now.tex.dispose();
      renderer.dispose();
    });
  }
}
