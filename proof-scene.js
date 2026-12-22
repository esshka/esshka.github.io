/*
  /Users/esshka/hireme/proof-scene.js
  Draws the forest: turns each search's state into branch and point buffers.
  Holds GL objects only; the searches and their timing live in proof.js.
  RELEVANT FILES: proof.js, proof-sim.js, proof-shaders.js, gl-util.js
*/

import { createProgram, uniformLocations } from './gl-util.js';
import {
  BACKDROP_UNIFORMS, BRANCH_UNIFORMS, POINT_UNIFORMS, backdropShaders, branchShaders, pointShaders,
} from './proof-shaders.js';

const SEGMENTS = 20;
const GEOMETRY = 14; // floats per branch that never change: four curve points, depth, length
const STATE = 8;
const POINT = 8;
const EMBER_LIFE = 3.5;
const FLASH_LIFE = 0.9;

const clamp01 = (v) => Math.max(0, Math.min(1, v));
const easeOut = (t) => 1 - (1 - t) ** 2.2;
const since = (sim, at) => sim.time - at; // -Infinity until it happens

function branchGeometry(nodes) {
  return new Float32Array(nodes.flatMap((n) => [...n.curve.flat(), n.depth, n.len]));
}

// Branches thicken with what they carry, as real ones do.
const girth = (mass) => 0.0085 + 0.0045 * Math.sqrt(mass);

function branchState(sim, out) {
  const halted = sim.answer >= 0 ? clamp01(since(sim, sim.solvedAt) / 1.5) : 0;
  sim.nodes.forEach((n, i) => {
    const age = Math.min(sim.time, sim.solvedAt) - sim.born[i];
    const grown = age > 0 ? easeOut(clamp01(age / n.growTime)) : 0;
    const dead = clamp01(since(sim, sim.refutedAt[i]) / 0.15);
    const flash = dead * Math.exp(-Math.max(since(sim, sim.refutedAt[i]), 0) / 0.45);
    const proven = clamp01(since(sim, sim.provenAt[i]) / 0.35);
    const parentMass = n.parent < 0 ? sim.mass[i] : sim.mass[n.parent];
    const wide = 1 + proven * 0.35;
    out.set([
      grown,
      girth(Math.min(parentMass, sim.mass[i] + 6)) * wide,
      girth(sim.mass[i]) * wide,
      grown < 1 ? 1 - halted : 0,
      (1 - dead) * (1 - proven) * (1 - halted * 0.7),
      dead * (1 - halted * 0.35),
      flash,
      proven,
    ], i * STATE);
  });
}

function pointState(sim, colors, out) {
  let count = 0;
  const add = (x, y, z, radius, rgb, light, square = 0) => {
    out.set([x, y, z, radius, rgb[0] * light, rgb[1] * light, rgb[2] * light, square], count * POINT);
    count += 1;
  };
  const halted = sim.answer >= 0 ? clamp01(since(sim, sim.solvedAt) / 1.5) : 0;

  sim.nodes.forEach((n, i) => {
    const arrived = Math.min(sim.time, sim.solvedAt) - sim.born[i] - n.growTime;
    if (arrived < -1e-6) return; // the answer arrives at solvedAt exactly, give or take rounding
    const [x, y, z] = n.pos;
    const refuted = since(sim, sim.refutedAt[i]);
    const proven = clamp01(since(sim, sim.provenAt[i]) / 0.35);

    if (i === sim.answer) {
      // The square that closes a written proof.
      const t = since(sim, sim.solvedAt);
      add(x, y, z, 0.085 * easeOut(clamp01(t / 0.5)), [1, 1, 1], 1.5 + 5 * Math.exp(-t / 0.6), 1);
    } else if (proven > 0) {
      add(x, y, z, 0.028, [1, 1, 1], 0.7 * proven);
    } else if (refuted < 0) {
      add(x, y, z, 0.022, [0.6, 0.72, 0.9], 0.8 * (1 - halted * 0.7));
    } else if (!n.kids.length) {
      if (refuted < FLASH_LIFE) add(x, y, z, 0.036, colors.refuted, 3.5 * (1 - refuted / FLASH_LIFE) ** 2);
      if (refuted < EMBER_LIFE) {
        // Each dead end lets go of one ember.
        const life = refuted / EMBER_LIFE;
        const drift = Math.sin(refuted * 1.7 + i) * 0.22 * life;
        add(x + drift, y - 0.12 * refuted - 0.16 * refuted ** 2, z, 0.018, colors.refuted, 2.2 * (1 - life) ** 1.5);
      }
    }
  });
  return count;
}

export function createProofScene(gl, directOutput, maxNodes) {
  const build = (make, names) => {
    const { vs, fs } = make(directOutput);
    const program = createProgram(gl, vs, fs);
    return program && { program, u: uniformLocations(gl, program, names) };
  };
  const backdrop = build(backdropShaders, BACKDROP_UNIFORMS);
  const branch = build(branchShaders, BRANCH_UNIFORMS);
  const point = build(pointShaders, POINT_UNIFORMS);
  if (!backdrop || !branch || !point) return null;

  const buffer = (data, usage) => {
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, data, usage);
    return vbo;
  };
  const attributes = (vbo, stride, divisor, list) => {
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    let offset = 0;
    list.forEach(([location, size]) => {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride * 4, offset * 4);
      gl.vertexAttribDivisor(location, divisor);
      offset += size;
    });
  };

  const strip = buffer(new Float32Array(
    Array.from({ length: SEGMENTS + 1 }, (_, i) => [i / SEGMENTS, -1, i / SEGMENTS, 1]).flat(),
  ), gl.STATIC_DRAW);
  const quad = buffer(new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);

  const stateData = new Float32Array(maxNodes * STATE);
  const pointData = new Float32Array(maxNodes * 2 * POINT);
  const stateVbo = buffer(stateData, gl.DYNAMIC_DRAW);
  const pointVbo = buffer(pointData, gl.DYNAMIC_DRAW);

  const emptyVao = gl.createVertexArray();
  const pointVao = gl.createVertexArray();
  gl.bindVertexArray(pointVao);
  attributes(quad, 2, 0, [[0, 2]]);
  attributes(pointVbo, POINT, 1, [[1, 4], [2, 4]]);
  gl.bindVertexArray(null);

  const meshes = new Map(); // search -> its branch geometry

  function meshFor(sim) {
    if (meshes.has(sim)) return meshes.get(sim);
    const vbo = buffer(branchGeometry(sim.nodes), gl.STATIC_DRAW);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    attributes(strip, 2, 0, [[0, 2]]);
    attributes(vbo, GEOMETRY, 1, [[1, 3], [2, 3], [3, 3], [4, 3], [5, 2]]);
    attributes(stateVbo, STATE, 1, [[6, 4], [7, 4]]);
    gl.bindVertexArray(null);
    meshes.set(sim, { vao, vbo });
    return meshes.get(sim);
  }

  function forget(sim) {
    const mesh = meshes.get(sim);
    if (!mesh) return;
    gl.deleteVertexArray(mesh.vao);
    gl.deleteBuffer(mesh.vbo);
    meshes.delete(sim);
  }

  function setView({ program, u }, frame, tree) {
    gl.useProgram(program);
    gl.uniform1f(u.uTime, frame.time);
    gl.uniform1f(u.uSway, frame.sway);
    gl.uniform1f(u.uYaw, frame.yaw);
    gl.uniform2f(u.uOffset, tree.x, tree.z);
    gl.uniform2fv(u.uFocal, frame.view.focal);
    gl.uniform1f(u.uDist, frame.view.dist);
    gl.uniform2fv(u.uRoot, frame.view.root);
    gl.uniform3fv(u.uPointer, frame.pointer);
    gl.uniform1f(u.uAspect, frame.view.aspect);
    gl.uniform2f(u.uRes, frame.width, frame.height);
    gl.uniform1f(u.uDim, tree.dim);
    gl.uniform1f(u.uFade, frame.fade);
  }

  function drawTree(frame, tree) {
    const { sim } = tree;
    const { vao } = meshFor(sim);
    branchState(sim, stateData);
    gl.bindBuffer(gl.ARRAY_BUFFER, stateVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, stateData, 0, sim.nodes.length * STATE);
    setView(branch, frame, tree);
    gl.uniform3fv(branch.u.uProof, frame.colors.proof);
    gl.uniform3fv(branch.u.uRefuted, frame.colors.refuted);
    gl.bindVertexArray(vao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, (SEGMENTS + 1) * 2, sim.nodes.length);

    const count = pointState(sim, frame.colors, pointData);
    gl.bindBuffer(gl.ARRAY_BUFFER, pointVbo);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, pointData, 0, count * POINT);
    setView(point, frame, tree);
    gl.bindVertexArray(pointVao);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
  }

  function draw(frame, trees) {
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.useProgram(backdrop.program);
    gl.uniform3fv(backdrop.u.uBg, frame.bg);
    gl.uniform3fv(backdrop.u.uGlow, frame.glow);
    gl.uniform2f(backdrop.u.uGlowAt, frame.view.root[0], frame.view.root[1] + 0.9);
    gl.uniform2f(backdrop.u.uInvRes, 1 / frame.width, 1 / frame.height);
    gl.uniform1f(backdrop.u.uAspect, frame.view.aspect);
    gl.uniform1f(backdrop.u.uFade, frame.fade);
    gl.bindVertexArray(emptyVao);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    trees.forEach((tree) => drawTree(frame, tree));
    gl.disable(gl.BLEND);
    gl.bindVertexArray(null);
  }

  return { draw, forget };
}
