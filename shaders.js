/*
  /Users/esshka/hireme/shaders.js
  GLSL shared by every scene: the fullscreen triangle, the tone-map finish, the
  dual-filter bloom chain and the final composite.
  RELEVANT FILES: bloom.js, terrain-shaders.js, webgl.js
*/

// Fullscreen triangle from gl_VertexID: no vertex buffer at all.
export const FULLSCREEN_VS = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

export const EXPOSURE = 1.1;

// Exponential tone map, then interleaved-gradient-noise dither so the dark
// background does not band in 8-bit output.
export const FINISH = `
vec3 finish(vec3 hdr, float fade) {
  vec3 col = vec3(1.0) - exp(-hdr * ${EXPOSURE.toFixed(2)});
  float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
  return (col + (ign - 0.5) / 255.0) * fade;
}`;

// Dual-filter bloom (Bjørge, SIGGRAPH 2015): cheap wide blur via a mip chain.
export const BLOOM_DOWN_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uSrcTexel;
uniform vec2 uInvDst;
uniform float uKaris; // 1 on the first pass: luma-weighting stops single bright pixels flickering
out vec4 outColor;

vec3 tap(vec2 uv, inout float wsum) {
  vec3 c = texture(uSrc, uv).rgb;
  float w = mix(1.0, 1.0 / (1.0 + dot(c, vec3(0.2126, 0.7152, 0.0722))), uKaris);
  wsum += w;
  return c * w;
}

void main() {
  vec2 uv = gl_FragCoord.xy * uInvDst;
  vec2 h = uSrcTexel;
  float wsum = 0.0;
  vec3 s = tap(uv, wsum) * 4.0;
  wsum *= 4.0;
  s += tap(uv - h, wsum);
  s += tap(uv + h, wsum);
  s += tap(uv + vec2(h.x, -h.y), wsum);
  s += tap(uv - vec2(h.x, -h.y), wsum);
  outColor = vec4(s / wsum, 1.0);
}`;

export const BLOOM_UP_FS = `#version 300 es
precision highp float;
uniform sampler2D uSrc;
uniform vec2 uSrcTexel;
uniform vec2 uInvDst;
out vec4 outColor;

void main() {
  vec2 uv = gl_FragCoord.xy * uInvDst;
  vec2 h = uSrcTexel;
  vec3 s = texture(uSrc, uv + vec2(-2.0 * h.x, 0.0)).rgb
         + texture(uSrc, uv + vec2(2.0 * h.x, 0.0)).rgb
         + texture(uSrc, uv + vec2(0.0, -2.0 * h.y)).rgb
         + texture(uSrc, uv + vec2(0.0, 2.0 * h.y)).rgb
         + (texture(uSrc, uv + vec2(-h.x, h.y)).rgb
          + texture(uSrc, uv + vec2(h.x, h.y)).rgb
          + texture(uSrc, uv + vec2(h.x, -h.y)).rgb
          + texture(uSrc, uv + vec2(-h.x, -h.y)).rgb) * 2.0;
  outColor = vec4(s / 12.0, 1.0);
}`;

export const COMPOSITE_FS = `#version 300 es
precision highp float;
uniform sampler2D uScene;
uniform sampler2D uBloom;
uniform vec2 uInvDst;
uniform float uBloomNorm; // 1 / level count: each upsample pass adds a full copy
uniform float uFade;
out vec4 outColor;

// A lerp, not an add: bloom redistributes energy instead of inventing it.
const float BLOOM_MIX = 0.2;
${FINISH}

void main() {
  vec2 uv = gl_FragCoord.xy * uInvDst;
  vec3 scene = texture(uScene, uv).rgb;
  vec3 bloom = texture(uBloom, uv).rgb * uBloomNorm;
  outColor = vec4(finish(mix(scene, bloom, BLOOM_MIX), uFade), 1.0);
}`;
