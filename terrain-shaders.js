/*
  /Users/esshka/hireme/terrain-shaders.js
  GLSL for the order-book terrain. Grid space g: x = price (0..1 across the
  levels), y = age (0 = now at the front edge, 1 = oldest at the horizon).
  Only the spine (while trades print) and the pulses go above 1.0, so bloom
  picks out events and leaves the contours sharp.
  RELEVANT FILES: webgl.js, market-sim.js, shaders.js
*/

import { LEVELS, HISTORY, MAX_PULSES, TICK_HZ } from './market-sim.js';
import { FINISH } from './shaders.js';

// Shared by both stages so the per-pixel height matches the displaced mesh.
const COMMON = `
precision highp float;
uniform sampler2D uBook;   // RGBA per (level, tick): bid depth, ask depth, liquidity taken
uniform sampler2D uSpine;  // RGBA per tick: mid, best bid, best ask, print intensity
uniform float uHead;       // newest safe tick, ring-relative, fractional for smooth scroll
uniform float uAgeSpan;    // ticks from the front edge to the horizon
uniform vec2 uWorld;       // half-width in x, length in z
uniform float uHeight;
uniform float uTime;
uniform float uWave;
uniform vec3 uProbe;       // world x, world z, strength

const float LEVELS = ${LEVELS}.0;
const float HISTORY = ${HISTORY}.0;

vec2 bookUV(vec2 g) {
  return vec2((g.x * (LEVELS - 1.0) + 0.5) / LEVELS, (uHead - g.y * uAgeSpan + 0.5) / HISTORY);
}

vec3 worldAt(vec2 g) {
  return vec3((g.x - 0.5) * 2.0 * uWorld.x, 0.0, -g.y * uWorld.y);
}

float heightAt(vec2 g) {
  vec4 b = texture(uBook, bookUV(g));
  float h = uHeight * pow(max(b.r + b.g, 0.0), 0.8);
  vec2 p = worldAt(g).xz;
  // Two coherent sources: their fringes show up as interference in the isolines.
  float r1 = length(p - vec2(-5.0, -7.0));
  float r2 = length(p - vec2(5.0, -7.0));
  h += uWave * 0.09 * (sin(r1 * 2.4 - uTime * 2.2) + sin(r2 * 2.4 - uTime * 2.2));
  vec2 dp = p - uProbe.xy;
  return h * (1.0 - 0.55 * uProbe.z * exp(-dot(dp, dp) / 1.4));
}
`;

const TERRAIN_VS = `#version 300 es
${COMMON}
in vec2 aGrid;
uniform mat4 uViewProj;
out vec2 vGrid;
out vec3 vWorld;

void main() {
  vec3 p = worldAt(aGrid);
  p.y = heightAt(aGrid);
  vGrid = aGrid;
  vWorld = p;
  gl_Position = uViewProj * vec4(p, 1.0);
}`;

const TERRAIN_FS = `
${COMMON}
in vec2 vGrid;
in vec3 vWorld;
uniform vec3 uBid;
uniform vec3 uAsk;
uniform vec3 uBg;          // background in pre-tone-map units
uniform vec3 uCamPos;
uniform float uContour;
uniform float uSweep;
uniform float uBus;
uniform float uFade;
uniform vec4 uPulseA[${MAX_PULSES}]; // glider xz, shockwave centre xz
uniform vec4 uPulseB[${MAX_PULSES}]; // shockwave radius, strength, life, side
uniform int uPulseCount;
out vec4 outColor;

const float TICK_HZ = ${TICK_HZ}.0;
const float CONTOURS = 9.0;
const vec3 SPINE = vec3(0.85, 0.92, 1.0);
const vec3 OBSIDIAN = vec3(0.035, 0.042, 0.055);

// Anti-aliased line on every integer of coord, widthPx wide. Fades out before
// neighbouring lines get closer than a few pixels, so distance never turns to moire.
float aaLine(float coord, float widthPx) {
  float w = fwidth(coord);
  float d = abs(fract(coord - 0.5) - 0.5) / max(w, 1e-5);
  return (1.0 - smoothstep(widthPx * 0.5, widthPx * 0.5 + 1.0, d)) * (1.0 - smoothstep(0.2, 0.5, w));
}

void main() {
  vec2 g = vGrid;
  vec2 uv = bookUV(g);
  vec4 b = texture(uBook, uv);
  vec4 sp = texture(uSpine, vec2(0.5, uv.y)) + vec4(0.5, 0.5, 0.5, 0.0);
  float depth = b.r + b.g;
  float h = heightAt(g);

  vec2 e = vec2(1.0 / LEVELS, 1.0 / uAgeSpan);
  float hx = heightAt(g + vec2(e.x, 0.0)) - heightAt(g - vec2(e.x, 0.0));
  float hz = heightAt(g + vec2(0.0, e.y)) - heightAt(g - vec2(0.0, e.y));
  vec3 n = normalize(vec3(-hx / (4.0 * e.x * uWorld.x), 1.0, hz / (2.0 * e.y * uWorld.y)));
  vec3 v = normalize(uCamPos - vWorld);
  // Key light from the horizon, soft fill from behind the camera.
  float diff = max(dot(n, normalize(vec3(-0.35, 0.75, -0.55))), 0.0)
             + 0.35 * max(dot(n, normalize(vec3(0.3, 0.6, 0.7))), 0.0);
  float rim = pow(1.0 - max(dot(n, v), 0.0), 4.0);

  vec3 tint = mix(uBid, uAsk, smoothstep(-0.004, 0.004, g.x - sp.r));
  vec3 col = OBSIDIAN * (0.4 + 0.9 * diff);
  col += tint * (0.012 + 0.28 * pow(depth, 1.3)) * (0.5 + 0.7 * diff);
  col += tint * rim * 0.18 * smoothstep(0.02, 0.2, depth);
  col += tint * b.b * 0.45;

  // Contours sit at half-steps so the flat spread floor carries no line.
  float lc = h / (uHeight / (CONTOURS * uContour)) - 0.5;
  float sweepZ = 4.0 - mod(uTime * 5.0, uWorld.y + 8.0);
  float sweep = uSweep * exp(-pow((vWorld.z - sweepZ) / 0.5, 2.0));
  // Near-empty floor only carries noise; keep it line-free unless the wave mode is drawing there.
  float far = (1.0 - smoothstep(0.35, 0.8, g.y)) * max(smoothstep(0.03, 0.1, depth), uWave);
  col += tint * (aaLine(lc, 1.0) * 0.24 + aaLine(lc / 5.0, 1.4) * 0.34) * (far + 2.5 * sweep);

  // Micro-grid: every 8 price levels across, every second of history along.
  vec2 gc = vec2(g.x * LEVELS / 8.0, g.y * uAgeSpan / TICK_HZ);
  col += vec3(0.55, 0.62, 0.75) * max(aaLine(gc.x, 0.8), aaLine(gc.y, 0.8)) * 0.035;

  // Grazing triangles can give fwidth 0; a NaN here would spread through the bloom chain.
  float px = max(fwidth(g.x), 1e-5);
  float dm = abs(g.x - sp.r) / px;
  col += SPINE * exp(-dm * dm * 0.35) * (0.55 + 1.6 * sp.a);
  float dq = min(abs(g.x - sp.g), abs(g.x - sp.b)) / px;
  float quote = exp(-dq * dq * 0.5);
  float dash = step(0.55, fract(g.y * uAgeSpan / 6.0 - uTime * 2.0));
  col += tint * quote * (0.3 + uBus * dash * 1.1);

  float pxWorld = max(length(fwidth(vWorld.xz)), 0.03);
  for (int i = 0; i < ${MAX_PULSES}; i++) {
    if (i >= uPulseCount) break;
    vec4 a = uPulseA[i];
    vec4 p = uPulseB[i];
    vec3 pc = p.w > 0.0 ? uAsk : uBid;
    // Pulses born just ahead of the camera would flash under the hero copy.
    float energy = p.y * p.z * mix(0.3, 1.0, smoothstep(3.0, 7.0, length(vWorld - uCamPos)));
    vec2 dg = vWorld.xz - a.xy;
    float d2 = dot(dg, dg);
    col += mix(vec3(1.0), pc, 0.35) * (exp(-d2 / 0.012) * 5.0 + exp(-d2 / 0.25) * 0.5) * energy;
    float dr = (length(vWorld.xz - a.zw) - p.x) / max(pxWorld * 1.2, 0.05);
    col += pc * exp(-dr * dr - p.x * 0.25) * energy * 0.35;
  }

  float dp = (length(vWorld.xz - uProbe.xy) - 0.9) / pxWorld;
  col += vec3(0.8, 0.88, 1.0) * exp(-dp * dp) * 0.35 * uProbe.z;

  float vis = exp(-length(vWorld - uCamPos) * 0.026)
            * (1.0 - smoothstep(0.72, 0.98, g.y))
            * smoothstep(0.0, 0.1, g.x) * smoothstep(1.0, 0.9, g.x);
  col = mix(uBg, col, vis);

#ifdef DIRECT_OUTPUT
  outColor = vec4(finish(col, uFade), 1.0);
#else
  outColor = vec4(col, 1.0);
#endif
}`;

// Without float render targets there is no bloom; the terrain tone-maps itself.
export function terrainShaders(directOutput) {
  const head = `#version 300 es\n${directOutput ? '#define DIRECT_OUTPUT\n' : ''}`;
  return { vs: TERRAIN_VS, fs: `${head}${TERRAIN_FS.replace('out vec4 outColor;', `out vec4 outColor;\n${FINISH}`)}` };
}

export const TERRAIN_UNIFORMS = [
  'uBook', 'uSpine', 'uHead', 'uAgeSpan', 'uWorld', 'uHeight', 'uTime', 'uWave', 'uProbe', 'uViewProj',
  'uBid', 'uAsk', 'uBg', 'uCamPos', 'uContour', 'uSweep', 'uBus', 'uFade', 'uPulseA', 'uPulseB', 'uPulseCount',
];
