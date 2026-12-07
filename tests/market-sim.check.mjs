// Soak check for market-sim.js: ten simulated minutes per mode, with and without the probe.
// Run: node tests/market-sim.check.mjs
import assert from 'node:assert/strict';
import { HISTORY, LEVELS, MODES, createMarket, midAt, prewarm, stepMarket } from '../market-sim.js';

const finite = (arr, name) => arr.forEach((v, i) => assert.ok(Number.isFinite(v), `${name}[${i}] = ${v}`));

function soak(modeName, probe) {
  const params = MODES[modeName];
  const m = createMarket(7);
  prewarm(m, params);
  let printSum = 0;
  let spreadSum = 0;
  let samples = 0;
  for (let t = 0; t < 600; t += 1 / 60) {
    stepMarket(m, 1 / 60, params, probe);
    assert.ok(m.mid > 0 && m.mid < LEVELS, `${modeName}: mid ${m.mid} left the grid`);
    assert.ok(m.askQuote - m.bidQuote > 0, `${modeName}: crossed quotes`);
    const row = ((m.tick - 1) % HISTORY) * 4;
    assert.ok(m.spine[row + 1] < m.spine[row] && m.spine[row] < m.spine[row + 2], `${modeName}: spine left the spread`);
    printSum += m.printRate;
    spreadSum += m.askQuote - m.bidQuote;
    samples += 1;
  }
  finite(m.book, 'book');
  finite(m.spine, 'spine');
  assert.ok(m.book.reduce((a, v) => Math.max(a, v), 0) < 4, `${modeName}: depth unbounded`);
  assert.ok(Number.isFinite(midAt(m, 10.5)));
  return { prints: printSum / samples, spread: spreadSum / samples };
}

const idle = { level: 0, strength: 0 };
const results = Object.fromEntries(Object.keys(MODES).map((k) => [k, soak(k, idle)]));
soak('base', { level: LEVELS / 2, strength: 1 });

assert.ok(results.trading.spread < results.base.spread, 'trading mode should tighten the spread');
assert.ok(results.trading.prints > results.base.prints, 'trading mode should print faster');

for (const [k, r] of Object.entries(results)) console.log(k.padEnd(14), `spread ${r.spread.toFixed(2)}`, `prints/s ${r.prints.toFixed(2)}`);
console.log('market-sim ok');
