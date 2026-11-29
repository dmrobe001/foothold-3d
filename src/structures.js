// Live structures (docs/physics-v2.md, step 4): any plant matter near the body, as a frame (src/frame.js) with a modal
// basis, pushed by the body each frame. No three.js and no labels: an owner in the game hands over a segment graph in
// world coordinates with its numbers (src/plant-frame.js sets them), and gets back how to draw each segment and what the
// body feels. Building (frame, factorization, modes) is pure numbers (src/structure-core.js) and runs in a worker.
//
// The basis is the structure's lowest Ritz modes plus, for each point being touched, an attachment vector: its static
// shape under a unit push there, made M-orthogonal to everything else in the basis (so also K-orthogonal to the modes),
// and the attachment vectors re-diagonalised among themselves. So the touched twig has its own mass and stiffness, and
// all motion is inertial: a twig let go springs back over a fraction of its own period, not in one frame. Each vector
// is damped by how much of its moving mass is foliage (leaves dominate how fast a bush settles).
//
// Each frame, for the contacts the body makes:
//   1. the force at each contact is what moves that point out of the body by the end of the frame (projected
//      Gauss–Seidel over the contacts), using the one-step compliance Σ φφ (1 − cos ωΔt)/ω² over the basis, in
//      series with the body part's own give. Each force is capped by what that part would push with; whatever is left
//      is the body's to take.
//   2. every basis vector advances exactly with those forces held over the step.
//   3. the stresses along the path from each contact to the support, with gravity's, against strength.
//   4. each segment is drawn as a rigid piece from its first node, turned toward its last node.
import * as FR from './frame.js';
import * as SC from './structure-core.js';

export const DAMP = { wood: 0.04, leaf: 0.45 }, MAX_ATT = 8, STIFF_D = 0.005; // (STIFF_D: a point the body part's full push would move less than this is rigid to it)
export const _ = 0; // damping ratio: wood's own, plus leaf times the foliage share of a vector's mass [rough]
export function setDamping(wood, leaf) { DAMP.wood = wood; DAMP.leaf = leaf; } // (for tests against undamped references)

// the job a worker runs, from an owner's spec: { n, par, ws (Float32 7n, world), r1, wood(s) → { E G rho MOR tau
// brittle }, extra (kg per segment), gone, clampRoots, ground(x, z), seed, maxEl }
export function makeJob(spec, p = 12) {
  const n = spec.n, J = { n, par: Int32Array.from(spec.par), ws: Float32Array.from(spec.ws.subarray ? spec.ws.subarray(0, n * 7) : spec.ws), r1: Float32Array.from(spec.r1 || Array.from({ length: n }, (_, s) => spec.ws[s * 7 + 6])), E: new Float64Array(n), G: new Float64Array(n), rho: new Float64Array(n), MOR: new Float64Array(n), tau: new Float64Array(n), brittle: new Uint8Array(n), extra: Float64Array.from(spec.extra || new Float64Array(n)), gone: Uint8Array.from(spec.gone || new Uint8Array(n)), gy: new Float32Array(n * 3), clampRoots: !!spec.clampRoots, seed: spec.seed ?? 1, maxEl: spec.maxEl ?? 0.3, p };
  const g = spec.ground || (() => -Infinity);
  for (let s = 0; s < n; s++) {
    const w = spec.wood(s); J.E[s] = w.E; J.G[s] = w.G; J.rho[s] = w.rho; J.MOR[s] = w.MOR; J.tau[s] = w.tau; J.brittle[s] = w.brittle;
    for (let k = 0; k < 3; k++) { const u = k / 2; J.gy[s * 3 + k] = g(J.ws[s * 7] + (J.ws[s * 7 + 3] - J.ws[s * 7]) * u, J.ws[s * 7 + 2] + (J.ws[s * 7 + 5] - J.ws[s * 7 + 2]) * u); }
  }
  return J;
}
export const runJob = (J) => SC.buildJob(J);

// a live structure from a worker's result (and the owner's world segments, for drawing)
export function fromResult(R, ws) {
  const F = { ...R.F }, n = R.n, m = R.m, nodesOf = [];
  for (let j = 0; j < m; j++) nodesOf.push({ ids: R.nodeIds.subarray(R.nodeStart[j], R.nodeStart[j + 1]), us: R.nodeUs.subarray(R.nodeStart[j], R.nodeStart[j + 1]) });
  const Fa = R.rigid ? { ok: false } : { ok: true, n: F.n, par: F.par, D: R.Fa.D, Lm: R.Fa.Lm, held: R.Fa.held };
  const S = { n, m, keep: R.keep, map: R.map, segPar: R.segPar, ws, F, nodesOf, T: { S: { R: R.R, L: R.L, Kd: R.Kd, Ko: R.Ko }, Fa, fg: R.fg }, Mb: R.Mb, rigid: R.rigid,
    vec: [], vmax: [], Mv: [], w: [], z: [], q: [], v: [], att: [], cols: new Map(), force: new Map(), loads: [], awake: true, quiet: 0,
    a2: new Float32Array(n * 3), qt: new Float32Array(n * 4), D: new Float32Array(n * 4), u: null, broken: [], C3: R.C3, KA: [] };
  for (let s = 0; s < n; s++) { S.qt[s * 4 + 3] = 1; for (let d = 0; d < 3; d++) S.a2[s * 3 + d] = ws[s * 7 + d]; }
  S.leaf = new Float64Array(F.n); if (R.extra) S.leaf.set(R.extra);
  S.bb = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity]; // where its segments are at rest, for a quick "nowhere near" test
  for (const s2 of R.keep) for (const e of [0, 3]) { const r = ws[s2 * 7 + 6]; S.bb[0] = Math.min(S.bb[0], ws[s2 * 7 + e] - r); S.bb[1] = Math.max(S.bb[1], ws[s2 * 7 + e] + r); S.bb[2] = Math.min(S.bb[2], ws[s2 * 7 + e + 1] - r); S.bb[3] = Math.max(S.bb[3], ws[s2 * 7 + e + 1] + r); S.bb[4] = Math.min(S.bb[4], ws[s2 * 7 + e + 2] - r); S.bb[5] = Math.max(S.bb[5], ws[s2 * 7 + e + 2] + r); }
  if (!R.rigid) {
    if (R.Md) { const N6 = F.n * 6; for (let j = 0; j < R.Md.p; j++) if (R.Md.w[j] > 1e-3) addVec(S, R.Md.phi.subarray(j * N6, (j + 1) * N6), R.Md.w[j], false); }
    S.u = new Float64Array(F.n * 6); pose(S);
  }
  return S;
}
export function build(spec, p = 12) { return fromResult(SC.buildJob(makeJob(spec, p)), spec.ws); } // (here, at once: tests, or no worker)

// a vector into the basis: its M-product, frequency, damping by its foliage share
function leafShare(S, v) { let lf = 0; for (let i = 0; i < S.F.n; i++) if (S.leaf[i]) lf += S.leaf[i] * (v[i * 6] ** 2 + v[i * 6 + 1] ** 2 + v[i * 6 + 2] ** 2); return lf; }
function addVec(S, v, w, att, node = -1) {
  let vm = 0; for (let k = 0; k < v.length; k++) vm = Math.max(vm, Math.abs(v[k])); S.vmax.push(vm);
  S.vec.push(v); S.KA.push(null); S.Mv.push(FR.mulBlocks(S.Mb, v)); S.w.push(w); S.z.push(Math.min(0.9, DAMP.wood + DAMP.leaf * leafShare(S, v))); S.q.push(0); S.v.push(0); S.att.push(att ? { node } : null);
}
function dropVec(S, i) { for (const k of ['vec', 'vmax', 'KA', 'Mv', 'w', 'z', 'q', 'v', 'att']) S[k].splice(i, 1); }
const dot = (a, b) => { let s = 0; for (let k = 0; k < a.length; k++) s += a[k] * b[k]; return s; };

// unit-load solutions at a node (3 solves, cached): displacement fields for unit forces along x, y, z
function col(S, node) {
  let c = S.cols.get(node); if (c) return c;
  const N6 = S.F.n * 6; c = new Float64Array(3 * N6);
  for (let d = 0; d < 3; d++) { const b = new Float64Array(N6); b[node * 6 + d] = 1; c.set(FR.solve(S.T.Fa, b), d * N6); }
  S.cols.set(node, c); if (S.cols.size > 64) S.cols.delete(S.cols.keys().next().value); return c;
}
function nodeAt(S, j, t) { const N = S.nodesOf[j]; let k = 0; for (let q = 1; q < N.us.length; q++) if (Math.abs(N.us[q] - t) < Math.abs(N.us[k] - t)) k = q; return N.ids[k]; }
function kmul(S, x) { const y = FR.mulK(S.F, S.T.S, x), sup = S.F.sup; for (let k = 0; k < y.length; k++) { const s2 = sup[k]; if (s2 && s2 !== Infinity) y[k] += s2 * x[k]; if (S.T.Fa.held[k]) y[k] = 0; } return y; }

// an attachment vector at a node being pushed along n: the static shape there, less what the basis already holds;
// then the attachment vectors re-diagonalised among themselves, their state carried over
const REUSE = 0.25; // a contact within this of an attachment uses it (m)
function attach(S, node, n) {
  const X = S.F.X; if (S.att.some((a) => a && (a.node === node || Math.hypot(X[a.node * 3] - X[node * 3], X[a.node * 3 + 1] - X[node * 3 + 1], X[a.node * 3 + 2] - X[node * 3 + 2]) < REUSE))) return;
  const N6 = S.F.n * 6, C = col(S, node), r = new Float64Array(N6);
  for (let d = 0; d < 3; d++) if (n[d]) for (let k = 0; k < N6; k++) r[k] += n[d] * C[d * N6 + k];
  const n0 = Math.sqrt(dot(r, FR.mulBlocks(S.Mb, r)));
  for (let pass = 0; pass < 2; pass++) for (let a = 0; a < S.vec.length; a++) { const c = dot(r, S.Mv[a]); if (c) for (let k = 0; k < N6; k++) r[k] -= c * S.vec[a][k]; }
  const nn = Math.sqrt(dot(r, FR.mulBlocks(S.Mb, r))); if (!(nn > 1e-6 * n0)) return; for (let k = 0; k < N6; k++) r[k] /= nn;
  if (S.att.filter(Boolean).length >= MAX_ATT) { let worst = -1, we = Infinity; S.att.forEach((a, i) => { if (!a) return; const e = S.v[i] ** 2 + (S.w[i] * S.q[i]) ** 2; if (e < we) { we = e; worst = i; } }); if (worst >= 0) dropVec(S, worst); }
  addVec(S, r, 0, true, node); S.KA[S.KA.length - 1] = kmul(S, r);
  // re-diagonalise the attachment block: A_ij = a_iᵀ K a_j (they are M-orthonormal and K-orthogonal to the modes)
  const ids = S.att.map((a, i) => (a ? i : -1)).filter((i) => i >= 0), k = ids.length, KA = ids.map((i) => S.KA[i] || (S.KA[i] = kmul(S, S.vec[i]))), A = new Float64Array(k * k);
  for (let a = 0; a < k; a++) for (let b = a; b < k; b++) A[a * k + b] = A[b * k + a] = (dot(S.vec[ids[a]], KA[b]) + dot(S.vec[ids[b]], KA[a])) / 2;
  const { val, vec } = FR.jacobi(A, k), old = ids.map((i) => S.vec[i]), q0 = ids.map((i) => S.q[i]), v0 = ids.map((i) => S.v[i]), nodes = ids.map((i) => S.att[i].node);
  ids.forEach((i, c) => {
    const v = new Float64Array(N6), kv = new Float64Array(N6); let qa = 0, va = 0, best = -1, bn = nodes[0];
    for (let a = 0; a < k; a++) { const t = vec[a * k + c]; if (t) for (let e = 0; e < N6; e++) { v[e] += t * old[a][e]; kv[e] += t * KA[a][e]; } qa += t * q0[a]; va += t * v0[a]; if (Math.abs(t) > best) { best = Math.abs(t); bn = nodes[a]; } }
    S.KA[i] = kv; // (K of a combination is the combination of the Ks)
    { let vm = 0; for (let e = 0; e < N6; e++) vm = Math.max(vm, Math.abs(v[e])); S.vmax[i] = vm; }
    S.vec[i] = v; S.Mv[i] = FR.mulBlocks(S.Mb, v); S.w[i] = Math.sqrt(Math.max(1e-6, val[c])); S.z[i] = Math.min(0.9, DAMP.wood + DAMP.leaf * leafShare(S, v)); S.q[i] = qa; S.v[i] = va; S.att[i] = { node: bn };
  });
}

// contacts: [{ key, seg (the owner's segment index), t (0..1 along it), n (unit: the way the plant must move), depth (m
// of overlap now; negative: a gap), Fcap (N), Cb (m/N: the body part's own give), cap (body capsule index) }];
// loads: [{ seg, t, F: [x y z] N }] applied as given (a hand's push). Returns per contact the force and the overlap left
// for the body; fills S.broken with any failures this step.
export function step(S, dt, contacts, loads = []) {
  S.broken.length = 0;
  if (S.rigid) return contacts.map((c) => ({ c, f: 0, left: Math.max(0, c.depth) })); // nothing holds it: not simulated (rolling and sliding are for later)
  const F = S.F, N6 = F.n * 6, live = new Map(), cs = [], rigidHits = [];
  for (const c of contacts) {
    const j = S.map[c.seg]; if (j < 0) continue; const node = nodeAt(S, j, c.t), old = S.force.get(c.key);
    if (S.C3 && !old) { const C = S.C3, o = node * 9, nn = c.n; let cc = 0; for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) cc += nn[a] * C[o + a * 3 + b] * nn[b]; if (cc * c.Fcap < STIFF_D) { rigidHits.push({ c, f: 0, node, left: Math.max(0, c.depth) }); continue; } } // it would hardly move: rigid to this push
    if (c.depth > 0) attach(S, node, c.n);
    const e = { key: c.key, node, n: c.n, depth: c.depth, Fcap: c.Fcap, Cb: c.Cb ?? 0, cap: c.cap, f: old ? old.f : 0, f0: old ? old.f : 0, c, u0: moved(S, node, c.n) };
    cs.push(e); live.set(c.key, e);
  }
  S.force = live; S.loads = loads.map((l) => { const j = S.map[l.seg]; return j < 0 ? null : { node: nodeAt(S, j, l.t), F: l.F }; }).filter(Boolean);
  for (const l of S.loads) { const fl = Math.hypot(...l.F); if (fl > 0) attach(S, l.node, l.F.map((v) => v / fl)); } // (a held load gets its own vector too)
  const nb = S.vec.length, k = cs.length;
  const proj = (node, n) => { const a = new Float64Array(nb); for (let b = 0; b < nb; b++) { const o = node * 6, v = S.vec[b]; a[b] = v[o] * n[0] + v[o + 1] * n[1] + v[o + 2] * n[2]; } return a; };
  if (k) { // the one-step compliance between contacts, then projected Gauss–Seidel
    const g = S.w.map((w) => (1 - Math.cos(w * dt)) / (w * w)), P = cs.map((e) => proj(e.node, e.n)), Ce = new Float64Array(k * k);
    for (let a = 0; a < k; a++) for (let b = 0; b < k; b++) { let s = 0; for (let m2 = 0; m2 < nb; m2++) s += P[a][m2] * P[b][m2] * g[m2]; Ce[a * k + b] = s; }
    // the free motion over the step moves the points too (the depth is against last step's pose): taken off the depth
    const fr = cs.map((e, a) => { let s = 0; for (let m2 = 0; m2 < nb; m2++) { const w = S.w[m2]; s += P[a][m2] * (S.q[m2] * (Math.cos(w * dt) - 1) + S.v[m2] * Math.sin(w * dt) / w); } return s; });
    for (let it = 0; it < 12; it++) for (let a = 0; a < k; a++) {
      let r = cs[a].depth - fr[a] - cs[a].Cb * (cs[a].f - cs[a].f0); for (let b = 0; b < k; b++) r -= Ce[a * k + b] * cs[b].f;
      cs[a].f = Math.min(cs[a].Fcap, Math.max(0, cs[a].f + r / Math.max(Ce[a * k + a] + cs[a].Cb, 1e-9)));
    }
  }
  // every vector advances with the forces held (its modal force: its dot with the loads)
  const fm = new Float64Array(nb);
  for (const e of cs) if (e.f > 0) { const a = proj(e.node, e.n); for (let b = 0; b < nb; b++) fm[b] += a[b] * e.f; }
  for (const l of S.loads) for (let b = 0; b < nb; b++) { const v = S.vec[b], o = l.node * 6; fm[b] += v[o] * l.F[0] + v[o + 1] * l.F[1] + v[o + 2] * l.F[2]; }
  for (let b = 0; b < nb; b++) { // the exact damped update with the force held (as FR.modalStep), inline
    const w = S.w[b], z = Math.min(S.z[b], 0.999), x0 = S.q[b] - fm[b] / (w * w), v0 = S.v[b], wd = w * Math.sqrt(1 - z * z), e = Math.exp(-z * w * dt), c = Math.cos(wd * dt), sn = Math.sin(wd * dt);
    S.q[b] = e * (x0 * (c + z * w / wd * sn) + v0 * sn / wd) + fm[b] / (w * w); S.v[b] = e * (v0 * (c - z * w / wd * sn) - x0 * w * w / wd * sn);
  }
  const u = S.u; u.fill(0); for (let b = 0; b < nb; b++) { const a = S.q[b], v = S.vec[b]; if (Math.abs(a) * S.vmax[b] > 1e-5) for (let e = 0; e < N6; e++) u[e] += a * v[e]; } // (a vector moving nothing by a hundredth of a millimetre is left out)
  // stresses along each contact's (or load's) path to the support
  if (k || S.loads.length) {
    const seen = new Uint8Array(F.n), fu = new Float64Array(12);
    for (const e of [...cs, ...S.loads]) for (let i = e.node; i >= 0 && F.par[i] >= 0; i = F.par[i]) {
      if (seen[i]) break; seen[i] = 1;
      if (FR.elementRatio(F, S.T, u, i, fu) >= 1) { const s = S.keep[F.seg[i]]; if (!S.broken.some((b) => b.seg === s)) S.broken.push({ seg: s, node: i, brittle: F.brittle[i], crotch: F.crotch[i], stub: F.par[i] >= 0 && F.collar[F.par[i]] ? 1 : 0 }); }
    }
  }
  // attachments no longer touched and still are dropped; sleep
  const touched = new Set(cs.filter((e) => e.depth > 0).map((e) => e.node));
  for (let b = S.vec.length - 1; b >= 0; b--) if (S.att[b] && !touched.has(S.att[b].node) && S.v[b] ** 2 + (S.w[b] * S.q[b]) ** 2 < 1e-10) dropVec(S, b);
  let en = 0; for (let b = 0; b < S.vec.length; b++) en += 0.5 * (S.v[b] ** 2 + (S.w[b] * S.q[b]) ** 2);
  S.quiet = k || S.loads.length || en > 1e-7 ? 0 : S.quiet + dt; S.awake = S.quiet < 0.5;
  pose(S);
  return [...cs.map((e) => ({ c: e.c, f: e.f, node: e.node, left: Math.max(0, e.depth - moved(S, e.node, e.n) + e.u0) })), ...rigidHits];
}

// how far a node has moved along n from rest (current state)
export function moved(S, node, n) { const u = S.u; return u ? u[node * 6] * n[0] + u[node * 6 + 1] * n[1] + u[node * 6 + 2] * n[2] : 0; }

// static compliance (m/N) at fraction t along segment s, for a push along dir: how soft the point is
export function compliance(S, s, t, dir) {
  if (S.rigid) return 0; const j = S.map[s]; if (j < 0) return 0;
  const node = nodeAt(S, j, t), C = col(S, node), N6 = S.F.n * 6; let c = 0;
  for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) c += dir[a] * dir[b] * C[b * N6 + node * 6 + a];
  return c;
}

// how each segment is drawn: a rigid piece from its first node's displaced position, turned to point at its last
// node's displaced position (the shortest turn; twist about its own axis is left out). Contacts are found against the
// same pose, so drawing, contact and solve agree.
function pose(S) {
  const { n, ws, u, keep } = S, Q = S.qt, A2 = S.a2, D = S.D, t = [0, 0, 0], done = new Uint8Array(n);
  for (let j = 0; j < keep.length; j++) {
    const s = keep[j], ids = S.nodesOf[j].ids, b0 = ids[0], e = ids[ids.length - 1], o = s * 7;
    const ax = ws[o] + u[b0 * 6], ay = ws[o + 1] + u[b0 * 6 + 1], az = ws[o + 2] + u[b0 * 6 + 2];
    let dx = ws[o + 3] - ws[o], dy = ws[o + 4] - ws[o + 1], dz = ws[o + 5] - ws[o + 2]; const L = Math.hypot(dx, dy, dz) || 1e-9; dx /= L; dy /= L; dz /= L;
    let ex = ws[o + 3] + u[e * 6] - ax, ey = ws[o + 4] + u[e * 6 + 1] - ay, ez = ws[o + 5] + u[e * 6 + 2] - az; const el = Math.hypot(ex, ey, ez) || 1e-9; ex /= el; ey /= el; ez /= el;
    let qx = dy * ez - dz * ey, qy = dz * ex - dx * ez, qz = dx * ey - dy * ex, qw = 1 + dx * ex + dy * ey + dz * ez;
    if (qw < 1e-6) { qx = 0; qy = 0; qz = 1; qw = 0; } const ql = Math.hypot(qx, qy, qz, qw); Q[s * 4] = qx / ql; Q[s * 4 + 1] = qy / ql; Q[s * 4 + 2] = qz / ql; Q[s * 4 + 3] = qw / ql;
    A2[s * 3] = ax; A2[s * 3 + 1] = ay; A2[s * 3 + 2] = az;
    rot(Q, s * 4, ws[o + 3] - ws[o], ws[o + 4] - ws[o + 1], ws[o + 5] - ws[o + 2], t);
    for (let d = 0; d < 3; d++) D[s * 4 + d] = A2[s * 3 + d] + t[d] - ws[o + 3 + d];
    D[s * 4 + 3] = Math.abs(D[s * 4]) + Math.abs(D[s * 4 + 1]) + Math.abs(D[s * 4 + 2]) > 1e-5 ? 1 : 0; done[s] = 1;
  }
  for (let s = 0; s < n; s++) if (!done[s]) D[s * 4 + 3] = 2; // gone
}
function rot(q, j, x, y, z, out) { const qx = q[j], qy = q[j + 1], qz = q[j + 2], qw = q[j + 3], tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x); out[0] = x + qw * tx + qy * tz - qz * ty; out[1] = y + qw * ty + qz * tx - qx * tz; out[2] = z + qw * tz + qx * ty - qy * tx; return out; }

// the drawn segment s's ends now (for contact tests): [ax ay az bx by bz r]
export function drawnSeg(S, s, out) {
  const t = [0, 0, 0], ws = S.ws; rot(S.qt, s * 4, ws[s * 7 + 3] - ws[s * 7], ws[s * 7 + 4] - ws[s * 7 + 1], ws[s * 7 + 5] - ws[s * 7 + 2], t);
  out[0] = S.a2[s * 3]; out[1] = S.a2[s * 3 + 1]; out[2] = S.a2[s * 3 + 2]; out[3] = out[0] + t[0]; out[4] = out[1] + t[1]; out[5] = out[2] + t[2]; out[6] = ws[s * 7 + 6]; return out;
}

// the body's capsules against the drawn segments: caps [ax ay az bx by bz r] × nc, Fcap(c): the most capsule c pushes
// with, Cb(c): its own give. Contacts still held from last step but now apart are kept with a negative depth (the gap),
// so their force lets go through the solve rather than vanishing.
export function findContacts(S, caps, Fcap, Cb = () => 0, pad = 0.05) {
  const out = []; if (S.rigid) return out;
  const seg = new Float64Array(7), nc = caps.length / 7, box = [Infinity, -Infinity, Infinity, -Infinity, Infinity, -Infinity];
  for (let c = 0; c < nc; c++) { const R = caps[c * 7 + 6] + pad; for (const e of [0, 3]) { box[0] = Math.min(box[0], caps[c * 7 + e] - R); box[1] = Math.max(box[1], caps[c * 7 + e] + R); box[2] = Math.min(box[2], caps[c * 7 + e + 1] - R); box[3] = Math.max(box[3], caps[c * 7 + e + 1] + R); box[4] = Math.min(box[4], caps[c * 7 + e + 2] - R); box[5] = Math.max(box[5], caps[c * 7 + e + 2] + R); } }
  const g = 1.0; // (how far a bent segment can be from its rest box: a metre)
  if (!S.force.size && S.bb && (box[1] < S.bb[0] - g || box[0] > S.bb[1] + g || box[3] < S.bb[2] - g || box[2] > S.bb[3] + g || box[5] < S.bb[4] - g || box[4] > S.bb[5] + g)) return out; // nowhere near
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
