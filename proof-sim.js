/*
  /Users/esshka/hireme/proof-sim.js
  The search behind the background: a planted 3-SAT puzzle, its decision tree,
  a plant-like layout for that tree, and the workers that explore it live.
  No DOM and no GL, so node can test it.
  RELEVANT FILES: proof-scene.js, proof.js, tests/proof-sim.check.mjs
*/

const VARS = 20;
const CLAUSES = 88;
export const MAX_NODES = 420;
// Nodes an unsteered search visits: fewer looks bare, more outstays its welcome.
const VISITS = [120, 210];

export const TREE_HEIGHT = 10;
const TREE_REACH = 4.9; // half-width
// Where an answer may end: high in the crown, right of the hero copy, inside the frame.
const ANSWER_BOX = { left: 0.2, right: 3.4, bottom: 7 };
const TREE_SPREAD = 1.25; // half-angle of the crown, radians
const TRUNK = 1.9;

export const MODES = {
  base: { workers: 6, speed: 1, sway: 1 },
  ai: { workers: 11, speed: 1.1, sway: 1 },
  trading: { workers: 6, speed: 2, sway: 0.8 },
  architecture: { workers: 3, speed: 1.3, sway: 0.4 },
  visualization: { workers: 6, speed: 1, sway: 2.2 },
};

export function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A clause is three literals: +v means "variable v is true", -v means "false" (1-based).
function makeFormula(rand) {
  const planted = Array.from({ length: VARS }, () => (rand() < 0.5 ? 1 : -1));
  const clauses = [];
  while (clauses.length < CLAUSES) {
    const vars = new Set();
    while (vars.size < 3) vars.add(Math.floor(rand() * VARS));
    const clause = [...vars].map((v) => (rand() < 0.5 ? 1 : -1) * (v + 1));
    if (clause.some((lit) => Math.sign(lit) === planted[Math.abs(lit) - 1])) clauses.push(clause);
  }
  return clauses;
}

// Verdict for a partial assignment, plus the tightest open clause to branch on.
export function judge(clauses, values) {
  let tightest = null;
  for (const clause of clauses) {
    if (clause.some((lit) => values[Math.abs(lit) - 1] === Math.sign(lit))) continue;
    const free = clause.filter((lit) => values[Math.abs(lit) - 1] === 0);
    if (free.length === 0) return { verdict: 'conflict' };
    if (!tightest || free.length < tightest.length) tightest = free;
  }
  return tightest ? { verdict: 'open', branch: Math.abs(tightest[0]) - 1 } : { verdict: 'solved' };
}

// The whole tree is known up front only so that branches get room and never
// cross; the workers below see a node's verdict when they reach it.
function expand(clauses, rand) {
  const nodes = [];
  const visit = (values, parent, depth) => {
    if (nodes.length >= MAX_NODES) return null;
    const { verdict, branch } = judge(clauses, values);
    const node = { id: nodes.length, parent, depth, verdict, values, kids: [], leaves: 1 };
    nodes.push(node);
    if (verdict !== 'open') return node;
    const first = rand() < 0.5 ? 1 : -1;
    for (const value of [first, -first]) {
      const kid = visit(values.map((v, i) => (i === branch ? value : v)), node.id, depth + 1);
      if (!kid) return null;
      node.kids.push(kid.id);
    }
    node.leaves = node.kids.reduce((sum, id) => sum + nodes[id].leaves, 0);
    return node;
  };
  return visit(new Array(VARS).fill(0), -1, 0) && nodes;
}

const sub = (a, b) => a.map((v, i) => v - b[i]);
const along = (a, dir, k) => a.map((v, i) => v + dir[i] * k);
const unit = (a) => {
  const len = Math.hypot(...a) || 1;
  return a.map((v) => v / len);
};

// Each subtree gets a slice of the crown in proportion to its leaves.
function layout(nodes, rand) {
  const depths = nodes.filter((n) => !n.kids.length).map((n) => n.depth).sort((a, b) => a - b);
  const step = (TREE_HEIGHT - TRUNK) / depths[Math.floor(depths.length * 0.8)];
  const place = (node, from, to, parent) => {
    // Not from the final length: fit() runs after the trial and must not change its timing.
    node.growTime = parent ? 0.5 + rand() * 0.4 : 1;
    node.radius = parent ? parent.radius + step * (0.7 + rand() * 0.6) : TRUNK;
    // The crown opens with height: low forks stay steep, as in a real tree.
    const open = Math.min(1, (node.radius - TRUNK) / (TREE_HEIGHT - TRUNK));
    node.angle = ((from + to) / 2) * (0.3 + 0.7 * open ** 0.8);
    node.pos = [
      Math.sin(node.angle) * node.radius,
      Math.cos(node.angle * 0.7) * node.radius,
      parent ? parent.pos[2] + (rand() - 0.5) * 1.3 : 0,
    ];
    const weights = node.kids.map((id) => nodes[id].leaves ** 0.85);
    const total = weights.reduce((a, b) => a + b, 0);
    let a = from;
    node.kids.forEach((id, i) => {
      const b = a + ((to - from) * weights[i]) / total;
      place(nodes[id], a, b, node);
      a = b;
    });
  };
  place(nodes[0], -TREE_SPREAD, TREE_SPREAD, null);
}

// Scales the tree so the part a visitor will see fills the frame, and turns it
// so the answer grows on the right, clear of the hero copy.
function fit(nodes, trial) {
  const seen = nodes.filter((n) => trial.born[n.id] < Infinity || n.verdict === 'solved');
  const side = nodes[trial.answer].pos[0] < 0 ? -1 : 1;
  const scaleY = (TREE_HEIGHT - TRUNK) / (Math.max(...seen.map((n) => n.pos[1])) - TRUNK);
  const scaleX = (side * TREE_REACH) / Math.max(...seen.map((n) => Math.abs(n.pos[0])));
  nodes.forEach((n) => {
    n.pos = [n.pos[0] * scaleX, TRUNK + (n.pos[1] - TRUNK) * scaleY, n.pos[2]];
    n.angle *= side;
  });
}

function drawCurves(nodes) {
  nodes.forEach((node) => {
    const parent = nodes[node.parent];
    const start = parent ? parent.pos : [0.25, -1.2, 0];
    const dir = parent ? parent.dir : [-0.15, 1, 0];
    const chord = sub(node.pos, start);
    node.len = Math.hypot(...chord);
    // Leave in the parent's direction, arrive leaning outward: that is what makes it read as grown.
    node.dir = unit(along(unit(chord), [Math.sin(node.angle), Math.cos(node.angle), 0], 0.6));
    node.curve = [
      start, along(start, dir, node.len * 0.38), along(node.pos, node.dir, -node.len * 0.35), node.pos,
    ];
  });
}

function begin(seed, clauses, nodes) {
  return {
    clauses,
    nodes,
    rand: rng(seed ^ 0x9e3779b9),
    time: 0,
    born: nodes.map((n) => (n.id === 0 ? 0 : Infinity)),
    refutedAt: nodes.map(() => Infinity),
    provenAt: nodes.map(() => Infinity),
    mass: nodes.map(() => 0),
    growing: [0],
    frontier: [],
    visited: 1,
    refuted: 0,
    solvedAt: Infinity,
    answer: -1,
  };
}

// A dead end kills its parent once the other side is dead too, and so on down.
function refute(sim, id) {
  let at = sim.time;
  for (let n = sim.nodes[id]; n; n = sim.nodes[n.parent]) {
    if (!n.kids.every((k) => sim.refutedAt[k] < Infinity)) return;
    sim.refutedAt[n.id] = at;
    sim.refuted += 1;
    at += 0.12;
  }
}

function prove(sim, id) {
  sim.solvedAt = sim.time;
  sim.answer = id;
  let at = sim.time + 0.25;
  for (let n = sim.nodes[id]; n; n = sim.nodes[n.parent]) {
    sim.provenAt[n.id] = at;
    at += 0.13;
  }
}

function arrive(sim, id) {
  const node = sim.nodes[id];
  for (let n = node; n; n = sim.nodes[n.parent]) sim.mass[n.id] += 1;
  if (node.verdict === 'conflict') refute(sim, id);
  else if (node.verdict === 'solved') prove(sim, id);
  else sim.frontier.push(...node.kids);
}

// steer(node) is a cost: the workers prefer branches where it is low.
function pickNext(sim, steer) {
  let best = 0;
  let bestScore = -Infinity;
  sim.frontier.forEach((id, i) => {
    const node = sim.nodes[id];
    const score = node.depth * 0.5 + sim.rand() * 3 - (steer ? steer(node) : 0);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return sim.frontier.splice(best, 1)[0];
}

function assign(sim, params, steer) {
  while (sim.growing.length < Math.round(params.workers) && sim.frontier.length) {
    const id = pickNext(sim, steer);
    sim.born[id] = sim.time;
    sim.growing.push(id);
    sim.visited += 1;
  }
}

// Jumps from arrival to arrival, so the frame rate never changes the search:
// left alone, it ends exactly where the trial run in createProof ended.
export function stepProof(sim, dt, params, steer = null) {
  const target = sim.time + dt * (sim.answer < 0 ? params.speed : 1);
  const arrival = (id) => sim.born[id] + sim.nodes[id].growTime;
  while (sim.answer < 0) {
    const next = sim.growing.reduce((a, b) => (arrival(b) < arrival(a) ? b : a));
    if (arrival(next) > target) break;
    sim.time = arrival(next);
    sim.growing = sim.growing.filter((id) => id !== next);
    arrive(sim, next);
    if (sim.answer < 0) assign(sim, params, steer);
  }
  sim.time = target;
}

export function solve(sim, until = () => false) {
  while (sim.answer < 0 && !until(sim)) stepProof(sim, 1 / 30, MODES.base);
  return sim;
}

// One seed, one attempt: null when the puzzle would not grow into a tree worth watching.
export function tryProof(seed) {
  const rand = rng(seed);
  const clauses = makeFormula(rand);
  const nodes = expand(clauses, rand);
  if (!nodes) return null;
  layout(nodes, rand);
  const trial = solve(begin(seed, clauses, nodes));
  if (trial.visited < VISITS[0] || trial.visited > VISITS[1]) return null;
  fit(nodes, trial);
  // The pointer can lead to any answer, so all of them must be well placed.
  const placed = nodes.every(({ verdict, pos: [x, y] }) => verdict !== 'solved'
    || (x > ANSWER_BOX.left && x < ANSWER_BOX.right && y > ANSWER_BOX.bottom));
  if (!placed) return null;
  drawCurves(nodes);
  return { ...begin(seed, clauses, nodes), seed, expected: trial.visited };
}

export function createProof(seed) {
  for (let s = seed; ; s += 1) {
    const proof = tryProof(s);
    if (proof) return proof;
  }
}
