// Live structures (docs/physics-v2.md, step 4): any plant matter near the body, as a frame (src/frame.js) with a Ritz
// basis, pushed by the body each frame. No three.js and no labels: an owner in the game hands over a segment graph in
// world coordinates with its numbers (src/plant-frame.js sets them), and gets back how to draw each segment and what the
// body feels.
//
// Each frame, for the contacts the body makes:
//   1. the force at each contact is what moves that point out of the body by the end of the frame (projected
//      Gauss–Seidel over the contacts), using the one-step compliance: the residual flexibility (static, the modes
//      left out) plus each mode's response over one step to a force held over it, (1 − cos ωΔt)/ω². So the mass a push
//      has to move is in the force, and the solve agrees with the time step. Each force is capped by what that body part
//      would put in; whatever is left is the body's to take.
//   2. the modes advance exactly with those forces held over the step; the displacement is the modes plus the residual.
//   3. the stresses along the path from each contact to the support (the only elements a point load loads in a tree),
//      with gravity's, against strength: the first element at 1 breaks.
//   4. each segment is drawn as a rigid piece turned by the rotation where it sits, its base carried by its parent
//      (lengths kept), as the game's per-segment turn texture expects.
// Until modes arrive (computed off the main thread) a structure answers quasi-statically: residual = full static.
import * as FR from './frame.js';
import { finishFrame, emptySegments, setWood } from './plant-frame.js';

// spec: { n, par (segment parents, parent-first), ws (Float32Array 7n: x0 y0 z0 x1 y1 z1 r0, world), r1 (n), wood(s) →
// { E G rho MOR tau brittle }, extra (n, kg carried by each segment: foliage), clampRoots (graph roots welded where they
// start), ground(x, z), gone (n, 1 = not there), seed, maxEl }
export function build(spec) {
  const { n, par, ws, r1, gone } = spec, keep = [], map = new Int32Array(n).fill(-1);
  for (let s = 0; s < n; s++) { if (gone && gone[s]) continue; if (par[s] >= 0 && map[par[s]] < 0) continue; map[s] = keep.length; keep.push(s); }
  const m = keep.length, segs = emptySegments(m);
  keep.forEach((s, j) => {
    segs.par[j] = par[s] >= 0 ? map[par[s]] : -1;
    for (let d = 0; d < 3; d++) { segs.p0[j * 3 + d] = ws[s * 7 + d]; segs.p1[j * 3 + d] = ws[s * 7 + 3 + d]; }
    segs.r0[j] = ws[s * 7 + 6]; segs.r1[j] = r1 ? r1[s] : ws[s * 7 + 6]; setWood(segs, j, spec.wood(s));
  });
  const { F, nodesOf } = FR.fromSegments(segs, { maxEl: spec.maxEl ?? 0.3 });
  if (spec.clampRoots) for (let i = 0; i < F.n; i++) if (F.par[i] < 0) for (let d = 0; d < 6; d++) F.sup[i * 6 + d] = Infinity;
  const extra = new Float64Array(F.n);
  if (spec.extra) keep.forEach((s, j) => { const w = spec.extra[s]; if (!w) return; const ids = nodesOf[j].ids; for (let q = 1; q < ids.length; q++) extra[ids[q]] += w / (ids.length - 1); });
  finishFrame(F, extra, { seed: spec.seed ?? 1, ground: spec.ground ?? (() => -Infinity) });
  const T = FR.prepare(F, { extra });
  const S = { n, m, keep, map, segPar: segs.par, ws, F, nodesOf, T, extra, rigid: !T.Fa.ok, Md: null, q: null, v: null, cols: new Map(), force: new Map(), awake: true, quiet: 0, zeta: spec.zeta ?? 0.05,
    a2: new Float32Array(n * 3), qt: new Float32Array(n * 4), D: new Float32Array(n * 4), u: null, broken: [] };
  for (let s = 0; s < n; s++) { S.qt[s * 4 + 3] = 1; for (let d = 0; d < 3; d++) S.a2[s * 3 + d] = ws[s * 7 + d]; }
  S.mid = keep.map((s, j) => { const ids = nodesOf[j].ids; return ids[Math.max(1, ids.length >> 1)]; }); // where each segment's turn is read
  return S;
}

// what the worker needs to compute the modes, and attaching its answer (or computing it here, for tests)
export function modeJob(S, p = 12) { const F = S.F; return { n: F.n, X: F.X, par: F.par, r: F.r, E: F.E, G: F.G, rho: F.rho, sup: F.sup, fnd: F.fnd, extra: S.extra, p }; }
export const runModeJob = FR.runModeJob;
export function attachModes(S, Md) {
  if (!Md || S.rigid) return;
  { let p = 0; while (p < Md.p && Md.w[p] > 1e-3) p++; if (!p) return; Md = { ...Md, p }; } // (only real vibrations)
  S.Md = Md; S.q = new Float64Array(Md.p); S.v = new Float64Array(Md.p);
  if (S.force.size) { const f = staticOf(S); for (let j = 0; j < Md.p; j++) { let s = 0; for (let k = 0; k < Md.n6; k++) s += Md.phi[j * Md.n6 + k] * f.b[k]; S.q[j] = s / Md.w[j] ** 2; } } // start at the static state the contacts hold
}

// unit-load solutions at a node (3 solves, cached): displacement fields for unit forces along x, y, z
function col(S, node) {
  let c = S.cols.get(node); if (c) return c;
  const N6 = S.F.n * 6; c = new Float64Array(3 * N6);
  for (let d = 0; d < 3; d++) { const b = new Float64Array(N6); b[node * 6 + d] = 1; c.set(FR.solve(S.T.Fa, b), d * N6); }
  S.cols.set(node, c); if (S.cols.size > 64) S.cols.delete(S.cols.keys().next().value); return c;
}
// the frame node nearest a point at fraction t along (kept) segment j
function nodeAt(S, j, t) { const N = S.nodesOf[j]; let k = 0; for (let q = 1; q < N.us.length; q++) if (Math.abs(N.us[q] - t) < Math.abs(N.us[k] - t)) k = q; return N.ids[k]; }

// the static field of the current contact forces: displacement (6n) and the load vector
function staticOf(S) {
  const N6 = S.F.n * 6, x = new Float64Array(N6), b = new Float64Array(N6);
  const add = (node, d, fd) => { if (!fd) return; const C = col(S, node); b[node * 6 + d] += fd; for (let k = 0; k < N6; k++) x[k] += fd * C[d * N6 + k]; };
  for (const c of S.force.values()) if (c.f > 0) for (let d = 0; d < 3; d++) add(c.node, d, c.f * c.n[d]);
  for (const l of S.loads || []) for (let d = 0; d < 3; d++) add(l.node, d, l.F[d]);
  return { x, b };
}

// contacts: [{ key, seg (the owner's segment index), t (0..1 along it), n (unit: the way the plant must move), depth (m
// of overlap now; negative: a gap), Fcap (N), Cb (m/N: the body part's own give, in series with the plant's), cap (body
// capsule index) }]. Returns per contact the force applied and
// the overlap left for the body; fills S.broken with any failures this step.
export function step(S, dt, contacts, loads = []) { // loads: [{ seg, t, F: [x y z] N }] applied as given (a hand's push)
  S.broken.length = 0;
  if (S.rigid) return contacts.map((c) => ({ c, f: 0, left: Math.max(0, c.depth) })); // nothing holds it: not simulated (rolling and sliding are for later)
  const F = S.F, N6 = F.n * 6, Md = S.Md, p = Md ? Md.p : 0;
  const live = new Map(); // keep the force of contacts still touching; new ones start at 0
  const cs = [];
  for (const c of contacts) {
    const j = S.map[c.seg]; if (j < 0) continue; const node = nodeAt(S, j, c.t), old = S.force.get(c.key);
    const e = { key: c.key, node, n: c.n, depth: c.depth, Fcap: c.Fcap, Cb: c.Cb ?? 0, cap: c.cap, f: old ? old.f : 0, f0: old ? old.f : 0, c, u0: moved(S, node, c.n) };
    cs.push(e); live.set(c.key, e);
  }
  S.force = live;
  const k = cs.length;
  if (k) {
    // the one-step compliance between contacts: residual (static minus the modes' static) plus the modes over one step
    const g = new Float64Array(p); for (let m2 = 0; m2 < p; m2++) { const w = Md.w[m2]; g[m2] = (1 - Math.cos(w * dt)) / (w * w) - 1 / (w * w); } // (added to the static part)
    const phin = cs.map((e) => { const a = new Float64Array(p); for (let m2 = 0; m2 < p; m2++) { const o = m2 * N6 + e.node * 6; a[m2] = Md.phi[o] * e.n[0] + Md.phi[o + 1] * e.n[1] + Md.phi[o + 2] * e.n[2]; } return a; });
    const Ce = new Float64Array(k * k);
    for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) {
      const C = col(S, cs[b].node), na = cs[a].n, nb = cs[b].n, o = cs[a].node * 6; let s = 0;
      for (let d = 0; d < 3; d++) for (let e2 = 0; e2 < 3; e2++) s += na[e2] * nb[d] * C[d * N6 + o + e2];
      for (let m2 = 0; m2 < p; m2++) s += phin[a][m2] * phin[b][m2] * g[m2]; // (static − Σφφ/ω²) + Σφφ(1 − cos ωΔt)/ω²
      Ce[a * k + b] = s;
    }
    for (let it = 0; it < 12; it++) for (let a = 0; a < k; a++) { // projected Gauss–Seidel: each contact cleared, given the others
      let r = cs[a].depth - cs[a].Cb * (cs[a].f - cs[a].f0); for (let b = 0; b < k; b++) r -= Ce[a * k + b] * (cs[b].f - cs[b].f0); // (the body part gives too)
      cs[a].f = Math.min(cs[a].Fcap, Math.max(0, cs[a].f + r / Math.max(Ce[a * k + a] + cs[a].Cb, 1e-9)));
    }
  }
  // the modes over the step, with the forces held
  S.loads = loads.map((l) => { const j = S.map[l.seg]; return j < 0 ? null : { node: nodeAt(S, j, l.t), F: l.F }; }).filter(Boolean);
  const st = staticOf(S);
  if (Md) { const fm = FR.modalForces(Md, st.b); FR.modalStep(Md, { q: S.q, v: S.v }, fm, dt, S.zeta); }
  // displacement: modes + residual (static minus the modes' static share)
  const u = Float64Array.from(st.x);
  if (Md) { const fm = FR.modalForces(Md, st.b); for (let m2 = 0; m2 < p; m2++) { const a = S.q[m2] - fm[m2] / Md.w[m2] ** 2; if (a) for (let q = 0; q < N6; q++) u[q] += a * Md.phi[m2 * N6 + q]; } }
  S.u = u;
  // stresses along each contact's path to the support
  if (k || S.loads.length) {
    const seen = new Uint8Array(F.n), fu = new Float64Array(12);
    for (const e of [...cs, ...S.loads]) for (let i = e.node; i >= 0 && F.par[i] >= 0; i = F.par[i]) {
      if (seen[i]) break; seen[i] = 1;
      if (FR.elementRatio(F, S.T, u, i, fu) >= 1) { const s = S.keep[F.seg[i]]; if (!S.broken.some((b) => b.seg === s)) S.broken.push({ seg: s, node: i, brittle: F.brittle[i], crotch: F.crotch[i], stub: F.par[i] >= 0 && F.collar[F.par[i]] ? 1 : 0 }); }
    }
  }
  // energy and sleep
  let en = 0; if (Md) for (let m2 = 0; m2 < p; m2++) en += 0.5 * (S.v[m2] ** 2 + (Md.w[m2] * S.q[m2]) ** 2);
  S.quiet = k || S.loads.length || en > 1e-7 ? 0 : S.quiet + dt; S.awake = S.quiet < 0.5;
  pose(S);
  return cs.map((e) => ({ c: e.c, f: e.f, node: e.node, left: Math.max(0, e.depth - moved(S, e.node, e.n) + movedBefore(e)) }));
}

// the body's share: the overlap the plant did not clear this step. The depth was measured against the pose drawn
// last step (u0 at the node), so what cleared it is how much further the node moved along n.
function movedBefore(e) { return e.u0 ?? 0; }
// how far a node has moved along n from rest (after step)
export function moved(S, node, n) { const u = S.u; return u ? u[node * 6] * n[0] + u[node * 6 + 1] * n[1] + u[node * 6 + 2] * n[2] : 0; }

// how each segment is drawn: a rigid piece from its first node's displaced position, turned to point at its last
// node's displaced position (the shortest turn; twist about its own axis is left out). The same pose is what contacts
// are found against, so drawing, contact and solve agree.
function pose(S) {
  const { n, ws, u, keep } = S, Q = S.qt, A2 = S.a2, D = S.D, t = [0, 0, 0], done = new Uint8Array(n);
  for (let j = 0; j < keep.length; j++) {
    const s = keep[j], ids = S.nodesOf[j].ids, b0 = ids[0], e = ids[ids.length - 1], o = s * 7;
    const ax = ws[o] + (u ? u[b0 * 6] : 0), ay = ws[o + 1] + (u ? u[b0 * 6 + 1] : 0), az = ws[o + 2] + (u ? u[b0 * 6 + 2] : 0);
    let dx = ws[o + 3] - ws[o], dy = ws[o + 4] - ws[o + 1], dz = ws[o + 5] - ws[o + 2]; const L = Math.hypot(dx, dy, dz) || 1e-9; dx /= L; dy /= L; dz /= L;
    let ex = ws[o + 3] + (u ? u[e * 6] : 0) - ax, ey = ws[o + 4] + (u ? u[e * 6 + 1] : 0) - ay, ez = ws[o + 5] + (u ? u[e * 6 + 2] : 0) - az; const el = Math.hypot(ex, ey, ez) || 1e-9; ex /= el; ey /= el; ez /= el;
    let qx = dy * ez - dz * ey, qy = dz * ex - dx * ez, qz = dx * ey - dy * ex, qw = 1 + dx * ex + dy * ey + dz * ez; // the shortest turn from rest to now
    if (qw < 1e-6) { qx = 0; qy = 0; qz = 1; qw = 0; } const ql = Math.hypot(qx, qy, qz, qw); Q[s * 4] = qx / ql; Q[s * 4 + 1] = qy / ql; Q[s * 4 + 2] = qz / ql; Q[s * 4 + 3] = qw / ql;
    A2[s * 3] = ax; A2[s * 3 + 1] = ay; A2[s * 3 + 2] = az;
    rot(Q, s * 4, ws[o + 3] - ws[o], ws[o + 4] - ws[o + 1], ws[o + 5] - ws[o + 2], t);
    for (let d = 0; d < 3; d++) D[s * 4 + d] = A2[s * 3 + d] + t[d] - ws[o + 3 + d];
    D[s * 4 + 3] = Math.abs(D[s * 4]) + Math.abs(D[s * 4 + 1]) + Math.abs(D[s * 4 + 2]) > 1e-5 ? 1 : 0; done[s] = 1;
  }
  for (let s = 0; s < n; s++) if (!done[s]) D[s * 4 + 3] = 2; // gone
}
function rot(q, j, x, y, z, out) { const qx = q[j], qy = q[j + 1], qz = q[j + 2], qw = q[j + 3], tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x); out[0] = x + qw * tx + qy * tz - qz * ty; out[1] = y + qw * ty + qz * tx - qx * tz; out[2] = z + qw * tz + qx * ty - qy * tx; return out; }

// the drawn segment j's ends now (for contact tests): [ax ay az bx by bz r]
export function drawnSeg(S, s, out) {
  const t = [0, 0, 0], ws = S.ws; rot(S.qt, s * 4, ws[s * 7 + 3] - ws[s * 7], ws[s * 7 + 4] - ws[s * 7 + 1], ws[s * 7 + 5] - ws[s * 7 + 2], t);
  out[0] = S.a2[s * 3]; out[1] = S.a2[s * 3 + 1]; out[2] = S.a2[s * 3 + 2]; out[3] = out[0] + t[0]; out[4] = out[1] + t[1]; out[5] = out[2] + t[2]; out[6] = ws[s * 7 + 6]; return out;
}

// the body's capsules against the drawn segments: caps [ax ay az bx by bz r] × nc, Fcap(c): the most capsule c pushes
// with. Contacts still held from last step but now apart are kept with a negative depth (the gap), so their force
// lets go through the solve rather than vanishing.
export function findContacts(S, caps, Fcap, Cb = () => 0, pad = 0.05) {
  const out = [], seg = new Float64Array(7), nc = caps.length / 7, box = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
  for (let c = 0; c < nc; c++) { const R = caps[c * 7 + 6] + pad; for (const e of [0, 3]) { box[0] = Math.min(box[0], caps[c * 7 + e] - R); box[1] = Math.max(box[1], caps[c * 7 + e] + R); box[2] = Math.min(box[2], caps[c * 7 + e + 1] - R); box[3] = Math.max(box[3], caps[c * 7 + e + 1] + R); box[4] = Math.min(box[4], caps[c * 7 + e + 2] - R); box[5] = Math.max(box[5], caps[c * 7 + e + 2] + R); } }
  for (const s of S.keep) {
    drawnSeg(S, s, seg); const r = seg[6];
    if (Math.max(seg[0], seg[3]) + r < box[0] || Math.min(seg[0], seg[3]) - r > box[1] || Math.max(seg[1], seg[4]) + r < box[2] || Math.min(seg[1], seg[4]) - r > box[3] || Math.max(seg[2], seg[5]) + r < box[4] || Math.min(seg[2], seg[5]) - r > box[5]) continue;
    for (let c = 0; c < nc; c++) {
      const o = c * 7, h = segSeg(seg[0], seg[1], seg[2], seg[3], seg[4], seg[5], caps[o], caps[o + 1], caps[o + 2], caps[o + 3], caps[o + 4], caps[o + 5]), depth = caps[o + 6] + r - h[0], key = s * 64 + c;
      if (depth <= 0 && !S.force.has(key)) continue;
      const dl = h[0] > 1e-6 ? h[0] : 1, n = h[0] > 1e-6 ? [h[3] / dl, h[4] / dl, h[5] / dl] : [0, 1, 0];
      out.push({ key, seg: s, t: h[1], n, depth, Fcap: Fcap(c), Cb: Cb(c), cap: c, at: [caps[o] + (caps[o + 3] - caps[o]) * h[2], caps[o + 1] + (caps[o + 4] - caps[o + 1]) * h[2], caps[o + 2] + (caps[o + 5] - caps[o + 2]) * h[2]], R: caps[o + 6] });
    }
  }
  return out;
}
// closest points of segments p (a→b) and q: [distance, s on p, t on q, dx, dy, dz (from q's point to p's)]
function segSeg(p0x, p0y, p0z, p1x, p1y, p1z, q0x, q0y, q0z, q1x, q1y, q1z) {
  const d1x = p1x - p0x, d1y = p1y - p0y, d1z = p1z - p0z, d2x = q1x - q0x, d2y = q1y - q0y, d2z = q1z - q0z, rx = p0x - q0x, ry = p0y - q0y, rz = p0z - q0z;
  const a = d1x * d1x + d1y * d1y + d1z * d1z, e = d2x * d2x + d2y * d2y + d2z * d2z, f = d2x * rx + d2y * ry + d2z * rz;
  let s = 0, t = 0;
  if (a < 1e-12 && e < 1e-12) { s = 0; t = 0; } else if (a < 1e-12) { t = Math.min(1, Math.max(0, f / e)); } else {
    const c = d1x * rx + d1y * ry + d1z * rz;
    if (e < 1e-12) s = Math.min(1, Math.max(0, -c / a)); else { const b = d1x * d2x + d1y * d2y + d1z * d2z, den = a * e - b * b; s = den > 1e-12 ? Math.min(1, Math.max(0, (b * f - c * e) / den)) : 0; t = (b * s + f) / e; if (t < 0) { t = 0; s = Math.min(1, Math.max(0, -c / a)); } else if (t > 1) { t = 1; s = Math.min(1, Math.max(0, (b - c) / a)); } }
  }
  const dx = p0x + d1x * s - (q0x + d2x * t), dy = p0y + d1y * s - (q0y + d2y * t), dz = p0z + d1z * s - (q0z + d2z * t);
  return [Math.hypot(dx, dy, dz), s, t, dx, dy, dz];
}

// static compliance (m/N) at fraction t along segment s, for a push along dir: how soft the point is
export function compliance(S, s, t, dir) {
  if (S.rigid) return 0; const j = S.map[s]; if (j < 0) return 0;
  const node = nodeAt(S, j, t), C = col(S, node), N6 = S.F.n * 6; let c = 0;
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) c += dir[a] * dir[b] * C[b * N6 + node * 6 + a];
  return c;
}
