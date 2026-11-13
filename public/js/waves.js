/* Esmeringhoy — the background sea.
 *
 * A single displaced plane under the whole page: four slow sine trains make
 * rolling dunes, lit from the upper left and faded into black with distance.
 * It is the only thing behind the content, it is fixed, and it is shaded on
 * the GPU — one draw call, no lights, no textures.
 *
 * It pauses with the tab, caps its pixel ratio, and leaves the flat black
 * page untouched if WebGL is unavailable. */

import * as THREE from '../vendor/three.module.min.js';

const canvas = document.querySelector('.wave-bg');

if (canvas) {
  let renderer;
  try {
    renderer = new THREE.WebGLRenderer({
      canvas,
      alpha: true,
      antialias: false,
      powerPreference: 'low-power',
    });
  } catch {
    renderer = null;
  }

  if (renderer) {
    renderer.setClearColor(0x000000, 0);

    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(52, 1, 0.1, 120);
    camera.position.set(0, 2.6, 7.4);

    const target = new THREE.Vector3(0, -1.2, -8);
    camera.lookAt(target);

    const uniforms = { uTime: { value: 0 } };

    const material = new THREE.ShaderMaterial({
      uniforms,
      transparent: true,
      depthWrite: false,
      toneMapped: false,
      vertexShader: /* glsl */ `
        uniform float uTime;
        varying float vH;
        varying float vDepth;
        varying vec2 vPlane;

        void main() {
          vec3 p = position;
          float t = uTime;
          float h = 0.0;
          h += 0.55 * sin(p.x * 0.16 + t * 0.14);
          h += 0.34 * sin(p.y * 0.21 - t * 0.10 + p.x * 0.05);
          h += 0.20 * sin((p.x - p.y) * 0.34 + t * 0.07);
          h += 0.10 * sin((p.x + p.y) * 0.65 - t * 0.18);
          p.z += h;

          vH = h;
          vPlane = position.xy;

          vec4 mv = modelViewMatrix * vec4(p, 1.0);
          vDepth = -mv.z;
          gl_Position = projectionMatrix * mv;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        varying float vH;
        varying float vDepth;
        varying vec2 vPlane;

        void main() {
          float t = uTime;

          /* Analytic slope of the same four trains, for a soft key light. */
          float dhdx =
              0.55 * 0.16 * cos(vPlane.x * 0.16 + t * 0.14)
            + 0.34 * 0.05 * cos(vPlane.y * 0.21 - t * 0.10 + vPlane.x * 0.05)
            + 0.20 * 0.34 * cos((vPlane.x - vPlane.y) * 0.34 + t * 0.07)
            + 0.10 * 0.65 * cos((vPlane.x + vPlane.y) * 0.65 - t * 0.18);

          float dhdy =
            - 0.34 * 0.21 * cos(vPlane.y * 0.21 - t * 0.10 + vPlane.x * 0.05)
            - 0.20 * 0.34 * cos((vPlane.x - vPlane.y) * 0.34 + t * 0.07)
            + 0.10 * 0.65 * cos((vPlane.x + vPlane.y) * 0.65 - t * 0.18);

          vec3 n = normalize(vec3(-dhdx, -dhdy, 1.0));
          vec3 lightDir = normalize(vec3(-0.35, 0.55, 0.76));
          float diff = clamp(dot(n, lightDir), 0.0, 1.0);

          float shade = 0.032 + pow(diff, 1.9) * 0.27;
          float crest = smoothstep(0.35, 1.0, vH) * 0.06;

          /* Course lines along the height field, thick enough to read as
             lines rather than hairlines. */
          float f = vH * 2.4;
          float w = max(fwidth(f), 0.001);
          float line = 1.0 - smoothstep(0.0, w * 6.0, abs(fract(f + 0.5) - 0.5));

          float fog = smoothstep(64.0, 10.0, vDepth);

          vec3 col = vec3(shade + crest) + line * 0.09;
          gl_FragColor = vec4(col, fog * 0.9);
        }
      `,
    });

    const geometry = new THREE.PlaneGeometry(90, 90, 160, 160);
    const sea = new THREE.Mesh(geometry, material);
    sea.rotation.x = -Math.PI / 2;
    sea.position.set(0, -2.2, -10);
    scene.add(sea);

    /* ── sizing ───────────────────────────────────────────────────────── */

    let raf = 0;
    let disposed = false;

    const resize = () => {
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (!w || !h) return;
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.5));
      renderer.setSize(w, h, false);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      if (!raf) renderer.render(scene, camera);
    };

    window.addEventListener('resize', resize);
    resize();

    /* ── loop ─────────────────────────────────────────────────────────── */

    const clock = new THREE.Clock();
    let time = 0;

    const loop = () => {
      raf = requestAnimationFrame(loop);
      const dt = Math.min(clock.getDelta(), 0.05);
      time += dt;
      uniforms.uTime.value = time;

      /* The camera leans a few centimetres over half a minute; the sea
         itself supplies the rest of the drift. */
      camera.position.x = Math.sin(time * 0.05) * 0.5;
      camera.position.y = 2.6 + Math.sin(time * 0.031 + 1.2) * 0.12;
      camera.lookAt(target);

      renderer.render(scene, camera);
    };

    const start = () => {
      if (raf || disposed || document.hidden) return;
      clock.getDelta();
      raf = requestAnimationFrame(loop);
    };

    const stop = () => {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };

    renderer.render(scene, camera);
    canvas.classList.add('is-live');

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) stop();
      else start();
    });

    window.addEventListener('pagehide', (event) => {
      if (event.persisted) return;
      stop();
      disposed = true;
      geometry.dispose();
      material.dispose();
      renderer.dispose();
    });

    start();
  }
}
