/*
  /Users/esshka/hireme/proof-shaders.js
  GLSL for the proof forest: backdrop glow, branches (bezier ribbons) and
  points (joints, embers, the end-of-proof square). All light is additive.
  RELEVANT FILES: proof-scene.js, shaders.js
*/

import { FINISH, FULLSCREEN_VS } from './shaders.js';

const output = (direct) => `
out vec4 outColor;
${direct ? FINISH : ''}
void emit(vec3 light) {
  outColor = vec4(${direct ? 'finish(light, uFade)' : 'light'}, 1.0);
}`;

// Wind, turn, perspective, then a slight lean toward the pointer. Branches and
// points share it, so joints never come loose.
const PLACE = `
uniform float uTime;
uniform float uSway;
uniform float uYaw;
uniform vec2 uOffset;   // x, z of this tree in the forest
uniform vec2 uFocal;    // x already divided by aspect
uniform float uDist;
uniform vec2 uRoot;     // where the trunk meets the frame, NDC
uniform vec3 uPointer;  // NDC, strength
uniform float uAspect;

vec4 place(vec3 p) {
  float h = max(p.y, 0.0) * 0.1;
  p.x += (sin(uTime * 0.55 + p.y * 0.3 + uOffset.x) + 0.4 * sin(uTime * 1.3 + p.x * 0.9)) * h * h * 0.16 * uSway;
  p.z += sin(uTime * 0.43 + p.x * 0.5) * h * h * 0.3 * uSway;
  float c = cos(uYaw), s = sin(uYaw);
  p.xz = vec2(c * p.x + s * p.z, c * p.z - s * p.x) + uOffset;
  float w = uDist - p.z;
  vec2 ndc = uRoot + p.xy * uFocal / w;
  vec2 d = (uPointer.xy - ndc) * vec2(uAspect, 1.0);
  ndc += (uPointer.xy - ndc) * 0.1 * h * uPointer.z * exp(-dot(d, d) * 7.0);
  return vec4(ndc * w, 0.0, w);
}`;

export const BACKDROP_UNIFORMS = ['uBg', 'uGlow', 'uGlowAt', 'uInvRes', 'uAspect', 'uFade'];
export const BRANCH_UNIFORMS = [
  'uTime', 'uSway', 'uYaw', 'uOffset', 'uFocal', 'uDist', 'uRoot', 'uPointer', 'uAspect', 'uRes', 'uDim', 'uProof',
  'uRefuted', 'uFade',
];
export const POINT_UNIFORMS = [
  'uTime', 'uSway', 'uYaw', 'uOffset', 'uFocal', 'uDist', 'uRoot', 'uPointer', 'uAspect', 'uRes', 'uDim', 'uFade',
];

export const backdropShaders = (direct) => ({
  vs: FULLSCREEN_VS,
  fs: `#version 300 es
precision highp float;
uniform vec3 uBg;
uniform vec3 uGlow;
uniform vec2 uGlowAt;
uniform vec2 uInvRes;
uniform float uAspect;
uniform float uFade;
${output(direct)}
void main() {
  vec2 d = (gl_FragCoord.xy * uInvRes * 2.0 - 1.0 - uGlowAt) * vec2(uAspect, 1.0);
  emit(uBg + uGlow * exp(-dot(d, d) * 1.1));
}`,
});

export const branchShaders = (direct) => ({
  vs: `#version 300 es
precision highp float;
layout(location = 0) in vec2 aStrip;  // t along the branch, side
layout(location = 1) in vec3 aP0;
layout(location = 2) in vec3 aP1;
layout(location = 3) in vec3 aP2;
layout(location = 4) in vec3 aP3;
layout(location = 5) in vec2 aSpan;   // depth, length
layout(location = 6) in vec4 aGrow;   // grown 0-1, start width, end width, tip light
layout(location = 7) in vec4 aState;  // open, refuted, refutation flash, proven
uniform vec2 uRes;
${PLACE}
out vec3 vAcross;  // side, half width px, coverage of a sub-pixel branch
out vec3 vAlong;   // t, depth + t, world length so far
flat out vec4 vState;
flat out vec2 vGrow;

vec3 bezier(float t) {
  float k = 1.0 - t;
  return k * k * k * aP0 + 3.0 * k * k * t * aP1 + 3.0 * k * t * t * aP2 + t * t * t * aP3;
}

void main() {
  float t = aStrip.x * aGrow.x;
  vec4 at = place(bezier(t));
  vec4 a = place(bezier(max(t - 0.02, 0.0)));
  vec4 b = place(bezier(min(t + 0.02, 1.0)));
  vec2 dir = (b.xy / b.w - a.xy / a.w) * uRes;
  dir /= max(length(dir), 1e-5);

  float width = mix(aGrow.y, aGrow.z, t) * uFocal.y / at.w * uRes.y * 0.25;
  float px = max(width, 0.6);
  float pad = px + 1.0;
  at.xy += vec2(-dir.y, dir.x) * aStrip.y * pad * 2.0 / uRes * at.w;
  gl_Position = at;
  vAcross = vec3(aStrip.y * pad, px, min(width / px, 1.0));
  vAlong = vec3(t, aSpan.x + t, t * aSpan.y);
  vState = aState;
  vGrow = aGrow.xw;
}`,
  fs: `#version 300 es
precision highp float;
in vec3 vAcross;
in vec3 vAlong;
flat in vec4 vState;
flat in vec2 vGrow;
uniform float uTime;
uniform float uDim;
uniform float uFade;
uniform vec3 uProof;
uniform vec3 uRefuted;
${output(direct)}
const vec3 OPEN = vec3(0.42, 0.52, 0.68);

void main() {
  float edge = smoothstep(vAcross.y + 0.7, vAcross.y - 0.7, abs(vAcross.x)) * vAcross.z;
  // Round the branch: brighter down the middle.
  float body = 0.65 + 0.35 * (1.0 - pow(min(abs(vAcross.x) / vAcross.y, 1.0), 2.0));

  // An abandoned branch is dotted, so red and green are never the only signal.
  float dots = smoothstep(0.25, 0.45, abs(fract(vAlong.z * 5.0) - 0.5) * 2.0);
  vec3 dead = uRefuted * (0.3 * mix(1.0, dots, 1.0 - vState.z) + vState.z * 1.5);

  // Sap: light that keeps climbing from the root to the answer.
  float sap = pow(0.5 + 0.5 * sin(vAlong.y * 0.9 - uTime * 1.5), 10.0);
  vec3 proven = uProof * (1.1 + 1.8 * sap) + vec3(0.25) * sap;

  vec3 light = OPEN * vState.x * 0.95 + dead * vState.y + proven * vState.w;
  light += vec3(0.9, 0.95, 1.0) * vGrow.y * exp(-(vGrow.x - vAlong.x) * 9.0) * 1.6;
  emit(light * edge * body * uDim);
}`,
});

export const pointShaders = (direct) => ({
  vs: `#version 300 es
precision highp float;
layout(location = 0) in vec2 aCorner;
layout(location = 1) in vec4 aAt;     // position, radius (world)
layout(location = 2) in vec4 aLight;  // colour, 1 for a square
uniform vec2 uRes;
${PLACE}
out vec2 vCorner;
out float vRadius;
flat out vec4 vLight;

void main() {
  vec4 at = place(aAt.xyz);
  float px = max(aAt.w * uFocal.y / at.w * uRes.y * 0.5, 0.8);
  at.xy += aCorner * (px + 1.0) * 2.0 / uRes * at.w;
  gl_Position = at;
  vCorner = aCorner * (px + 1.0);
  vRadius = px;
  vLight = aLight;
}`,
  fs: `#version 300 es
precision highp float;
in vec2 vCorner;
in float vRadius;
flat in vec4 vLight;
uniform float uDim;
uniform float uFade;
${output(direct)}
void main() {
  float d = mix(length(vCorner), max(abs(vCorner.x), abs(vCorner.y)), vLight.a);
  emit(vLight.rgb * smoothstep(vRadius + 0.7, vRadius - 0.7, d) * uDim);
}`,
});
