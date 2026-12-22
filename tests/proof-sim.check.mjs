// Checks that the background tells the truth: green satisfies every clause, red breaks one.
// Run: node tests/proof-sim.check.mjs
import assert from 'node:assert/strict';
import { MODES, TREE_HEIGHT, createProof, judge, stepProof, tryProof } from '../proof-sim.js';

const steers = { none: null, left: (n) => n.pos[0] * 2, right: (n) => -n.pos[0] * 2 };
const seconds = [];
let slowest = 0;
let seed = 1;

for (let i = 0; i < 25; i += 1) {
  const { seed: found, expected } = createProof(seed);
  for (let s = seed; s <= found; s += 1) {
    const t0 = performance.now();
    tryProof(s);
    slowest = Math.max(slowest, performance.now() - t0);
  }

  for (const [mode, params] of Object.entries(MODES)) {
    for (const steer of Object.values(steers)) {
      const sim = createProof(found);
      let t = 0;
      for (; sim.answer < 0; t += 1 / 60) {
        assert.ok(t < 120, `seed ${found} ${mode}: search never ended`);
        stepProof(sim, 1 / 60, params, steer);
      }
      if (mode === 'base' && !steer) {
        seconds.push(t);
        assert.equal(sim.visited, expected, 'the frame rate changed the search');
      }
      const [x, y] = sim.nodes[sim.answer].pos;
      assert.ok(x > 0 && x < 3.4 && y > 7 && y <= TREE_HEIGHT + 1e-6, `seed ${found}: answer outside the frame`);

      const { values } = sim.nodes[sim.answer];
      assert.ok(sim.clauses.every((c) => c.some((lit) => values[Math.abs(lit) - 1] === Math.sign(lit))), 'false proof');
      for (const n of sim.nodes) {
        assert.ok(n.curve.flat().every(Number.isFinite), 'bad geometry');
        if (sim.refutedAt[n.id] === Infinity) continue;
        assert.equal(sim.provenAt[n.id], Infinity, 'a branch is both refuted and proven');
        if (n.kids.length) assert.ok(n.kids.every((k) => sim.refutedAt[k] < Infinity), 'refuted with a live child');
        else assert.equal(judge(sim.clauses, n.values).verdict, 'conflict', 'refuted without a broken clause');
      }
    }
  }
  seed = found + 1;
}

seconds.sort((a, b) => a - b);
console.log(`search ${seconds[0].toFixed(1)}-${seconds.at(-1).toFixed(1)} s, median ${seconds[12].toFixed(1)} s`);
console.log(`slowest attempt ${slowest.toFixed(1)} ms, seeds used ${seed}`);
console.log('proof-sim ok');
