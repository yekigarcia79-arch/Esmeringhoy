/* Esmeringhoy — the Android phone.
 *
 * A black smartphone hovering over a soft shadow, its screen showing the real
 * Android app's home screen. The body is an extruded rounded slab with a
 * titanium frame and a glass front; the screen is a lit, clear-coated plane
 * that catches the room's light as the phone turns.
 *
 * Interaction: moving the pointer tilts it, dragging turns it (mouse or
 * touch), and it settles back into a three-quarter view. The scene renders
 * only while the section is on screen and the tab is visible, falls back to
 * the CSS phone if WebGL is unavailable, and disposes itself on pagehide.
 * The loop is not gated on `prefers-reduced-motion`: the phone is the product
 * shot and always turns. */

import * as THREE from '../vendor/three.module.min.js';

const stage = document.querySelector('[data-phone]');
const canvas = stage ? stage.querySelector('.phone-canvas') : null;

const fallback = () => {
  if (!stage) return;
  stage.classList.remove('is-live');
  stage.classList.add('is-fallback');
};

if (stage && canvas) {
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
    fallback();
    renderer = null;
  }

  if (renderer) {
    /* ── renderer + scene ─────────────────────────────────────────────── */

    renderer.setClearColor(0x000000, 0);
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 60);
    camera.position.set(0, 0.14, 8.7);
    camera.lookAt(0, 0, 0);

    /* A tiny procedural room for reflections: the metal frame and the glass
       need something to reflect or they read as flat plastic. Rendered once,
       then thrown away. */
    const pmrem = new THREE.PMREMGenerator(renderer);
    let envRT = null;
    try {
      const envScene = new THREE.Scene();
      const panelGeo = new THREE.PlaneGeometry(6, 10);
      const addPanel = (pos, rot, intensity) => {
        const mesh = new THREE.Mesh(panelGeo, new THREE.MeshBasicMaterial({
          color: new THREE.Color().setScalar(intensity),
          side: THREE.DoubleSide,
        }));
        mesh.position.set(...pos);
        mesh.rotation.set(...rot);
        envScene.add(mesh);
      };
      addPanel([0, 6, 0], [Math.PI / 2, 0, 0], 3.0);
      addPanel([5, 1.5, 4], [0, -Math.PI / 2.6, 0], 1.6);
      addPanel([-5, 2, -4], [0, Math.PI / 2.6, 0], 1.1);

      /* A narrow strip in front of the phone: the crisp vertical highlight
         that slides across the glass and the frame as the phone turns. */
      const strip = new THREE.Mesh(
        new THREE.PlaneGeometry(0.55, 9),
        new THREE.MeshBasicMaterial({
          color: new THREE.Color().setScalar(2.4),
          side: THREE.DoubleSide,
        }),
      );
      strip.position.set(2.5, 0.4, 5.6);
      strip.lookAt(0, 0, 0);
      envScene.add(strip);

      envRT = pmrem.fromScene(envScene, 0.04);
      scene.environment = envRT.texture;
      if ('environmentIntensity' in scene) scene.environmentIntensity = 0.9;

      envScene.traverse((obj) => {
        if (obj.isMesh) {
          obj.geometry.dispose();
          obj.material.dispose();
        }
      });
    } catch {
      /* No environment: the direct lights still carry the scene. */
    }
    pmrem.dispose();

    /* ── lights ───────────────────────────────────────────────────────── */

    scene.add(new THREE.HemisphereLight(0xffffff, 0x121214, 0.55));

    const key = new THREE.DirectionalLight(0xffffff, 2.4);
    key.position.set(4.2, 6.5, 6.0);
    scene.add(key);

    const rim = new THREE.DirectionalLight(0xffffff, 2.8);
    rim.position.set(-5.6, 3.0, -3.6);
    scene.add(rim);

    const fill = new THREE.DirectionalLight(0xffffff, 0.5);
    fill.position.set(-2, 1.2, 6);
    scene.add(fill);

    /* ── the phone ────────────────────────────────────────────────────── */

    const W = 2.0;
    const H = 4.16;
    const D = 0.17;
    const R = 0.44;
    const SCREEN_W = 1.85;
    const SCREEN_H = SCREEN_W / (720 / 1595);
    const SCREEN_R = 0.34;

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

    const phone = new THREE.Group();
    scene.add(phone);

    const glass = new THREE.MeshPhysicalMaterial({
      color: 0x08080a,
      roughness: 0.16,
      metalness: 0.4,
      clearcoat: 1,
      clearcoatRoughness: 0.08,
      envMapIntensity: 1.1,
    });
    const frame = new THREE.MeshStandardMaterial({
      color: 0x3b3b40,
      roughness: 0.3,
      metalness: 0.95,
      envMapIntensity: 1.25,
    });

    const bodyGeo = new THREE.ExtrudeGeometry(rounded(W, H, R), {
      depth: D - 0.04,
      bevelEnabled: true,
      bevelThickness: 0.02,
      bevelSize: 0.02,
      bevelSegments: 5,
      curveSegments: 28,
    });
    bodyGeo.translate(0, 0, -(D - 0.04) / 2);

    const body = new THREE.Mesh(bodyGeo, [glass, frame]);
    phone.add(body);

    /* The screen: the real app screenshot, clipped to the display's rounded
       corners and lit like a display rather than a sticker. */
    const screenCanvas = document.createElement('canvas');
    screenCanvas.width = 720;
    screenCanvas.height = 1595;
    const sg = screenCanvas.getContext('2d');

    const roundRect = (ctx, x, y, w, h, r) => {
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + w - r, y);
      ctx.arcTo(x + w, y, x + w, y + r, r);
      ctx.lineTo(x + w, y + h - r);
      ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
      ctx.lineTo(x + r, y + h);
      ctx.arcTo(x, y + h, x, y + h - r, r);
      ctx.lineTo(x, y + r);
      ctx.arcTo(x, y, x + r, y, r);
      ctx.closePath();
    };

    const drawScreen = (img) => {
      sg.clearRect(0, 0, 720, 1595);
      sg.save();
      roundRect(sg, 0, 0, 720, 1595, Math.round((SCREEN_R / SCREEN_W) * 720));
      sg.clip();
      sg.drawImage(img, 0, 0, 720, 1595);
      /* A faint diagonal sheen, so the display reads as glass even when the
         phone faces the camera straight on. */
      const sheen = sg.createLinearGradient(0, 0, 720, 980);
      sheen.addColorStop(0, 'rgba(255,255,255,0.09)');
      sheen.addColorStop(0.3, 'rgba(255,255,255,0.02)');
      sheen.addColorStop(0.52, 'rgba(255,255,255,0)');
      sg.fillStyle = sheen;
      sg.fillRect(0, 0, 720, 1595);
      sg.restore();
    };

    const screenTex = new THREE.CanvasTexture(screenCanvas);
    screenTex.colorSpace = THREE.SRGBColorSpace;
    screenTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());

    const screenMat = new THREE.MeshPhysicalMaterial({
      color: 0xffffff,
      map: screenTex,
      emissive: 0xffffff,
      emissiveMap: screenTex,
      emissiveIntensity: 0.82,
      roughness: 0.22,
      metalness: 0,
      clearcoat: 1,
      clearcoatRoughness: 0.1,
      envMapIntensity: 0.55,
      transparent: true,
    });

    const screen = new THREE.Mesh(new THREE.PlaneGeometry(SCREEN_W, SCREEN_H), screenMat);
    screen.position.z = D / 2 + 0.0015;
    phone.add(screen);

    /* Punch-hole camera, centred in the status bar. */
    const hole = new THREE.Mesh(
      new THREE.CircleGeometry(0.031, 32),
      new THREE.MeshBasicMaterial({ color: 0x020203 }),
    );
    hole.position.set(0, SCREEN_H / 2 - 0.085, D / 2 + 0.003);
    phone.add(hole);

    const glint = new THREE.Mesh(
      new THREE.CircleGeometry(0.011, 24),
      new THREE.MeshBasicMaterial({ color: 0x1a2233 }),
    );
    glint.position.set(-0.008, SCREEN_H / 2 - 0.079, D / 2 + 0.0035);
    phone.add(glint);

    /* Side buttons: power on the right, volume rocker on the left. */
    const buttonMat = new THREE.MeshStandardMaterial({
      color: 0x4a4a50,
      roughness: 0.26,
      metalness: 0.95,
      envMapIntensity: 1.3,
    });
    const power = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.46, 0.085), buttonMat);
    power.position.set(W / 2 + 0.006, 0.62, 0);
    phone.add(power);

    const volume = new THREE.Mesh(new THREE.BoxGeometry(0.036, 0.64, 0.085), buttonMat);
    volume.position.set(-W / 2 - 0.006, 0.78, 0);
    phone.add(volume);

    /* ── soft shadow ──────────────────────────────────────────────────────
       A studio softbox shadow, not a shadow map: one blurred blob behind and
       below the phone. Cheaper than a second render pass, and it stays soft
       at every size. */

    const shadowCanvas = document.createElement('canvas');
    shadowCanvas.width = 256;
    shadowCanvas.height = 256;
    const sh = shadowCanvas.getContext('2d');
    const blobGrad = sh.createRadialGradient(128, 128, 6, 128, 128, 128);
    blobGrad.addColorStop(0, 'rgba(0,0,0,0.72)');
    blobGrad.addColorStop(0.36, 'rgba(0,0,0,0.5)');
    blobGrad.addColorStop(0.68, 'rgba(0,0,0,0.16)');
    blobGrad.addColorStop(1, 'rgba(0,0,0,0)');
    sh.fillStyle = blobGrad;
    sh.fillRect(0, 0, 256, 256);

    const shadowTex = new THREE.CanvasTexture(shadowCanvas);
    const blob = new THREE.Mesh(
      new THREE.PlaneGeometry(3.6, 1.5),
      new THREE.MeshBasicMaterial({
        map: shadowTex,
        transparent: true,
        depthWrite: false,
        opacity: 1,
      }),
    );
    blob.position.set(0.05, -2.3, -0.55);
    scene.add(blob);

    /* ── sizing ───────────────────────────────────────────────────────── */

    let raf = 0;
    let inView = true;
    let disposed = false;

    const resize = () => {
      const w = stage.clientWidth;
      const h = stage.clientHeight;
      if (!w || !h) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      if (renderer.getPixelRatio() !== dpr) renderer.setPixelRatio(dpr);
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.position.z = 8.7 * Math.max(1, 0.8 / camera.aspect);
      camera.lookAt(0, 0, 0);
      camera.updateProjectionMatrix();
      if (!raf) renderer.render(scene, camera);
    };

    const ro = new ResizeObserver(resize);
    ro.observe(stage);
    resize();

    /* ── interaction ──────────────────────────────────────────────────── */

    const BASE_Y = -0.3;
    let hoverY = 0;
    let hoverX = 0;
    let targetHoverY = 0;
    let targetHoverX = 0;
    let dragY = 0;
    let dragX = 0;
    let dragVelY = 0;
    let dragging = false;
    let dragPointer = null;
    let lastX = 0;
    let lastY = 0;
    let introStart = 0;
    let intro = 0;

    if (fine) {
      stage.addEventListener('pointermove', (event) => {
        if (dragging) return;
        const box = stage.getBoundingClientRect();
        const px = ((event.clientX - box.left) / box.width) * 2 - 1;
        const py = ((event.clientY - box.top) / box.height) * 2 - 1;
        targetHoverY = Math.max(-1, Math.min(1, px)) * 0.38;
        targetHoverX = Math.max(-1, Math.min(1, py)) * 0.14;
      }, { passive: true });

      stage.addEventListener('pointerleave', () => {
        targetHoverY = 0;
        targetHoverX = 0;
      });
    }

    stage.addEventListener('pointerdown', (event) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      dragging = true;
      dragPointer = event.pointerId;
      lastX = event.clientX;
      lastY = event.clientY;
      dragVelY = 0;
      try { stage.setPointerCapture(event.pointerId); } catch { /* not capturable */ }
    });

    stage.addEventListener('pointermove', (event) => {
      if (!dragging || event.pointerId !== dragPointer) return;
      const dx = event.clientX - lastX;
      const dy = event.clientY - lastY;
      lastX = event.clientX;
      lastY = event.clientY;
      dragY = Math.max(-0.85, Math.min(0.85, dragY + dx * 0.0085));
      dragX = Math.max(-0.3, Math.min(0.3, dragX + dy * 0.004));
      dragVelY = dx * 0.0085;
    });

    const endDrag = (event) => {
      if (!dragging || (event && event.pointerId !== dragPointer)) return;
      dragging = false;
      dragPointer = null;
      if (event) {
        try { stage.releasePointerCapture(event.pointerId); } catch { /* already released */ }
      }
    };
    stage.addEventListener('pointerup', endDrag);
    stage.addEventListener('pointercancel', endDrag);

    /* ── loop, visibility ─────────────────────────────────────────────── */

    const clock = new THREE.Clock();
    const shouldRun = () => !document.hidden && inView;

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(clock.getDelta(), 0.05);
      const t = clock.elapsedTime;

      if (introStart && intro < 1) intro = Math.min(1, (performance.now() - introStart) / 1400);
      const settle = introStart ? 1 - Math.pow(1 - intro, 3) : 1;

      const ease = Math.min(1, dt * 5);
      hoverY += (targetHoverY - hoverY) * ease;
      hoverX += (targetHoverX - hoverX) * ease;

      if (!dragging) {
        dragVelY *= Math.exp(-dt * 5);
        dragY = Math.max(-0.85, Math.min(0.85, dragY + dragVelY * dt * 14));
      }

      const idleY = Math.sin(t * 0.33) * 0.07;
      const idleX = Math.sin(t * 0.27 + 1.2) * 0.022;
      const idleZ = Math.sin(t * 0.21 + 0.6) * 0.018;

      phone.rotation.y = BASE_Y + idleY + hoverY + dragY + (1 - settle) * -0.6;
      phone.rotation.x = 0.04 + idleX + hoverX + dragX;
      phone.rotation.z = idleZ;
      phone.position.y = Math.sin(t * 0.75) * 0.045 + (1 - settle) * -0.4;

      renderer.render(scene, camera);
    };

    const start = () => {
      if (raf || disposed || !shouldRun()) return;
      clock.getDelta();
      raf = requestAnimationFrame(loop);
    };

    const stop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    /* The screenshot arrives after the geometry, and only once the section is
       near the viewport: draw the first frame, then fade the canvas in over
       the CSS phone once the screen has its image. */
    let imgStarted = false;
    const loadScreen = () => {
      if (imgStarted) return;
      imgStarted = true;
      const img = new Image();
      img.decoding = 'async';
      img.onload = () => {
        if (disposed) return;
        drawScreen(img);
        screenTex.needsUpdate = true;
        renderer.render(scene, camera);
        stage.classList.add('is-live');
        start();
      };
      img.onerror = () => fallback();
      img.src = '/img/android-home.jpg';
    };

    let io = null;
    if ('IntersectionObserver' in window) {
      io = new IntersectionObserver((entries) => {
        inView = entries[entries.length - 1].isIntersecting;
        if (inView) {
          if (!introStart) introStart = performance.now();
          loadScreen();
          start();
        } else {
          stop();
        }
      }, { rootMargin: '160px 0px' });
      io.observe(stage);
    } else {
      loadScreen();
      start();
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop();
      else start();
    });

    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      stop();
      fallback();
    });

    /* ── teardown ─────────────────────────────────────────────────────── */

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      stop();
      if (io) io.disconnect();
      ro.disconnect();

      const textures = new Set([screenTex]);
      scene.traverse((obj) => {
        if (!obj.isMesh) return;
        obj.geometry.dispose();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const mat of mats) {
          if (!mat) continue;
          for (const key of ['map', 'bumpMap', 'normalMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'alphaMap']) {
            if (mat[key]) textures.add(mat[key]);
          }
          mat.dispose();
        }
      });
      textures.forEach((texture) => texture.dispose());
      if (envRT) envRT.dispose();
      renderer.dispose();
    };

    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) dispose();
    });
  }
}
