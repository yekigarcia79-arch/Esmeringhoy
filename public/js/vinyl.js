/* Esmeringhoy — the hero sculpture.
 *
 * A vinyl record hovering over a matte plinth, lit like an object on a shelf.
 * Everything is generated in code except the portrait label, which is the
 * project's own artwork; three.js itself is vendored in /vendor, so the page
 * makes no third-party request.
 *
 * The scene is deliberately cheap: one canvas, ~10 meshes, three lights, one
 * shadow map. It renders only while the hero is on screen and the tab is
 * visible, pauses entirely for `prefers-reduced-motion`, falls back to the
 * CSS record if WebGL is unavailable, and disposes itself on pagehide. */

import * as THREE from '../vendor/three.module.min.js';

const stage = document.querySelector('[data-stage]');
const canvas = stage ? stage.querySelector('.stage-canvas') : null;

const fallback = () => {
  if (!stage) return;
  stage.classList.remove('is-live');
  stage.classList.add('is-fallback');
};

if (stage && canvas) {
  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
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
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(30, 1, 0.1, 60);
    camera.position.set(0, 4.25, 9.8);
    camera.lookAt(0, -0.35, 0);

    /* A tiny procedural room for reflections: chrome needs something to
       reflect or it reads as black plastic. Rendered once, then thrown away. */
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
      addPanel([0, 6, 0], [Math.PI / 2, 0, 0], 3.2);
      addPanel([5, 1.5, 4], [0, -Math.PI / 2.6, 0], 1.5);
      addPanel([-5, 2, -4], [0, Math.PI / 2.6, 0], 1.1);

      envRT = pmrem.fromScene(envScene, 0.04);
      scene.environment = envRT.texture;
      if ('environmentIntensity' in scene) scene.environmentIntensity = 0.85;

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

    scene.add(new THREE.HemisphereLight(0xffffff, 0x141414, 0.6));

    const key = new THREE.DirectionalLight(0xffffff, 2.2);
    key.position.set(4.6, 7, 5.4);
    key.castShadow = true;
    key.shadow.mapSize.set(1024, 1024);
    key.shadow.camera.left = -3.6;
    key.shadow.camera.right = 3.6;
    key.shadow.camera.top = 3.6;
    key.shadow.camera.bottom = -3.6;
    key.shadow.camera.near = 1;
    key.shadow.camera.far = 18;
    key.shadow.bias = -0.0005;
    key.shadow.normalBias = 0.02;
    key.shadow.radius = 5;
    scene.add(key);

    const rim = new THREE.DirectionalLight(0xffffff, 2.2);
    rim.position.set(-5.6, 3.4, -4);
    scene.add(rim);

    const fill = new THREE.DirectionalLight(0xffffff, 0.55);
    fill.position.set(-2, 1.4, 6);
    scene.add(fill);

    /* ── the plinth ───────────────────────────────────────────────────────
       A machined slab, not a second disc: rounded rectangle, one chrome
       hairline, an inset top. Keeps the record the only circle in view. */

    const plinth = new THREE.Group();
    plinth.position.y = -0.78;
    scene.add(plinth);

    const baseMat = new THREE.MeshStandardMaterial({ color: 0x4a4a4c, roughness: 0.5, metalness: 0.28 });
    const inlayMat = new THREE.MeshStandardMaterial({ color: 0x232324, roughness: 0.36, metalness: 0.55 });
    const chrome = new THREE.MeshStandardMaterial({ color: 0xe2e2e2, roughness: 0.16, metalness: 0.95 });
    const steel = new THREE.MeshStandardMaterial({ color: 0xb9b9b9, roughness: 0.22, metalness: 0.9 });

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

    const slabGeo = new THREE.ExtrudeGeometry(rounded(4.2, 3.05, 0.24), {
      depth: 0.13,
      bevelEnabled: true,
      bevelThickness: 0.018,
      bevelSize: 0.018,
      bevelSegments: 3,
      curveSegments: 14,
    });
    slabGeo.rotateX(-Math.PI / 2);
    slabGeo.computeBoundingBox();
    const slabBox = slabGeo.boundingBox;
    slabGeo.translate(0, -(slabBox.min.y + slabBox.max.y) / 2, 0);

    const slab = new THREE.Mesh(slabGeo, baseMat);
    slab.castShadow = true;
    slab.receiveShadow = true;
    plinth.add(slab);

    const slabTop = slabBox.max.y - (slabBox.min.y + slabBox.max.y) / 2;

    const inlayGeo = new THREE.ExtrudeGeometry(rounded(3.86, 2.72, 0.2), {
      depth: 0.01,
      bevelEnabled: false,
      curveSegments: 14,
    });
    inlayGeo.rotateX(-Math.PI / 2);
    inlayGeo.computeBoundingBox();
    inlayGeo.translate(0, -inlayGeo.boundingBox.min.y, 0);

    const inlay = new THREE.Mesh(inlayGeo, inlayMat);
    inlay.position.y = slabTop + 0.001;
    inlay.receiveShadow = true;
    plinth.add(inlay);

    const hairline = new THREE.Mesh(new THREE.BoxGeometry(1.05, 0.008, 0.035), steel);
    hairline.position.set(0, slabTop + 0.018, 1.18);
    plinth.add(hairline);

    const spindle = new THREE.Mesh(new THREE.CylinderGeometry(0.02, 0.024, 0.95, 24), chrome);
    spindle.position.y = slabTop + 0.475;
    spindle.castShadow = true;
    plinth.add(spindle);

    /* ── the record ───────────────────────────────────────────────────── */

    const R = 1.72;

    const grooveCanvas = document.createElement('canvas');
    grooveCanvas.width = 1024;
    grooveCanvas.height = 1024;
    const g = grooveCanvas.getContext('2d');
    const c = 512;

    g.fillStyle = '#121212';
    g.fillRect(0, 0, 1024, 1024);

    const glow = g.createRadialGradient(352, 318, 40, c, c, 512);
    glow.addColorStop(0, 'rgba(255,255,255,0.18)');
    glow.addColorStop(0.42, 'rgba(255,255,255,0.045)');
    glow.addColorStop(1, 'rgba(0,0,0,0)');
    g.fillStyle = glow;
    g.fillRect(0, 0, 1024, 1024);

    let ring = 0;
    for (let r = 178; r < 505; r += 2.1) {
      const dark = 0.13 + (ring % 6) * 0.016;
      g.beginPath();
      g.arc(c, c, r, 0, Math.PI * 2);
      g.strokeStyle = `rgba(0,0,0,${dark})`;
      g.lineWidth = 1.2;
      g.stroke();

      g.beginPath();
      g.arc(c, c, r + 1, 0, Math.PI * 2);
      g.strokeStyle = `rgba(255,255,255,${0.05 + dark * 0.9})`;
      g.lineWidth = 1.2;
      g.stroke();
      ring += 1;
    }
    /* The lead-in and the run-out are smoother than the grooves. */
    g.beginPath();
    g.arc(c, c, 508, 0, Math.PI * 2);
    g.strokeStyle = 'rgba(255,255,255,0.14)';
    g.lineWidth = 3;
    g.stroke();

    const grooveTex = new THREE.CanvasTexture(grooveCanvas);
    grooveTex.colorSpace = THREE.SRGBColorSpace;
    grooveTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());

    const bumpTex = new THREE.CanvasTexture(grooveCanvas);
    bumpTex.colorSpace = THREE.NoColorSpace;
    bumpTex.anisotropy = grooveTex.anisotropy;

    const vinylSide = new THREE.MeshStandardMaterial({ color: 0x070707, roughness: 0.38, metalness: 0.35 });
    const vinylTop = new THREE.MeshStandardMaterial({
      map: grooveTex,
      bumpMap: bumpTex,
      bumpScale: 1.1,
      roughness: 0.34,
      metalness: 0.38,
    });
    const vinylBottom = new THREE.MeshStandardMaterial({ color: 0x070707, roughness: 0.6, metalness: 0.2 });

    const recordPivot = new THREE.Group();
    recordPivot.position.y = 0.3;
    scene.add(recordPivot);

    const spinner = new THREE.Group();
    recordPivot.add(spinner);

    const record = new THREE.Mesh(
      new THREE.CylinderGeometry(R, R, 0.075, 160, 1, false),
      [vinylSide, vinylTop, vinylBottom],
    );
    record.castShadow = true;
    spinner.add(record);

    const edge = new THREE.Mesh(new THREE.TorusGeometry(R, 0.009, 10, 160), steel);
    edge.rotation.x = Math.PI / 2;
    spinner.add(edge);

    const labelMat = new THREE.MeshStandardMaterial({ color: 0xbfbfbf, roughness: 0.78, metalness: 0 });
    const label = new THREE.Mesh(new THREE.CircleGeometry(0.56, 96), labelMat);
    label.rotation.x = -Math.PI / 2;
    label.position.y = 0.0405;
    spinner.add(label);

    const labelRing = new THREE.Mesh(new THREE.TorusGeometry(0.565, 0.007, 8, 128), steel);
    labelRing.rotation.x = Math.PI / 2;
    labelRing.position.y = 0.041;
    spinner.add(labelRing);

    /* The reflection band does not turn with the record — light stays put
       while the grooves move under it — so it is a separate, non-spinning
       ring above the vinyl, starting outside the label. */
    const sheenCanvas = document.createElement('canvas');
    sheenCanvas.width = 256;
    sheenCanvas.height = 256;
    const sh = sheenCanvas.getContext('2d');
    const band = sh.createLinearGradient(0, 0, 0, 256);
    band.addColorStop(0, 'rgba(255,255,255,0)');
    band.addColorStop(0.16, 'rgba(255,255,255,0.04)');
    band.addColorStop(0.25, 'rgba(255,255,255,0.30)');
    band.addColorStop(0.34, 'rgba(255,255,255,0.09)');
    band.addColorStop(0.52, 'rgba(255,255,255,0.025)');
    band.addColorStop(0.63, 'rgba(255,255,255,0.15)');
    band.addColorStop(0.76, 'rgba(255,255,255,0)');
    band.addColorStop(1, 'rgba(255,255,255,0)');
    sh.fillStyle = band;
    sh.fillRect(0, 0, 256, 256);

    const sheenTex = new THREE.CanvasTexture(sheenCanvas);
    sheenTex.colorSpace = THREE.SRGBColorSpace;
    const sheen = new THREE.Mesh(
      new THREE.RingGeometry(0.6, R * 0.995, 128),
      new THREE.MeshBasicMaterial({
        map: sheenTex,
        transparent: true,
        opacity: 0.85,
        depthWrite: false,
        blending: THREE.AdditiveBlending,
        toneMapped: false,
      }),
    );
    sheen.rotation.x = -Math.PI / 2;
    sheen.position.y = 0.046;
    recordPivot.add(sheen);

    const labelTex = new THREE.TextureLoader().load('/img/logo.jpg', (texture) => {
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = grooveTex.anisotropy;
      /* The artwork is a full 640px halftone frame; on a 12" label only the
         face survives, so the texture is cropped to it. */
      texture.repeat.set(0.7, 0.7);
      texture.offset.set(0.05, 0.22);
      labelMat.map = texture;
      labelMat.color.set(0xc9c9c9);
      labelMat.needsUpdate = true;
      /* With reduced motion there is no loop, and the still frame was drawn
         before this texture arrived. Draw it again now that it has. */
      if (!raf && !disposed) renderer.render(scene, camera);
    });

    /* ── shadow floor ─────────────────────────────────────────────────── */

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(24, 24),
      new THREE.ShadowMaterial({ color: 0x000000, opacity: 0.5 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.92;
    floor.receiveShadow = true;
    scene.add(floor);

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
      camera.updateProjectionMatrix();
      if (!raf) renderer.render(scene, camera);
    };

    const ro = new ResizeObserver(resize);
    ro.observe(stage);
    resize();

    /* ── interaction ──────────────────────────────────────────────────── */

    const BASE_SPIN = 0.85;
    const HOVER_SPIN = 2.4;
    let spin = BASE_SPIN;
    let spinNow = BASE_SPIN;
    let tiltX = 0;
    let tiltZ = 0;
    let scrollKick = 0;
    let lastScrollY = window.scrollY;

    if (!reduce && fine) {
      stage.addEventListener('pointermove', (event) => {
        const box = stage.getBoundingClientRect();
        const px = ((event.clientX - box.left) / box.width) * 2 - 1;
        const py = ((event.clientY - box.top) / box.height) * 2 - 1;
        tiltX = Math.max(-1, Math.min(1, py)) * 0.06;
        tiltZ = Math.max(-1, Math.min(1, px)) * -0.08;
      }, { passive: true });

      stage.addEventListener('pointerenter', () => { spin = HOVER_SPIN; });

      stage.addEventListener('pointerleave', () => {
        tiltX = 0;
        tiltZ = 0;
        spin = BASE_SPIN;
      });
    }

    /* Scrolling gives the record a decaying kick, so movement reads even when
       the pointer never touches the stage. */
    if (!reduce) {
      window.addEventListener('scroll', () => {
        const delta = Math.abs(window.scrollY - lastScrollY);
        lastScrollY = window.scrollY;
        scrollKick = Math.min(6, scrollKick + delta * 0.006);
      }, { passive: true });
    }

    /* ── loop, visibility, reduced motion ─────────────────────────────── */

    const clock = new THREE.Clock();

    const shouldRun = () => !reduce && !document.hidden && inView;

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(clock.getDelta(), 0.05);
      const t = clock.elapsedTime;

      spinNow += (spin - spinNow) * Math.min(1, dt * 2.5);
      spinner.rotation.y += (spinNow + scrollKick) * dt;
      scrollKick = Math.max(0, scrollKick - dt * 1.6);

      recordPivot.position.y = 0.3 + Math.sin(t * 0.7) * 0.04;

      const swayX = Math.sin(t * 0.42) * 0.05;
      const swayZ = Math.sin(t * 0.31 + 1.7) * 0.06;
      const ease = Math.min(1, dt * 5);
      recordPivot.rotation.x += (tiltX + swayX - recordPivot.rotation.x) * ease;
      recordPivot.rotation.z += (tiltZ + swayZ - recordPivot.rotation.z) * ease;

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

    /* First frame: the canvas fades in over the halo rather than popping. */
    renderer.render(scene, camera);
    stage.classList.add('is-live');

    let io = null;
    if ('IntersectionObserver' in window) {
      io = new IntersectionObserver((entries) => {
        inView = entries[entries.length - 1].isIntersecting;
        if (inView) start();
        else stop();
      }, { rootMargin: '160px 0px' });
      io.observe(stage);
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

    start();

    /* ── teardown ─────────────────────────────────────────────────────── */

    const dispose = () => {
      if (disposed) return;
      disposed = true;
      stop();
      if (io) io.disconnect();
      ro.disconnect();

      const textures = new Set();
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
      labelTex.dispose();
      grooveTex.dispose();
      bumpTex.dispose();
      if (envRT) envRT.dispose();
      renderer.dispose();
    };

    window.addEventListener('pagehide', (event) => {
      if (!event.persisted) dispose();
    });
  }
}
