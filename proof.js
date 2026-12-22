/*
  /Users/esshka/hireme/proof.js
  Background scene: a forest of proofs. One search grows in front; when it finds
  its answer it steps back among the earlier ones and the next begins. Also owns
  quality tiers, pointer, pause, and the page API that ui.js calls.
  RELEVANT FILES: proof-sim.js, proof-scene.js, bloom.js, ui.js, index.html
*/

import { createBloom } from './bloom.js';
import { MAX_NODES, MODES, TREE_HEIGHT, createProof, solve, stepProof, tryProof } from './proof-sim.js';
import { createProofScene } from './proof-scene.js';
import { EXPOSURE } from './shaders.js';

const TIERS = ['low', 'medium', 'high'];
const QUALITY = {
  high: { resScale: 1.0, bloomLevels: 6 },
  medium: { resScale: 0.75, bloomLevels: 5 },
  low: { resScale: 0.6, bloomLevels: 4 },
};

// Reduced motion keeps the slow growth and drops wind, camera drift and pointer lean.
const CALM = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
// Seeds known to be accepted, so the first paint does not wait for a scan.
const FIRST_SEEDS = [49, 242, 333];
const HOLD_SECONDS = 7;
const FADE_IN_SECONDS = 1.6;
const POINTER_IDLE_MS = 2500;
const CAMERA_DIST = 26;

// Where a tree stands after 0, 1, 2... later proofs. The last one has faded out.
const PLACES = [
  { x: 0, z: 0, dim: 1 },
  { x: 4.6, z: -17, dim: 0.42 },
  { x: -7.5, z: -28, dim: 0.26 },
  { x: 10, z: -42, dim: 0.15 },
  { x: 2, z: -54, dim: 0 },
];

const PROOF_DEFAULT = [0.18, 0.89, 0.7];
const REFUTED_DEFAULT = [1.0, 0.33, 0.24];
// #07090d run backwards through the tone map, which every pixel goes through.
const BG = [0x07, 0x09, 0x0d].map((c) => -Math.log(1 - c / 255) / EXPOSURE);

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const mix = (a, b, t) => a + (b - a) * t;
const isRgb = (c) => Array.isArray(c) && c.length === 3 && c.every(Number.isFinite);

function pickTier() {
  const dpr = window.devicePixelRatio || 1;
  const coarse = window.matchMedia('(pointer: coarse)').matches || navigator.maxTouchPoints > 0;
  if (Math.max(window.innerWidth, window.innerHeight) < 900 || dpr > 2 || coarse) return 'low';
  return dpr >= 1.5 ? 'medium' : 'high';
}

// Landscape: rooted under the empty right side. Portrait: centred, and as tall as the width allows.
function frameView(aspect) {
  const landscape = aspect >= 1;
  const tall = 1.6 / TREE_HEIGHT;
  const scale = landscape ? tall : Math.min(tall, aspect * 0.23);
  return {
    aspect,
    dist: CAMERA_DIST,
    focal: [(scale * CAMERA_DIST) / aspect, scale * CAMERA_DIST],
    root: [landscape ? 0.46 : 0, -1],
  };
}

function placeAt(age) {
  const i = Math.min(Math.floor(age), PLACES.length - 2);
  const t = clamp(age - i, 0, 1);
  const from = PLACES[i];
  const to = PLACES[i + 1];
  return { x: mix(from.x, to.x, t), z: mix(from.z, to.z, t), dim: mix(from.dim, to.dim, t) };
}

// Opens mid-search with two proofs already behind it: nobody waits at an empty page.
function plantForest() {
  const oldest = solve(createProof(FIRST_SEEDS[0]));
  const older = solve(createProof(FIRST_SEEDS[1]));
  const current = createProof(FIRST_SEEDS[2]);
  solve(current, (sim) => sim.visited > sim.expected * 0.4);
  [oldest, older].forEach((sim) => { sim.time += 20; });
  return [
    { sim: oldest, age: 2, target: 2 },
    { sim: older, age: 1, target: 1 },
    { sim: current, age: 0, target: 0 },
  ];
}

function main() {
  const canvas = document.getElementById('scene');
  if (!canvas) return;

  let forest = plantForest();
  let upNext = null;
  let nextSeed = forest[forest.length - 1].sim.seed + 1;
  const current = () => forest[forest.length - 1].sim;

  const colors = { proof: PROOF_DEFAULT.slice(), refuted: REFUTED_DEFAULT.slice() };
  const colorsTarget = { proof: PROOF_DEFAULT, refuted: REFUTED_DEFAULT };
  const params = { ...MODES.base };
  let paramsTarget = MODES.base;

  const pointer = { x: 0, y: 0, movedAt: -Infinity, strength: 0 };
  const lean = { x: 0, y: 0 };
  let glow = 0;
  let time = 0;
  let elapsed = 0;

  let gl = null;
  let scene = null;
  let bloom = null;
  let failed = false;
  let rafId = null;
  let prevMs = 0;

  let tier = pickTier();
  let frameMs = 16.67;
  let slow = 0;
  let fast = 0;
  let sinceCheck = 0;

  const paused = { modal: false, hidden: false };
  const running = () => Boolean(scene) && !failed && !paused.modal && !paused.hidden;

  function resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2) * QUALITY[tier].resScale;
    const width = Math.max(1, Math.floor(window.innerWidth * dpr));
    const height = Math.max(1, Math.floor(window.innerHeight * dpr));
    if (canvas.width === width && canvas.height === height) return;
    canvas.width = width;
    canvas.height = height;
  }

  function setTier(next) {
    tier = next;
    document.body.dataset.webglQuality = tier;
  }

  function fail(reason) {
    console.error(`Background off: ${reason}`);
    failed = true;
    document.body.classList.add('webgl-fallback');
  }

  function init() {
    gl = canvas.getContext('webgl2', { antialias: false, alpha: false, depth: false, stencil: false });
    if (!gl) {
      fail('WebGL2 not supported');
      return;
    }
    setTier(tier);
    bloom = createBloom(gl);
    scene = createProofScene(gl, !bloom, MAX_NODES);
    if (!scene) fail('shaders did not build');
  }

  function adaptTier(ms) {
    frameMs = frameMs * 0.92 + ms * 0.08;
    slow = frameMs > 24 ? slow + 1 : 0;
    fast = frameMs < 16 ? fast + 1 : 0;
    sinceCheck += ms;
    if (sinceCheck < 1500) return;
    sinceCheck = 0;
    const step = (slow >= 90 ? -1 : 0) + (fast >= 180 ? 1 : 0);
    const next = TIERS[clamp(TIERS.indexOf(tier) + step, 0, TIERS.length - 1)];
    if (next === tier) return;
    setTier(next);
    slow = 0;
    fast = 0;
  }

  // The pointer is a hint to the solver: try the branches that end near it first.
  function steering(view) {
    if (pointer.strength < 0.3) return null;
    return ({ pos: [x, y, z] }) => {
      const w = view.dist - z;
      const dx = (pointer.x - view.root[0] - (x * view.focal[0]) / w) * view.aspect;
      const dy = pointer.y - view.root[1] - (y * view.focal[1]) / w;
      return Math.hypot(dx, dy) * 9;
    };
  }

  function stepForest(dt, view) {
    const steer = steering(view);
    forest.forEach(({ sim }) => stepProof(sim, dt, params, steer));

    const sim = current();
    const rested = sim.time - sim.solvedAt;
    // Most seeds are rejected, so try one per frame: a whole pick at once would drop frames.
    if (rested > 1 && !upNext) {
      upNext = tryProof(nextSeed);
      nextSeed += 1;
    }
    if (rested > HOLD_SECONDS && upNext) {
      forest.forEach((tree) => { tree.target += 1; });
      forest.push({ sim: upNext, age: 0, target: 0 });
      upNext = null;
    }

    const ease = 1 - Math.exp(-dt * 0.9);
    forest.forEach((tree) => { tree.age += (tree.target - tree.age) * ease; });
    forest.filter((tree) => tree.age > PLACES.length - 1.02).forEach((tree) => scene.forget(tree.sim));
    forest = forest.filter((tree) => tree.age <= PLACES.length - 1.02);
  }

  function blend(dt) {
    const k = 1 - Math.exp(-dt * 3);
    const active = performance.now() - pointer.movedAt < POINTER_IDLE_MS;
    pointer.strength += ((active ? 1 : 0) - pointer.strength) * k;
    lean.x += (pointer.x - lean.x) * k * 0.6;
    ['proof', 'refuted'].forEach((name) => {
      colors[name] = colors[name].map((v, i) => mix(v, colorsTarget[name][i], k));
    });
    Object.keys(params).forEach((name) => { params[name] = mix(params[name], paramsTarget[name], k); });
    const sim = current();
    glow += ((sim.time > sim.solvedAt + 0.8 ? 1 : 0) - glow) * (1 - Math.exp(-dt * 1.2));
  }

  function render(nowMs) {
    rafId = null;
    if (!running()) return;
    const ms = clamp(nowMs - prevMs, 1, 50);
    prevMs = nowMs;
    const dt = ms / 1000;
    elapsed += dt;
    adaptTier(ms);
    resize();
    blend(dt);

    const view = frameView(canvas.width / canvas.height);
    const pace = CALM ? dt * 0.5 : dt;
    time += pace;
    stepForest(pace, view);

    const frame = {
      width: canvas.width,
      height: canvas.height,
      view,
      time,
      sway: CALM ? 0 : params.sway,
      yaw: CALM ? 0 : Math.sin(time * 0.09) * 0.22 + lean.x * 0.12,
      pointer: [pointer.x, pointer.y, CALM ? 0 : pointer.strength],
      colors,
      bg: BG,
      glow: colors.proof.map((v, i) => mix([0.008, 0.013, 0.024][i], v * 0.05, glow)),
      fade: clamp(elapsed / FADE_IN_SECONDS, 0, 1),
    };
    const trees = forest.map(({ sim, age }) => ({ sim, ...placeAt(age) }));

    if (bloom) {
      bloom.resize(canvas.width, canvas.height, QUALITY[tier].bloomLevels);
      bloom.beginScene();
      scene.draw(frame, trees);
      bloom.present(frame.fade);
    } else {
      gl.viewport(0, 0, canvas.width, canvas.height);
      scene.draw(frame, trees);
    }
    rafId = requestAnimationFrame(render);
  }

  function wake() {
    if (rafId || !running()) return;
    prevMs = performance.now();
    rafId = requestAnimationFrame(render);
  }

  function setPointer({ clientX, clientY }) {
    pointer.x = (clientX / window.innerWidth) * 2 - 1;
    pointer.y = 1 - (clientY / window.innerHeight) * 2;
    pointer.movedAt = performance.now();
  }

  document.addEventListener('mousemove', setPointer);
  document.addEventListener('touchmove', (event) => setPointer(event.touches[0]), { passive: true });
  document.addEventListener('visibilitychange', () => {
    paused.hidden = document.hidden;
    wake();
  });
  canvas.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    scene = null;
  });
  canvas.addEventListener('webglcontextrestored', () => {
    init();
    wake();
  });

  window.pauseWebGL = () => { paused.modal = true; };
  window.resumeWebGL = () => {
    paused.modal = false;
    wake();
  };

  // setSceneAccent(null) returns to the default colours and behaviour.
  window.setSceneAccent = (primary, secondary, mode) => {
    const ok = isRgb(primary) && isRgb(secondary);
    colorsTarget.proof = ok ? primary : PROOF_DEFAULT;
    colorsTarget.refuted = ok ? secondary : REFUTED_DEFAULT;
    paramsTarget = (ok && MODES[mode]) || MODES.base;
  };

  window.webglStats = () => ({
    fallback: failed,
    tier,
    fps: running() ? Math.round(1000 / frameMs) : 0,
    width: canvas.width,
    height: canvas.height,
    tried: current().visited,
    refuted: current().refuted,
    solved: current().answer >= 0,
  });

  init();
  wake();
}

main();
