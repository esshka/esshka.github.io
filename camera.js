/*
  /Users/esshka/hireme/camera.js
  Terrain camera: view-projection with a horizontal lens shift, and the inverse
  ray that turns a pointer position into a point on the ground.
  RELEVANT FILES: webgl.js
*/

const NEAR = 0.1;
const FAR = 120;

const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const normalize = (v) => {
  const len = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / len, v[1] / len, v[2] / len];
};
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

// Looks down -z at yaw 0 so that +x stays screen-right. pitch > 0 tilts down.
// shiftX slides the image sideways in NDC: the focal point moves off-centre
// while the perspective stays that of a camera aimed straight at it.
export function createCamera({ eye, yaw, pitch, tanHalfV, aspect, shiftX }) {
  const fwd = [Math.sin(yaw) * Math.cos(pitch), -Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch)];
  const right = normalize(cross(fwd, [0, 1, 0]));
  const up = cross(right, fwd);

  const view = [
    right[0], up[0], -fwd[0], 0,
    right[1], up[1], -fwd[1], 0,
    right[2], up[2], -fwd[2], 0,
    -dot(right, eye), -dot(up, eye), dot(fwd, eye), 1,
  ];
  const f = 1 / tanHalfV;
  const proj = [
    f / aspect, 0, 0, 0,
    0, f, 0, 0,
    -shiftX, 0, (FAR + NEAR) / (NEAR - FAR), -1,
    0, 0, (2 * FAR * NEAR) / (NEAR - FAR), 0,
  ];

  const viewProj = new Float32Array(16);
  for (let c = 0; c < 4; c += 1) {
    for (let r = 0; r < 4; r += 1) {
      let sum = 0;
      for (let k = 0; k < 4; k += 1) sum += proj[k * 4 + r] * view[c * 4 + k];
      viewProj[c * 4 + r] = sum;
    }
  }
  return { eye, fwd, right, up, tanHalfV, aspect, shiftX, viewProj };
}

// World [x, z] where the ray through NDC (x, y) meets the plane y = planeY, or null above the horizon.
export function groundHit(cam, ndcX, ndcY, planeY) {
  const sx = (ndcX - cam.shiftX) * cam.tanHalfV * cam.aspect;
  const sy = ndcY * cam.tanHalfV;
  const dir = [0, 1, 2].map((i) => cam.fwd[i] + cam.right[i] * sx + cam.up[i] * sy);
  if (dir[1] > -1e-4) return null;
  const t = (planeY - cam.eye[1]) / dir[1];
  return [cam.eye[0] + dir[0] * t, cam.eye[2] + dir[2] * t];
}
