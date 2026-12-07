/*
  /Users/esshka/hireme/market-sim.js
  Synthetic limit order book behind the page: a mean-reverting mid, an
  Avellaneda-Stoikov style quote pair (inventory skew, breathing spread), depth
  that refills toward slowly drifting liquidity strata, and market orders that
  eat it, now and then as a full sweep. No DOM and no GL, so it runs in node.
  Output is two ring buffers, one row per tick, that webgl.js streams to the GPU.
  RELEVANT FILES: webgl.js, terrain-shaders.js, tests/market-sim.check.mjs
*/

export const LEVELS = 128;
export const HISTORY = 256;
export const TICK_HZ = 24;
const DT = 1 / TICK_HZ;
const CENTER = LEVELS / 2;

// Each mode is a full parameter set; webgl.js blends between them on hover.
// spread/eventRate/vol/bus drive this file, wave/contour/sweep only the shader.
export const MODES = {
  base: { spread: 1.0, eventRate: 1.0, vol: 1.0, bus: 0, wave: 0, contour: 1.0, sweep: 0 },
  trading: { spread: 0.55, eventRate: 2.6, vol: 1.35, bus: 0, wave: 0, contour: 1.0, sweep: 0 },
  ai: { spread: 1.1, eventRate: 0.8, vol: 0.8, bus: 0, wave: 1, contour: 1.0, sweep: 0 },
  architecture: { spread: 1.0, eventRate: 0.7, vol: 0.9, bus: 1, wave: 0, contour: 1.0, sweep: 0 },
  visualization: { spread: 1.0, eventRate: 1.0, vol: 1.0, bus: 0, wave: 0, contour: 2.2, sweep: 1 },
};

const ANCHOR_RANGE = 5;      // levels the long-run fair value may wander from centre
const ANCHOR_VOL = 1.1;      // levels / sqrt(s)
const KAPPA = 0.8;           // 1/s, mid reversion toward the anchor
const MID_VOL = 1.4;         // levels / sqrt(s)
const VEL_DAMP = 1.5;        // 1/s: noise drives the mid's velocity, so its path stays smooth
const HALF_SPREAD = 1.1;     // levels
const VOL_SPREAD = 0.35;     // extra half-spread per level/s of mid speed
const BREATH = 0.18;         // relative half-spread oscillation
const SKEW = 0.6;            // reservation shift per unit inventory
const INV_DECAY = 0.25;      // 1/s, the maker works inventory off

const PEAK = 1.0;
const DEPTH_DECAY = 11;      // levels from the quote until depth falls by 1/e
const DEPTH_RAMP = 1.8;      // levels for depth to build up behind the quote
const REFILL = 0.9;          // 1/s
const SPREAD_DRAIN = 8;      // 1/s, liquidity left inside the spread is pulled
const JITTER = 0.015;

const EVENT_RATE = 3.0;      // prints / s
const MEAN_SIZE = 0.6;       // depth units
const IMPACT = 0.35;         // levels of mid move per unit consumed
const SWEEP_RATE = 0.06;     // / s
const SWEEP_SIZE = 7;
const BUS_PERIOD = 1.4;      // s between bursts at bus = 1
const BUS_COUNT = 6;
const BUS_GAP = 0.09;        // s
const BUS_SIZE = 0.35;

const PROBE_EAT = 2.5;       // 1/s
const PROBE_WIDTH = 3;       // levels
const PROBE_PULL = 0.6;      // 1/s
const PROBE_WIDEN = 1.6;     // levels

export const MAX_PULSES = 16;
export const PULSE_LIFE = 3.6; // s

export function createMarket(seed = 1) {
  return {
    seed: seed >>> 0,
    time: 0,
    acc: 0,
    tick: 0,
    mid: CENTER,
    velocity: 0,
    anchor: CENTER,
    inventory: 0,
    realisedVol: 0,
    bidQuote: CENTER - HALF_SPREAD,
    askQuote: CENTER + HALF_SPREAD,
    phases: [0, 1.7, 4.1],
    depth: new Float32Array(LEVELS),
    hits: new Float32Array(LEVELS),
    // RGBA per level per tick: bid depth, ask depth, liquidity taken, unused.
    book: new Float32Array(LEVELS * HISTORY * 4),
    // RGBA per tick: mid, best bid, best ask, print intensity. Prices are stored as grid x - 0.5:
    // half floats near 0 are fine-grained, near 0.5 they would step the spine visibly.
    spine: new Float32Array(HISTORY * 4),
    flow: 0,
    printed: 0,
    printRate: 0,
    busClock: 0,
    busLeft: 0,
    busTimer: 0,
    pulses: [],
  };
}

function rand(m) {
  m.seed = (m.seed + 0x6d2b79f5) >>> 0;
  let t = m.seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

function gauss(m) {
  return Math.sqrt(-2 * Math.log(1 - rand(m))) * Math.cos(2 * Math.PI * rand(m));
}

// Smooth bands of resting interest at fixed prices: the strata of the surface.
function interest(m, level) {
  const [a, b, c] = m.phases;
  return 0.7 + 0.3 * Math.sin(level * 0.21 + a) + 0.2 * Math.sin(level * 0.53 + b) + 0.12 * Math.sin(level * 1.3 + c);
}

function pushPulse(m, strength, side) {
  m.pulses.push({ born: m.time, strength, side });
  if (m.pulses.length > MAX_PULSES) m.pulses.shift();
}

// Walks the book from the touch outward; a large order keeps walking, which is a sweep.
function marketOrder(m, side, size) {
  let left = size;
  let level = side > 0 ? Math.ceil(m.askQuote) : Math.floor(m.bidQuote);
  while (left > 1e-4 && level >= 0 && level < LEVELS) {
    const take = Math.min(m.depth[level], left);
    m.depth[level] -= take;
    m.hits[level] += take;
    left -= take;
    level += side;
  }
  const filled = size - left;
  m.mid += side * IMPACT * filled;
  m.inventory -= side * filled * 0.5;
  m.flow += filled;
  return filled;
}

function print(m, side, size, strength) {
  const filled = marketOrder(m, side, size);
  if (filled <= 0) return;
  m.printed += 1;
  pushPulse(m, strength(filled), side);
}

function tick(m, params, probe) {
  m.time += DT;
  const sq = Math.sqrt(DT);

  for (let i = 0; i < m.phases.length; i += 1) m.phases[i] += gauss(m) * 0.04 * sq;
  m.anchor += gauss(m) * ANCHOR_VOL * sq + (CENTER - m.anchor) * 0.05 * DT;
  m.anchor = Math.max(CENTER - ANCHOR_RANGE, Math.min(CENTER + ANCHOR_RANGE, m.anchor));

  m.velocity += -m.velocity * VEL_DAMP * DT + gauss(m) * MID_VOL * params.vol * VEL_DAMP * sq;
  m.mid += (KAPPA * (m.anchor - m.mid) + m.velocity) * DT;

  const near = Math.exp(-(((probe.level - m.mid) / 20) ** 2)) * probe.strength;
  m.mid += (probe.level - m.mid) * PROBE_PULL * near * DT;
  m.mid = Math.max(LEVELS * 0.2, Math.min(LEVELS * 0.8, m.mid));

  m.realisedVol += (Math.abs(m.velocity) - m.realisedVol) * 0.05;
  m.inventory *= Math.exp(-INV_DECAY * DT);

  const reservation = m.mid - m.inventory * SKEW;
  const half = params.spread * (HALF_SPREAD + VOL_SPREAD * m.realisedVol) * (1 + BREATH * Math.sin(m.time * 0.7))
    + Math.abs(m.inventory) * 0.15 + PROBE_WIDEN * near;
  m.bidQuote = reservation - Math.max(half, 0.6);
  m.askQuote = reservation + Math.max(half, 0.6);

  for (let i = 0; i < LEVELS; i += 1) {
    const dist = i < m.bidQuote ? m.bidQuote - i : i > m.askQuote ? i - m.askQuote : -1;
    if (dist < 0) {
      m.depth[i] -= m.depth[i] * Math.min(1, SPREAD_DRAIN * DT);
      continue;
    }
    const target = PEAK * (1 - Math.exp(-dist / DEPTH_RAMP)) * Math.exp(-dist / DEPTH_DECAY) * interest(m, i);
    m.depth[i] += (target - m.depth[i]) * REFILL * DT + gauss(m) * JITTER * sq;
    if (probe.strength > 0) {
      const eat = Math.min(1, PROBE_EAT * probe.strength * Math.exp(-(((i - probe.level) / PROBE_WIDTH) ** 2)) * DT);
      m.hits[i] += m.depth[i] * eat;
      m.depth[i] -= m.depth[i] * eat;
    }
    m.depth[i] = Math.max(0, m.depth[i]);
  }

  const drift = Math.tanh((m.anchor - m.mid) * 0.3);
  const side = () => (rand(m) < 0.5 + 0.3 * drift ? 1 : -1);
  if (rand(m) < EVENT_RATE * params.eventRate * DT) {
    print(m, side(), MEAN_SIZE * -Math.log(1 - rand(m)), (f) => Math.min(1.6, Math.max(0.3, (f / MEAN_SIZE) * 0.6)));
  }
  if (rand(m) < SWEEP_RATE * Math.sqrt(params.eventRate) * DT) {
    print(m, side(), SWEEP_SIZE * (0.7 + 0.6 * rand(m)), () => 2.5);
  }

  m.busClock += params.bus * DT;
  if (m.busClock >= BUS_PERIOD) {
    m.busClock = 0;
    m.busLeft = BUS_COUNT;
  }
  m.busTimer -= DT;
  if (m.busLeft > 0 && m.busTimer <= 0) {
    print(m, m.busLeft % 2 ? 1 : -1, BUS_SIZE, () => 0.5);
    m.busLeft -= 1;
    m.busTimer = BUS_GAP;
  }

  writeRow(m, reservation);
  m.printRate += (m.printed / DT - m.printRate) * (1 - Math.exp(-DT / 1.5));
  m.printed = 0;
  m.pulses = m.pulses.filter((p) => m.time - p.born < PULSE_LIFE);
  m.tick += 1;
}

function writeRow(m, reservation) {
  const row = m.tick % HISTORY;
  const base = row * LEVELS * 4;
  for (let i = 0; i < LEVELS; i += 1) {
    const o = base + i * 4;
    const bid = i < reservation;
    m.book[o] = bid ? m.depth[i] : 0;
    m.book[o + 1] = bid ? 0 : m.depth[i];
    m.book[o + 2] = Math.min(1, m.hits[i] / MEAN_SIZE);
    m.book[o + 3] = 0;
    m.hits[i] = 0;
  }
  const s = row * 4;
  // The spine is the book's own mid, between the quotes; m.mid is the fair value under it.
  m.spine[s] = reservation / (LEVELS - 1) - 0.5;
  m.spine[s + 1] = m.bidQuote / (LEVELS - 1) - 0.5;
  m.spine[s + 2] = m.askQuote / (LEVELS - 1) - 0.5;
  m.spine[s + 3] = Math.min(1, m.flow / MEAN_SIZE);
  m.flow = 0;
}

// probe = { level, strength }: the pointer's price level and how hard it presses (0..1).
// Returns how many rows were written, so the caller uploads only those.
export function stepMarket(m, dt, params, probe) {
  m.acc += dt;
  let rows = 0;
  while (m.acc >= DT) {
    m.acc -= DT;
    tick(m, params, probe);
    rows += 1;
  }
  return rows;
}

// Fills the whole history so the first frame already shows a surface.
export function prewarm(m, params) {
  const idle = { level: 0, strength: 0 };
  for (let i = 0; i < HISTORY; i += 1) tick(m, params, idle);
}

// Newest row that is safe to sample: the row after it is the oldest, half overwritten.
export function headTick(m) {
  return m.tick - 2 + m.acc * TICK_HZ;
}

// Mid as grid x, a given number of ticks back from the head, interpolated.
export function midAt(m, ageTicks) {
  const at = headTick(m) - ageTicks;
  const i0 = Math.floor(at);
  const w = at - i0;
  const a = m.spine[(((i0 % HISTORY) + HISTORY) % HISTORY) * 4];
  const b = m.spine[((((i0 + 1) % HISTORY) + HISTORY) % HISTORY) * 4];
  return a + (b - a) * w + 0.5;
}
