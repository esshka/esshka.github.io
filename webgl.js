/*
  /Users/esshka/hireme/webgl.js
  Background scene: a live order-book terrain. Quality tiers, camera framing,
  the cursor probe, the page API (setSceneAccent, pauseWebGL, resumeWebGL,
  webglStats) and the frame loop. The market itself runs in market-sim.js.
  RELEVANT FILES: market-sim.js, terrain-shaders.js, camera.js, bloom.js, gl-util.js, shaders.js, ui.js
*/

import { createBloom } from './bloom.js';
import { createCamera, groundHit } from './camera.js';
import { createProgram, makeTexture, uniformLocations } from './gl-util.js';
import {
  HISTORY, LEVELS, MAX_PULSES, MODES, PULSE_LIFE, TICK_HZ, createMarket, headTick, midAt, prewarm, stepMarket,
} from './market-sim.js';
import { EXPOSURE } from './shaders.js';
import { TERRAIN_UNIFORMS, terrainShaders } from './terrain-shaders.js';

const QUALITY_ORDER = ['low', 'medium', 'high'];
// Fragment-bound: backing-store scale is the main lever; the mesh is cheap.
const QUALITY_PROFILES = {
  high: { resScale: 1.0, mesh: [256, 192], bloomLevels: 6 },
  medium: { resScale: 0.75, mesh: [192, 144], bloomLevels: 5 },
  low: { resScale: 0.55, mesh: [128, 96], bloomLevels: 4 },
};

const REDUCED_MOTION = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const MOTION_SCALE = REDUCED_MOTION ? 0.4 : 1.0;

const WORLD = [12, 26]; // price half-width, history length (world units)
const HEIGHT = 1.25;
const AGE_SPAN = HISTORY - 3; // the head lags one tick and the oldest row is half overwritten
const SCROLL_SPEED = (WORLD[1] / AGE_SPAN) * TICK_HZ;
const GLIDE_SPEED = SCROLL_SPEED * 2.2;
const RING_SPEED = 1.6;
const FADE_IN_SECONDS = 1.6;
const PROBE_IDLE_MS = 1500;
const MARKET_SEED = 1337;

const BG_DISPLAY = [0x07, 0x09, 0x0d].map((c) => c / 255);
// The bloom path tone-maps the clear colour too, so it clears with #07090d run backwards through the tone map.
const BG = BG_DISPLAY.map((c) => -Math.log(1 - c) / EXPOSURE);
const BID_DEFAULT = [0.18, 0.89, 0.7];
const ASK_DEFAULT = [1.0, 0.56, 0.36];

const TEX_UNIT = { book: 0, spine: 1 };

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
const gridToWorldX = (gx) => (gx - 0.5) * 2 * WORLD[0];
const isRgb = (c) => Array.isArray(c) && c.length === 3 && c.every(Number.isFinite);

function pickInitialQuality() {
  const maxDim = Math.max(window.innerWidth, window.innerHeight);
  const dpr = window.devicePixelRatio || 1;
  const coarsePointer = window.matchMedia('(pointer: coarse)').matches || (navigator.maxTouchPoints || 0) > 0;

  if (maxDim < 900 || dpr > 2 || coarsePointer) return 'low';
  if (dpr >= 1.5) return 'medium';
  return 'high';
}

// Landscape: the spine's vanishing point sits right of the hero copy and the
// spine runs in from the lower right. Portrait: centred, horizon higher.
function frameCamera(w, h, view) {
  const aspect = w / h;
  const landscape = aspect >= 1;
  const tanHalfV = landscape ? 0.4 : Math.max(0.4, 0.3 / aspect);
  const horizonNdc = landscape ? 0.34 : 0.1;
  const m = MOTION_SCALE;
  return createCamera({
    eye: [
      view.spineX + (landscape ? -1.0 : -0.4) - view.mouseX * 0.5 * m + Math.sin(view.time * 0.07) * 0.3 * m,
      1.75 - view.mouseY * 0.1 * m,
      // Just behind the front edge, so new rows enter from below the frame.
      landscape ? 1.0 : 0.5,
    ],
    yaw: view.mouseX * 0.05 * m,
    pitch: Math.atan(horizonNdc * tanHalfV) + view.mouseY * 0.015 * m,
    tanHalfV,
    aspect,
    shiftX: landscape ? 0.28 : 0,
  });
}

function buildGrid(nx, nz) {
  const verts = new Float32Array(nx * nz * 2);
  for (let j = 0; j < nz; j += 1) {
    // Rows bunch toward the camera, where a row covers the most pixels.
    const age = (j / (nz - 1)) ** 1.4;
    for (let i = 0; i < nx; i += 1) {
      verts[(j * nx + i) * 2] = i / (nx - 1);
      verts[(j * nx + i) * 2 + 1] = age;
    }
  }
  const indices = new Uint32Array((nx - 1) * (nz - 1) * 6);
  let k = 0;
  for (let j = 0; j < nz - 1; j += 1) {
    for (let i = 0; i < nx - 1; i += 1) {
      const a = j * nx + i;
      indices.set([a, a + 1, a + nx, a + 1, a + nx + 1, a + nx], k);
      k += 6;
    }
  }
  return { verts, indices };
}

function createScene(gl, sim, directOutput, meshSize) {
  const { vs, fs } = terrainShaders(directOutput);
  const program = createProgram(gl, vs, fs);
  if (!program) return null;

  gl.useProgram(program);
  const u = uniformLocations(gl, program, TERRAIN_UNIFORMS);

  // Time runs along T, so REPEAT on T turns both textures into ring buffers.
  const texOpts = { internalFormat: gl.RGBA16F, format: gl.RGBA, type: gl.FLOAT, wrapT: gl.REPEAT };
  const bookTex = makeTexture(gl, { ...texOpts, unit: TEX_UNIT.book, width: LEVELS, height: HISTORY, data: sim.book });
  const spineTex = makeTexture(gl, { ...texOpts, unit: TEX_UNIT.spine, width: 1, height: HISTORY, data: sim.spine });
  gl.uniform1i(u.uBook, TEX_UNIT.book);
  gl.uniform1i(u.uSpine, TEX_UNIT.spine);
  gl.uniform1f(u.uAgeSpan, AGE_SPAN);
  gl.uniform2f(u.uWorld, WORLD[0], WORLD[1]);
  gl.uniform1f(u.uHeight, HEIGHT);
  gl.uniform3fv(u.uBg, BG);

  const vao = gl.createVertexArray();
  const vbo = gl.createBuffer();
  const ibo = gl.createBuffer();
  let indexCount = 0;
  let meshKey = '';

  function setMesh([nx, nz]) {
    if (meshKey === `${nx}x${nz}`) return;
    meshKey = `${nx}x${nz}`;
    const { verts, indices } = buildGrid(nx, nz);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'aGrid');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW);
    gl.bindVertexArray(null);
    indexCount = indices.length;
  }

  // Only the rows the market wrote since the last frame go over the bus.
  function upload(rows) {
    for (let k = Math.max(0, rows - HISTORY); k < rows; k += 1) {
      const row = (sim.tick - rows + k) % HISTORY;
      gl.activeTexture(gl.TEXTURE0 + TEX_UNIT.book);
      gl.bindTexture(gl.TEXTURE_2D, bookTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, LEVELS, 1, gl.RGBA, gl.FLOAT, sim.book, row * LEVELS * 4);
      gl.activeTexture(gl.TEXTURE0 + TEX_UNIT.spine);
      gl.bindTexture(gl.TEXTURE_2D, spineTex);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, row, 1, 1, gl.RGBA, gl.FLOAT, sim.spine, row * 4);
    }
  }

  function draw(frame) {
    gl.useProgram(program);
    gl.activeTexture(gl.TEXTURE0 + TEX_UNIT.book);
    gl.bindTexture(gl.TEXTURE_2D, bookTex);
    gl.activeTexture(gl.TEXTURE0 + TEX_UNIT.spine);
    gl.bindTexture(gl.TEXTURE_2D, spineTex);

    const head = headTick(sim);
    gl.uniform1f(u.uHead, ((head % HISTORY) + HISTORY) % HISTORY);
    gl.uniformMatrix4fv(u.uViewProj, false, frame.camera.viewProj);
    gl.uniform3fv(u.uCamPos, frame.camera.eye);
    gl.uniform1f(u.uTime, frame.time);
    gl.uniform1f(u.uWave, frame.params.wave);
    gl.uniform1f(u.uContour, frame.params.contour);
    gl.uniform1f(u.uSweep, frame.params.sweep);
    gl.uniform1f(u.uBus, frame.params.bus);
    gl.uniform3fv(u.uProbe, frame.probe);
    gl.uniform3fv(u.uBid, frame.bid);
    gl.uniform3fv(u.uAsk, frame.ask);
    gl.uniform1f(u.uFade, frame.fade);
    gl.uniform4fv(u.uPulseA, frame.pulseA);
    gl.uniform4fv(u.uPulseB, frame.pulseB);
    gl.uniform1i(u.uPulseCount, frame.pulseCount);

    // The direct path writes the clear colour straight to the screen: no tone map, so apply the fade here.
    const bg = directOutput ? BG_DISPLAY.map((c) => c * frame.fade) : BG;
    gl.clearColor(bg[0], bg[1], bg[2], 1);
    gl.clearDepth(1);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.bindVertexArray(vao);
    gl.drawElements(gl.TRIANGLES, indexCount, gl.UNSIGNED_INT, 0);
    gl.bindVertexArray(null);
    gl.disable(gl.DEPTH_TEST);
  }

  setMesh(meshSize);
  return { setMesh, upload, draw };
}

// Gliders run up the spine faster than the surface scrolls; each shockwave
// stays where its trade printed and rides the surface away.
function packPulses(sim, out) {
  const now = sim.time + sim.acc;
  const list = sim.pulses.slice(-MAX_PULSES);
  list.forEach((p, i) => {
    const age = now - p.born;
    const glideZ = age * GLIDE_SPEED;
    const glideTicks = Math.min((glideZ / WORLD[1]) * AGE_SPAN, AGE_SPAN);
    const ringTicks = Math.min(age * TICK_HZ, AGE_SPAN);
    out.pulseA.set([
      gridToWorldX(midAt(sim, glideTicks)), -glideZ,
      gridToWorldX(midAt(sim, ringTicks)), -age * SCROLL_SPEED,
    ], i * 4);
    const life = clamp(age / 0.08, 0, 1) * (1 - age / PULSE_LIFE) ** 2;
    out.pulseB.set([age * RING_SPEED * (0.6 + 0.4 * Math.min(p.strength, 1.5)), p.strength, life, p.side], i * 4);
  });
  out.pulseCount = list.length;
}

function main() {
  const canvas = document.getElementById('scene');
  const noop = () => {};

  if (!canvas) {
    window.pauseWebGL = noop;
    window.resumeWebGL = noop;
    return;
  }

  const sim = createMarket(MARKET_SEED);
  prewarm(sim, MODES.base);

  const accent = { bid: BID_DEFAULT.slice(), ask: ASK_DEFAULT.slice() };
  const accentTarget = { bid: BID_DEFAULT.slice(), ask: ASK_DEFAULT.slice() };
  const params = { ...MODES.base };
  let paramsTarget = MODES.base;

  const pointer = { ndcX: 0, ndcY: 0, movedAt: -Infinity };
  const view = { mouseX: 0, mouseY: 0, spineX: gridToWorldX(midAt(sim, 0)), time: 0 };
  const probe = { world: new Float32Array(3), level: 0, age: 0, strength: 0 };
  const frame = {
    camera: null,
    time: 0,
    params,
    probe: probe.world,
    bid: accent.bid,
    ask: accent.ask,
    fade: 0,
    pulseA: new Float32Array(MAX_PULSES * 4),
    pulseB: new Float32Array(MAX_PULSES * 4),
    pulseCount: 0,
  };

  let gl = null;
  let scene = null;
  let bloom = null;
  let animationId = null;
  let isPaused = false;
  let contextLost = false;
  let hasFallback = false;

  let qualityKey = pickInitialQuality();
  let quality = QUALITY_PROFILES[qualityKey];

  let frameMsEma = 16.67;
  let slowFrameStreak = 0;
  let fastFrameStreak = 0;
  let perfElapsedMs = 0;

  let prevTimeMs = performance.now();
  let elapsed = 0;

  function applyQualityMeta(tier) {
    document.body.dataset.webglQuality = tier;
  }

  function setFallback() {
    if (hasFallback) return;
    hasFallback = true;
    document.body.classList.add('webgl-fallback');
    window.pauseWebGL = noop;
    window.resumeWebGL = noop;
    if (animationId) {
      cancelAnimationFrame(animationId);
      animationId = null;
    }
  }

  function resize() {
    if (!gl || contextLost) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * quality.resScale;
    canvas.width = Math.max(1, Math.floor(window.innerWidth * dpr));
    canvas.height = Math.max(1, Math.floor(window.innerHeight * dpr));
    canvas.style.width = `${window.innerWidth}px`;
    canvas.style.height = `${window.innerHeight}px`;
  }

  let resizePending = false;

  // Reallocating the backing store is expensive; coalesce resize bursts into one per frame.
  function requestResize() {
    if (resizePending) return;
    resizePending = true;
    requestAnimationFrame(() => {
      resizePending = false;
      resize();
    });
  }

  function initializeScene() {
    gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: true, stencil: false });
    if (!gl) {
      console.error('WebGL2 not supported');
      setFallback();
      return false;
    }
    resize();
    applyQualityMeta(qualityKey);
    bloom = createBloom(gl);
    scene = createScene(gl, sim, !bloom, quality.mesh);
    if (!scene) {
      console.error('WebGL initialization failed: terrain pipeline unavailable');
      setFallback();
      return false;
    }
    return true;
  }

  function tryApplyQuality(nextTier) {
    if (nextTier === qualityKey) return;
    qualityKey = nextTier;
    quality = QUALITY_PROFILES[nextTier];
    applyQualityMeta(qualityKey);
    resize();
    if (scene) scene.setMesh(quality.mesh);
  }

  function updatePerformance(frameMs) {
    frameMsEma = frameMsEma * 0.92 + frameMs * 0.08;
    perfElapsedMs += frameMs;

    if (frameMsEma > 24) {
      slowFrameStreak += 1;
      fastFrameStreak = 0;
    } else if (frameMsEma < 16) {
      fastFrameStreak += 1;
      slowFrameStreak = 0;
    } else {
      slowFrameStreak = 0;
      fastFrameStreak = 0;
    }

    if (perfElapsedMs < 1500) return;
    perfElapsedMs = 0;

    const index = QUALITY_ORDER.indexOf(qualityKey);
    if (slowFrameStreak >= 90) {
      tryApplyQuality(QUALITY_ORDER[Math.max(index - 1, 0)]);
    } else if (fastFrameStreak >= 180) {
      tryApplyQuality(QUALITY_ORDER[Math.min(index + 1, QUALITY_ORDER.length - 1)]);
    } else {
      return;
    }
    slowFrameStreak = 0;
    fastFrameStreak = 0;
  }

  function blendState(dt) {
    const lerp = clamp(dt * 3.3, 0.02, 0.14);
    view.mouseX += (pointer.ndcX - view.mouseX) * lerp;
    view.mouseY += (-pointer.ndcY - view.mouseY) * lerp;
    view.spineX += (gridToWorldX(midAt(sim, 0)) - view.spineX) * (1 - Math.exp(-dt * 0.8));
    for (let i = 0; i < 3; i += 1) {
      accent.bid[i] += (accentTarget.bid[i] - accent.bid[i]) * lerp;
      accent.ask[i] += (accentTarget.ask[i] - accent.ask[i]) * lerp;
    }
    const modeLerp = 1 - Math.exp(-dt * 2.5);
    Object.keys(params).forEach((k) => {
      params[k] += (paramsTarget[k] - params[k]) * modeLerp;
    });
  }

  // The probe presses where the pointer meets the surface, while the pointer is moving.
  function updateProbe(camera, dt) {
    const hit = groundHit(camera, pointer.ndcX, pointer.ndcY, HEIGHT * 0.35);
    const gx = hit ? hit[0] / (2 * WORLD[0]) + 0.5 : -1;
    const age = hit ? -hit[1] / WORLD[1] : -1;
    const onSurface = gx > 0.05 && gx < 0.95 && age > 0 && age < 0.85;
    const active = onSurface && performance.now() - pointer.movedAt < PROBE_IDLE_MS;
    probe.strength += ((active ? 1 : 0) - probe.strength) * (1 - Math.exp(-dt * 4));
    if (onSurface) {
      probe.world[0] = hit[0];
      probe.world[1] = hit[1];
      probe.level = gx * (LEVELS - 1);
      probe.age = age;
    }
    probe.world[2] = probe.strength;
  }

  function render(nowMs) {
    if (isPaused || hasFallback || contextLost || !scene) {
      animationId = null;
      return;
    }

    const dtMs = clamp(nowMs - prevTimeMs, 6, 33);
    prevTimeMs = nowMs;
    const dt = dtMs / 1000;
    elapsed += dt;
    view.time += dt * MOTION_SCALE;

    updatePerformance(dtMs);
    blendState(dt);
    frame.camera = frameCamera(canvas.width, canvas.height, view);
    updateProbe(frame.camera, dt);

    // Pressing the newest rows moves the book; pressing deep history mostly dents the picture.
    const press = { level: probe.level, strength: probe.strength * Math.exp(-probe.age * 3) };
    scene.upload(stepMarket(sim, dt * MOTION_SCALE, params, press));
    packPulses(sim, frame);
    frame.time = view.time;
    frame.fade = clamp(elapsed / FADE_IN_SECONDS, 0, 1);

    if (bloom) {
      bloom.resize(canvas.width, canvas.height, quality.bloomLevels);
      bloom.beginScene();
      scene.draw(frame);
      bloom.present(frame.fade);
    } else {
      gl.viewport(0, 0, canvas.width, canvas.height);
      scene.draw(frame);
    }

    animationId = requestAnimationFrame(render);
  }

  function start() {
    prevTimeMs = performance.now();
    if (!isPaused) animationId = requestAnimationFrame(render);
  }

  function setPointer(clientX, clientY) {
    pointer.ndcX = (clientX / window.innerWidth) * 2 - 1;
    pointer.ndcY = 1 - (clientY / window.innerHeight) * 2;
    pointer.movedAt = performance.now();
  }

  function setupEvents() {
    document.addEventListener('mousemove', (event) => setPointer(event.clientX, event.clientY));

    document.addEventListener('touchmove', (event) => {
      if (!event.touches.length) return;
      setPointer(event.touches[0].clientX, event.touches[0].clientY);
    }, { passive: true });

    window.addEventListener('resize', requestResize);

    canvas.addEventListener('webglcontextlost', (event) => {
      event.preventDefault();
      contextLost = true;
      scene = null;
      bloom = null;
      if (animationId) {
        cancelAnimationFrame(animationId);
        animationId = null;
      }
    }, false);

    // The market lives on the CPU, so a restored context re-uploads its full history.
    canvas.addEventListener('webglcontextrestored', () => {
      contextLost = false;
      hasFallback = false;
      document.body.classList.remove('webgl-fallback');
      if (initializeScene()) start();
    }, false);
  }

  // Page-facing API. setSceneAccent(null) returns to the default palette and behaviour.
  window.setSceneAccent = function setSceneAccent(primary, secondary, mode) {
    const ok = isRgb(primary) && isRgb(secondary);
    accentTarget.bid = ok ? primary.slice() : BID_DEFAULT.slice();
    accentTarget.ask = ok ? secondary.slice() : ASK_DEFAULT.slice();
    paramsTarget = (ok && MODES[mode]) || MODES.base;
  };

  window.webglStats = function webglStats() {
    return {
      fallback: hasFallback,
      tier: hasFallback ? null : qualityKey,
      fps: !scene || hasFallback || isPaused || contextLost ? 0 : Math.round(1000 / frameMsEma),
      width: canvas.width,
      height: canvas.height,
      spread: sim.askQuote - sim.bidQuote,
      ticksPerSec: sim.printRate,
    };
  };

  const pauseFlags = { modal: false, hidden: false };

  function syncPaused() {
    const shouldPause = pauseFlags.modal || pauseFlags.hidden;
    if (shouldPause === isPaused) return;
    isPaused = shouldPause;

    if (isPaused) {
      if (animationId) {
        cancelAnimationFrame(animationId);
        animationId = null;
      }
      return;
    }

    if (hasFallback || contextLost || !scene) return;
    start();
  }

  window.pauseWebGL = function pauseWebGL() {
    pauseFlags.modal = true;
    syncPaused();
  };

  window.resumeWebGL = function resumeWebGL() {
    pauseFlags.modal = false;
    syncPaused();
  };

  document.addEventListener('visibilitychange', () => {
    pauseFlags.hidden = document.hidden;
    syncPaused();
  });

  setupEvents();
  if (initializeScene()) start();
}

main();
