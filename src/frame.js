// Frame structures (docs/physics-v2.md): every piece of plant matter is a chain of 3D beam elements meeting at welded
// nodes, each node with 6 degrees of freedom (3 displacements, 3 small rotations). Nothing here knows what a root, a
// trunk or a twig is: an element has a length, a radius and a material, and a node may have springs to the ground.
//
// The graph is a forest (every node but a root has one parent element), so the stiffness matrix has the forest's own
// sparsity. Eliminating nodes from the tips toward the roots (children before parents) creates no fill: the factor
// needs one 6×6 block per node, and a factorization or a solve costs time linear in the number of nodes.
//
// Units: SI throughout (m, N, Pa, kg/m³).
//
// Node arrays (index order must be parent-first: par[i] < i):
//   X[3i..]   rest position
//   par[i]    parent node, -1 for a root
// Element arrays (the element from par[i] to i, stored on i):
//   r[i]      radius (m) of the element's circular section
//   E[i]      Young's modulus along the grain (Pa); G[i] shear modulus (Pa); rho[i] density (kg/m³)
// Supports (springs from a node to the ground), per node 6 values [kx ky kz krx kry krz]; Infinity = clamped:
//   sup[6i..]
// Foundation (soil along an element, N/m per metre of element per metre of displacement), lumped to its two ends:
//   fnd[i]
// Strength (for the outcome query): MOR[i] bending strength (Pa), tau[i] shear strength in twist (Pa), brittle[i] 1 if it
// separates cleanly when it fails (dry wood), 0 if fibres hold it on as a hinge (green wood), crotch[i] 1 if the element
// leaves a fork as a weak near-equal partner (its failure is at the fork), collar[i] 1 if it is a branch's strengthened
// first element (a failure just beyond it leaves a stub)

export function create(n) {
  return { n, X: new Float64Array(n * 3), par: new Int32Array(n).fill(-1), r: new Float64Array(n), E: new Float64Array(n), G: new Float64Array(n), rho: new Float64Array(n), sup: new Float64Array(n * 6), fnd: new Float64Array(n), seg: new Int32Array(n).fill(-1), u: new Float64Array(n), MOR: new Float64Array(n).fill(Infinity), tau: new Float64Array(n).fill(Infinity), brittle: new Uint8Array(n), crotch: new Uint8Array(n), collar: new Uint8Array(n) };
}

// local axes of the element a→b: rows e1 (along), e2, e3 (a right-handed frame; any e2 serves a circular section)
function axes(ax, ay, az, bx, by, bz, R) {
  let x = bx - ax, y = by - ay, z = bz - az; const L = Math.hypot(x, y, z); x /= L; y /= L; z /= L;
  let px = 0, py = 1, pz = 0; if (Math.abs(y) > 0.9) { px = 1; py = 0; }
  let e2x = py * z - pz * y, e2y = pz * x - px * z, e2z = px * y - py * x; const l2 = Math.hypot(e2x, e2y, e2z); e2x /= l2; e2y /= l2; e2z /= l2;
  const e3x = y * e2z - z * e2y, e3y = z * e2x - x * e2z, e3z = x * e2y - y * e2x;
  R[0] = x; R[1] = y; R[2] = z; R[3] = e2x; R[4] = e2y; R[5] = e2z; R[6] = e3x; R[7] = e3y; R[8] = e3z;
  return L;
}

// the 12×12 stiffness of an Euler–Bernoulli beam in local axes, dofs [u1 v1 w1 θx1 θy1 θz1  u2 v2 w2 θx2 θy2 θz2]
function localK(L, E, G, r, k) {
  k.fill(0);
  const A = Math.PI * r * r, I = Math.PI * r ** 4 / 4, J = 2 * I;
  const a = E * A / L, t = G * J / L, b12 = 12 * E * I / L ** 3, b6 = 6 * E * I / L ** 2, b4 = 4 * E * I / L, b2 = 2 * E * I / L;
  const s = (i, j, v) => { k[i * 12 + j] = v; k[j * 12 + i] = v; };
  s(0, 0, a); s(0, 6, -a); s(6, 6, a);
  s(3, 3, t); s(3, 9, -t); s(9, 9, t);
  // bending in the local x–y plane (v, θz)
  s(1, 1, b12); s(1, 5, b6); s(1, 7, -b12); s(1, 11, b6); s(5, 5, b4); s(5, 7, -b6); s(5, 11, b2); s(7, 7, b12); s(7, 11, -b6); s(11, 11, b4);
  // bending in the local x–z plane (w, θy): the signs flip, since a positive θy turns x toward −z
  s(2, 2, b12); s(2, 4, -b6); s(2, 8, -b12); s(2, 10, -b6); s(4, 4, b4); s(4, 8, b6); s(4, 10, b2); s(8, 8, b12); s(8, 10, b6); s(10, 10, b4);
  return k;
}

// the 12×12 geometric stiffness of a beam carrying axial force N (tension positive) in local axes: tension stiffens
// bending, compression softens it (P-delta; a column buckles where K + K_G stops being positive definite)
function localKG(L, N, k) {
  k.fill(0); const c = N / (30 * L), s = (i, j, v) => { k[i * 12 + j] = v; k[j * 12 + i] = v; };
  s(1, 1, 36 * c); s(1, 5, 3 * L * c); s(1, 7, -36 * c); s(1, 11, 3 * L * c); s(5, 5, 4 * L * L * c); s(5, 7, -3 * L * c); s(5, 11, -L * L * c); s(7, 7, 36 * c); s(7, 11, -3 * L * c); s(11, 11, 4 * L * L * c);
  s(2, 2, 36 * c); s(2, 4, -3 * L * c); s(2, 8, -36 * c); s(2, 10, -3 * L * c); s(4, 4, 4 * L * L * c); s(4, 8, 3 * L * c); s(4, 10, -L * L * c); s(8, 8, 36 * c); s(8, 10, 3 * L * c); s(10, 10, 4 * L * L * c);
  return k;
}

// global block (6×6) of T^T k T, for local rows/cols starting at ra, ca (0 or 6); R is the 3×3 local←global rotation
function globalBlock(k, R, ra, ca, out) {
  for (let I = 0; I < 2; I++) for (let J = 0; J < 2; J++) { // 3×3 sub-blocks: Rᵀ k_sub R
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
      let s = 0; for (let p = 0; p < 3; p++) { const Rpi = R[p * 3 + i]; if (!Rpi) continue; for (let q = 0; q < 3; q++) s += Rpi * k[(ra + I * 3 + p) * 12 + ca + J * 3 + q] * R[q * 3 + j]; }
      out[(I * 3 + i) * 6 + J * 3 + j] = s;
    }
  }
  return out;
}

// assemble: per node the diagonal block Kd (6×6) and the coupling block Ko = K[i, par i] (rows i, cols parent)
// opts.N: per element axial force (tension positive, e.g. memberForces under gravity), adding its geometric stiffness
// opts.KG: true to return only the geometric stiffness (for buckling analysis)
export function assemble(F, opts = {}) {
  const N = opts.N, n = F.n, Kd = new Float64Array(n * 36), Ko = new Float64Array(n * 36), Rs = new Float64Array(n * 9), Ls = new Float64Array(n);
  const k = new Float64Array(144), B = new Float64Array(36), R = new Float64Array(9);
  for (let i = 0; i < n; i++) {
    const p = F.par[i]; if (p < 0) continue;
    const L = axes(F.X[p * 3], F.X[p * 3 + 1], F.X[p * 3 + 2], F.X[i * 3], F.X[i * 3 + 1], F.X[i * 3 + 2], R); Rs.set(R, i * 9); Ls[i] = L;
    if (opts.KG) k.fill(0); else localK(L, F.E[i], F.G[i], F.r[i], k);
    if (N && N[i]) { const kg = localKG(L, N[i], new Float64Array(144)); for (let q = 0; q < 144; q++) k[q] += kg[q]; }
    globalBlock(k, R, 0, 0, B); for (let q = 0; q < 36; q++) Kd[p * 36 + q] += B[q];
    globalBlock(k, R, 6, 6, B); for (let q = 0; q < 36; q++) Kd[i * 36 + q] += B[q];
    globalBlock(k, R, 6, 0, B); Ko.set(B, i * 36);
    const kf = opts.KG ? 0 : F.fnd[i] * L / 2; if (kf > 0) for (let d = 0; d < 3; d++) { Kd[p * 36 + d * 7] += kf; Kd[i * 36 + d * 7] += kf; } // soil along it, lumped to its ends
  }
  return { Kd, Ko, R: Rs, L: Ls };
}

// 6×6 Cholesky in place (lower); false if not positive definite (an unsupported part: a mechanism)
function chol6(A, o) {
  for (let j = 0; j < 6; j++) {
    let d = A[o + j * 6 + j]; for (let p = 0; p < j; p++) d -= A[o + j * 6 + p] ** 2;
    if (!(d > 0)) return false; d = Math.sqrt(d); A[o + j * 6 + j] = d;
    for (let i = j + 1; i < 6; i++) { let s = A[o + i * 6 + j]; for (let p = 0; p < j; p++) s -= A[o + i * 6 + p] * A[o + j * 6 + p]; A[o + i * 6 + j] = s / d; }
  }
  return true;
}
function cholSolve(A, o, b, bo) { // b ← A⁻¹ b with A's Cholesky factor at o
  for (let i = 0; i < 6; i++) { let s = b[bo + i]; for (let p = 0; p < i; p++) s -= A[o + i * 6 + p] * b[bo + p]; b[bo + i] = s / A[o + i * 6 + i]; }
  for (let i = 5; i >= 0; i--) { let s = b[bo + i]; for (let p = i + 1; p < 6; p++) s -= A[o + p * 6 + i] * b[bo + p]; b[bo + i] = s / A[o + i * 6 + i]; }
}

// factor: block elimination from the tips (highest index) toward the roots. Returns null and the first node that is not
// held (no path to a support) when the structure is a mechanism. A clamped dof (sup = Infinity) is removed exactly, not
// by a penalty spring, so clamps cost no accuracy.
// opts.M, opts.c: factor K + c·M instead (M block-diagonal per node, from massBlocks), for implicit time steps and
// shifted eigen-solves
export function factor(F, S = assemble(F), opts = {}) {
  const n = F.n, D = Float64Array.from(S.Kd), Ko = Float64Array.from(S.Ko), Lm = new Float64Array(n * 36), col = new Float64Array(6), held = new Uint8Array(n * 6);
  if (opts.M) for (let q = 0; q < n * 36; q++) D[q] += opts.c * opts.M[q];
  for (let i = 0; i < n; i++) for (let d = 0; d < 6; d++) { const ks = F.sup[i * 6 + d]; if (ks === Infinity) held[i * 6 + d] = 1; else if (ks) D[i * 36 + d * 7] += ks; }
  for (let i = n - 1; i >= 0; i--) {
    for (let d = 0; d < 6; d++) if (held[i * 6 + d]) { // clamped exactly: this dof is 0, its row and column drop out
      for (let e = 0; e < 6; e++) { D[i * 36 + d * 6 + e] = 0; D[i * 36 + e * 6 + d] = 0; Ko[i * 36 + d * 6 + e] = 0; } D[i * 36 + d * 7] = 1;
    }
    if (!chol6(D, i * 36)) return { ok: false, free: i };
    const p = F.par[i]; if (p < 0) continue;
    for (let c = 0; c < 6; c++) { for (let r = 0; r < 6; r++) col[r] = Ko[i * 36 + r * 6 + c]; cholSolve(D, i * 36, col, 0); for (let r = 0; r < 6; r++) Lm[i * 36 + r * 6 + c] = col[r]; } // Lm = D_i⁻¹ K_ip
    for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) { let s = 0; for (let r = 0; r < 6; r++) s += Ko[i * 36 + r * 6 + a] * Lm[i * 36 + r * 6 + b]; D[p * 36 + a * 6 + b] -= s; } // D_p −= K_pi D_i⁻¹ K_ip
  }
  return { ok: true, n, par: F.par, D, Lm, S, held, F, M: opts.M, c: opts.c || 0 };
}

// solve K x = b (b: 6n loads [Fx Fy Fz Mx My Mz] per node); returns x (6n: displacements and rotations; 0 where held)
export function solve(Fa, b) {
  const { n, par, D, Lm, held } = Fa, y = Float64Array.from(b);
  for (let i = n - 1; i >= 0; i--) { // forward, tips first: y_p −= (D_i⁻¹ K_ip)ᵀ y_i
    for (let d = 0; d < 6; d++) if (held[i * 6 + d]) y[i * 6 + d] = 0;
    const p = par[i]; if (p < 0) continue;
    for (let a = 0; a < 6; a++) { let s = 0; for (let r = 0; r < 6; r++) s += Lm[i * 36 + r * 6 + a] * y[i * 6 + r]; y[p * 6 + a] -= s; }
  }
  const x = y;
  for (let i = 0; i < n; i++) { // back, roots first: x_i = D_i⁻¹ y_i − Lm_i x_p
    cholSolve(D, i * 36, x, i * 6);
    const p = par[i]; if (p < 0) continue;
    for (let r = 0; r < 6; r++) { let s = 0; for (let c = 0; c < 6; c++) s += Lm[i * 36 + r * 6 + c] * x[p * 6 + c]; x[i * 6 + r] -= s; }
  }
  return x;
}

// internal forces of each element (local axes) from a solution x: per element (stored on its child node)
// [N axial, T torsion, M at the parent end, M at the child end] and the largest stresses (Pa): bending + axial, shear
export function memberForces(F, S, x, raw = null) { // raw: Float64Array(12n) to receive each element's local end forces
  const n = F.n, out = new Float64Array(n * 6), k = new Float64Array(144), ul = new Float64Array(12), f = new Float64Array(12);
  for (let i = 0; i < n; i++) {
    const p = F.par[i]; if (p < 0) continue; const R = S.R.subarray(i * 9, i * 9 + 9), L = S.L[i];
    for (let e = 0; e < 4; e++) { const nd = e < 2 ? p : i, o = (e % 2) * 3; for (let a = 0; a < 3; a++) { let s = 0; for (let b = 0; b < 3; b++) s += R[a * 3 + b] * x[nd * 6 + o + b]; ul[e * 3 + a] = s; } }
    localK(L, F.E[i], F.G[i], F.r[i], k);
    for (let a = 0; a < 12; a++) { let s = 0; for (let b = 0; b < 12; b++) s += k[a * 12 + b] * ul[b]; f[a] = s; }
    if (raw) raw.set(f, i * 12);
    const r = F.r[i], A = Math.PI * r * r, I = Math.PI * r ** 4 / 4, N = -f[0], T = -f[3], Ma = Math.hypot(f[4], f[5]), Mb = Math.hypot(f[10], f[11]);
    out[i * 6] = N; out[i * 6 + 1] = T; out[i * 6 + 2] = Ma; out[i * 6 + 3] = Mb;
    out[i * 6 + 4] = Math.max(Ma, Mb) * r / I + Math.abs(N) / A; // largest normal stress in the element (bending peaks at an end: moments vary linearly between loaded nodes)
    out[i * 6 + 5] = Math.abs(T) * r / (2 * I); // torsional shear stress at the surface
  }
  return out;
}

// gravity as loads: each element's weight split between its two ends (g along −y)
export function gravity(F, S, g = 9.81, extra = null) {
  const b = new Float64Array(F.n * 6);
  for (let i = 0; i < F.n; i++) { const p = F.par[i]; if (p < 0) continue; const w = F.rho[i] * Math.PI * F.r[i] ** 2 * S.L[i] * g / 2; b[p * 6 + 1] -= w; b[i * 6 + 1] -= w; }
  if (extra) for (let i = 0; i < F.n; i++) b[i * 6 + 1] -= extra[i] * g;
  return b;
}

// ---- building a frame from a segment graph (the generation boundary: categories become numbers before this)
// segs: { n, par (segment parent, parent-first), p0, p1 (3n), r0, r1, E, G, rho (per segment), fnd (per segment, optional) }
// Each segment becomes ⌈L/maxEl⌉ or more elements; a child joins its parent at the node nearest where its base projects
// onto the parent's axis (a node is placed there). Returns the frame and, per segment, its nodes and their positions u.
export function fromSegments(segs, { maxEl = 0.25 } = {}) {
  const n = segs.n, at = Array.from({ length: n }, () => [0, 1]), attach = new Float64Array(n).fill(0);
  for (let s = 0; s < n; s++) {
    const q = segs.par[s]; if (q < 0) continue;
    const ax = segs.p0[q * 3], ay = segs.p0[q * 3 + 1], az = segs.p0[q * 3 + 2], dx = segs.p1[q * 3] - ax, dy = segs.p1[q * 3 + 1] - ay, dz = segs.p1[q * 3 + 2] - az, l2 = dx * dx + dy * dy + dz * dz || 1;
    const u = Math.min(1, Math.max(0, ((segs.p0[s * 3] - ax) * dx + (segs.p0[s * 3 + 1] - ay) * dy + (segs.p0[s * 3 + 2] - az) * dz) / l2));
    attach[s] = u; at[q].push(u);
  }
  const nodesOf = [], X = [], par = [], prop = [];
  const lenOf = (s) => Math.hypot(segs.p1[s * 3] - segs.p0[s * 3], segs.p1[s * 3 + 1] - segs.p0[s * 3 + 1], segs.p1[s * 3 + 2] - segs.p0[s * 3 + 2]);
  for (let s = 0; s < n; s++) {
    const L = lenOf(s), m = Math.max(1, Math.ceil(L / maxEl));
    for (let j = 1; j < m; j++) at[s].push(j / m);
    const us = [...new Set(at[s].map((u) => Math.round(u * 1e6) / 1e6))].sort((a, b) => a - b), ids = [];
    const pt = (u) => [0, 1, 2].map((d) => segs.p0[s * 3 + d] + (segs.p1[s * 3 + d] - segs.p0[s * 3 + d]) * u);
    let prev;
    const q = segs.par[s];
    if (q < 0) { prev = X.length; X.push(pt(0)); par.push(-1); prop.push(null); }
    else { const qa = nodesOf[q], u = Math.round(attach[s] * 1e6) / 1e6; prev = qa.ids[qa.us.indexOf(u)]; }
    ids.push(prev);
    for (let j = 1; j < us.length; j++) {
      const id = X.length; X.push(pt(us[j])); par.push(prev); const um = (us[j - 1] + us[j]) / 2;
      prop.push({ s, r: segs.r0[s] + (segs.r1[s] - segs.r0[s]) * um, u: us[j] }); ids.push(id); prev = id;
    }
    nodesOf.push({ us, ids });
  }
  const F = create(X.length);
  for (let i = 0; i < F.n; i++) {
    F.X.set(X[i], i * 3); F.par[i] = par[i]; const P = prop[i]; if (!P) continue;
    F.r[i] = Math.max(P.r, 2e-4); F.E[i] = segs.E[P.s]; F.G[i] = segs.G[P.s]; F.rho[i] = segs.rho[P.s]; F.fnd[i] = segs.fnd ? segs.fnd[P.s] : 0; F.seg[i] = P.s; F.u[i] = P.u;
    if (segs.MOR) F.MOR[i] = segs.MOR[P.s]; if (segs.tau) F.tau[i] = segs.tau[P.s]; if (segs.brittle) F.brittle[i] = segs.brittle[P.s];
  }
  return { F, nodesOf };
}

// ---- mass, modes and the response to a force (step 2)

// lumped mass as one 6×6 block per node: each element's mass split between its ends, with the rotary inertia of each
// half (about its end, and of the section) and its polar inertia in twist. extra[i]: kg carried at node i (leaves, fruit).
export function massBlocks(F, S, extra = null) {
  const n = F.n, Mb = new Float64Array(n * 36), loc = [0, 0, 0];
  const addRot = (nd, R, a, b) => { // Rᵀ diag(a, b, b) R into the rotational block of node nd
    loc[0] = a; loc[1] = b; loc[2] = b;
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { let s = 0; for (let p = 0; p < 3; p++) s += R[p * 3 + i] * loc[p] * R[p * 3 + j]; Mb[nd * 36 + (3 + i) * 6 + 3 + j] += s; }
  };
  for (let i = 0; i < n; i++) {
    const p = F.par[i]; if (p < 0) continue; const L = S.L[i], r = F.r[i], A = Math.PI * r * r, I = Math.PI * r ** 4 / 4, m = F.rho[i] * A * L, R = S.R.subarray(i * 9, i * 9 + 9);
    for (const nd of [p, i]) { for (let d = 0; d < 3; d++) Mb[nd * 36 + d * 7] += m / 2; addRot(nd, R, F.rho[i] * 2 * I * L / 2, m * L * L / 24 + F.rho[i] * I * L / 2); }
  }
  if (extra) for (let i = 0; i < n; i++) for (let d = 0; d < 3; d++) Mb[i * 36 + d * 7] += extra[i];
  return Mb;
}
export function mulBlocks(Mb, x, out = new Float64Array(x.length)) {
  const n = x.length / 6;
  for (let i = 0; i < n; i++) for (let a = 0; a < 6; a++) { let s = 0; for (let b = 0; b < 6; b++) s += Mb[i * 36 + a * 6 + b] * x[i * 6 + b]; out[i * 6 + a] = s; }
  return out;
}

// symmetric eigen-decomposition of a small dense matrix (cyclic Jacobi); returns { val, vec (columns) }
export function jacobi(A, q) {
  A = Float64Array.from(A); const V = new Float64Array(q * q); for (let i = 0; i < q; i++) V[i * q + i] = 1;
  for (let sweep = 0; sweep < 60; sweep++) {
    let off = 0; for (let i = 0; i < q; i++) for (let j = i + 1; j < q; j++) off += A[i * q + j] ** 2;
    if (off < 1e-30 * (1 + A.reduce((s, v, k) => (k % (q + 1) === 0 ? s + v * v : s), 0))) break;
    for (let p = 0; p < q; p++) for (let r = p + 1; r < q; r++) {
      const apr = A[p * q + r]; if (Math.abs(apr) < 1e-300) continue;
      const th = (A[r * q + r] - A[p * q + p]) / (2 * apr), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), sn = t * c;
      for (let k = 0; k < q; k++) { const akp = A[k * q + p], akr = A[k * q + r]; A[k * q + p] = c * akp - sn * akr; A[k * q + r] = sn * akp + c * akr; }
      for (let k = 0; k < q; k++) { const apk = A[p * q + k], ark = A[r * q + k]; A[p * q + k] = c * apk - sn * ark; A[r * q + k] = sn * apk + c * ark; }
      for (let k = 0; k < q; k++) { const vkp = V[k * q + p], vkr = V[k * q + r]; V[k * q + p] = c * vkp - sn * vkr; V[k * q + r] = sn * vkp + c * vkr; }
    }
  }
  return { val: Array.from({ length: q }, (_, i) => A[i * q + i]), vec: V };
}

// the lowest p modes of K φ = ω² M φ by block Lanczos on K⁻¹M (one solve with the factorization per Krylov vector),
// with full M-orthogonalization and Rayleigh–Ritz on the whole basis. Blocks of 4 vectors, so near-equal pairs (the
// two bending planes of a round stem) are both found. The p lowest Ritz pairs are returned whether or not each has
// converged: they are M- and K-orthogonal, so the modal equations decouple exactly within the basis, and Krylov
// vectors carry the forced response well (Wilson's load-dependent Ritz vectors). nconv: how many leading pairs have a
// residual |Kφ − ω²Mφ| / |ω²Mφ| under tol, i.e. are true modes. A tree's low spectrum is dense (one cluster per limb),
// so the last few of p are usually Ritz vectors, not modes. maxRuns > 1 grows the basis until all p converge.
// Returns ω (rad/s, ascending), φ (p × 6n, M-normalised: φᵀMφ = 1), nconv and the basis size. A structure without supports has rigid-body
// modes: factor K + c·M then (the ω returned are then of K + cM; subtract c from ω²).
export function modes(Fa, Mb, p, { tol = 1e-4, block = 4, m = Math.max(4 * p, 40), maxRuns = 1, seed = 1 } = {}) {
  const N6 = Fa.n * 6; let rs = seed >>> 0 || 1; const rnd = () => ((rs = (Math.imul(rs, 1103515245) + 12345) >>> 0) / 4294967296 - 0.5);
  const dotv = (a, b) => { let s = 0; for (let k = 0; k < N6; k++) s += a[k] * b[k]; return s; };
  let start = Array.from({ length: block }, (_, j) => { const v = new Float64Array(N6); for (let k = 0; k < N6; k++) v[k] = Fa.held[k] ? 0 : j === 0 ? 1 : rnd(); return v; });
  let free = 0; for (let k = 0; k < N6; k++) if (!Fa.held[k] && Mb[(k / 6 | 0) * 36 + (k % 6) * 7] > 0) free++;
  m = Math.min(m, free); p = Math.min(p, m);
  let out = null, basis = 0;
  for (let run = 0; run < maxRuns; run++, m = Math.ceil(m * 1.5)) {
    const Q = [], MQ = [], W = [];
    const addVec = (v) => { // M-orthogonalize against the basis (twice), normalise; false if nothing new is left
      const n0 = Math.sqrt(Math.max(0, dotv(v, mulBlocks(Mb, v)))); if (!(n0 > 0)) return false;
      for (let pass = 0; pass < 2; pass++) for (let j = 0; j < Q.length; j++) { const c = dotv(v, MQ[j]); if (c) for (let k = 0; k < N6; k++) v[k] -= c * Q[j][k]; }
      const Mv = mulBlocks(Mb, v), nn = Math.sqrt(Math.max(0, dotv(v, Mv))); if (!(nn > 1e-8 * n0)) return false; // (only rounding left: the space is used up)
      for (let k = 0; k < N6; k++) { v[k] /= nn; Mv[k] /= nn; } Q.push(v); MQ.push(Mv); return true;
    };
    let cur = []; for (const v of start) { const c = Float64Array.from(v); if (addVec(c)) cur.push(Q.length - 1); }
    while (Q.length < m && cur.length) {
      const next = [];
      for (const j of cur) { const w = solve(Fa, MQ[j]); W[j] = Float64Array.from(w); if (Q.length >= m) continue; if (addVec(w)) next.push(Q.length - 1); else { const r = new Float64Array(N6); for (let k = 0; k < N6; k++) r[k] = Fa.held[k] ? 0 : rnd(); if (addVec(r)) next.push(Q.length - 1); } }
      cur = next;
    }
    for (let j = 0; j < Q.length; j++) if (!W[j]) W[j] = solve(Fa, MQ[j]);
    const q = Q.length, A = new Float64Array(q * q); // Rayleigh–Ritz on (K, M): A = Qᵀ K Q with Qᵀ M Q = I, eigenvalues ω²
    const KQ = Q.map((v) => kmul(Fa, v, Mb)); // (not Qᵀ M K⁻¹ M Q: its unconverged pairs can hide stiff components behind a low frequency)
    for (let i = 0; i < q; i++) for (let j = i; j < q; j++) A[i * q + j] = A[j * q + i] = (dotv(Q[i], KQ[j]) + dotv(Q[j], KQ[i])) / 2;
    const { val, vec } = jacobi(A, q), ord = val.map((v, i) => i).sort((a, b) => val[a] - val[b]); // smallest ω² first
    const want = Math.min(p, q), phi = new Float64Array(p * N6), w = new Float64Array(p), ritz = [];
    let conv = true, nconv = 0;
    for (let c = 0; c < want; c++) {
      const z = ord[c], v = new Float64Array(N6); for (let i = 0; i < q; i++) { const zi = vec[i * q + z]; if (zi) for (let k = 0; k < N6; k++) v[k] += zi * Q[i][k]; }
      const Mx = mulBlocks(Mb, v), nn = Math.sqrt(dotv(v, Mx)); for (let k = 0; k < N6; k++) { v[k] /= nn; Mx[k] /= nn; }
      const lam = val[z], Kx = kmul(Fa, v, Mb); let rn = 0, mn = 0;
      for (let k = 0; k < N6; k++) { if (Fa.held[k]) continue; rn += (Kx[k] - lam * Mx[k]) ** 2; mn += (lam * Mx[k]) ** 2; }
      if (!(rn <= tol * tol * mn)) conv = false; else if (conv) nconv++;
      phi.set(v, c * N6); w[c] = Math.sqrt(Math.max(0, lam)); ritz.push(v);
    }
    out = { p, n6: N6, w, phi, basis: q, runs: run + 1, converged: conv, nconv }; basis = q;
    if (conv) break;
    start = ritz.slice(0, Math.max(block, Math.min(ritz.length, block * 2)));
  }
  return out;
}

// K x as factored: the assembled blocks, the support springs and any shift c·M (held dofs are not used)
function kmul(Fa, x, Mb) {
  const y = mulK(Fa.F, Fa.S, x);
  for (let k = 0; k < y.length; k++) { const sp = Fa.F.sup[k]; if (sp && sp !== Infinity) y[k] += sp * x[k]; }
  if (Fa.M) { const Mx = mulBlocks(Fa.M, x); for (let k = 0; k < y.length; k++) y[k] += Fa.c * Mx[k]; }
  return y;
}

// the static response the modes leave out (residual flexibility): K⁻¹ b − Σ φ_j φ_jᵀ b / ω_j². Added to the modal
// motion it gives the exact static deflection under b, and the local give at a contact that a few modes miss.
export function residual(Fa, Md, b) {
  const x = solve(Fa, b), N6 = Md.n6;
  for (let j = 0; j < Md.p; j++) { let s = 0; for (let k = 0; k < N6; k++) s += Md.phi[j * N6 + k] * b[k]; s /= Md.w[j] ** 2; for (let k = 0; k < N6; k++) x[k] -= s * Md.phi[j * N6 + k]; }
  return x;
}

// modal state: q, q̇ per mode, advanced exactly over dt with the modal forces f held constant (damping ratio zeta)
export function modalStep(Md, st, f, dt, zeta) {
  for (let j = 0; j < Md.p; j++) {
    const w = Md.w[j], z = typeof zeta === 'number' ? zeta : zeta[j], x0 = st.q[j] - f[j] / (w * w), v0 = st.v[j];
    if (z < 1) {
      const wd = w * Math.sqrt(1 - z * z), e = Math.exp(-z * w * dt), c = Math.cos(wd * dt), s = Math.sin(wd * dt);
      st.q[j] = e * (x0 * (c + z * w / wd * s) + v0 * s / wd) + f[j] / (w * w);
      st.v[j] = e * (v0 * (c - z * w / wd * s) - x0 * w * w / wd * s);
    } else { const e = Math.exp(-w * dt); st.q[j] = e * (x0 + (v0 + w * x0) * dt) + f[j] / (w * w); st.v[j] = e * (v0 - w * (v0 + w * x0) * dt); } // critically damped (or over: treated as critical)
  }
}
export function modalForces(Md, b, out = new Float64Array(Md.p)) { const N6 = Md.n6; for (let j = 0; j < Md.p; j++) { let s = 0; for (let k = 0; k < N6; k++) s += Md.phi[j * N6 + k] * b[k]; out[j] = s; } return out; }

// y = K x with the assembled blocks (no supports): for checks and for buckling / geometric-stiffness products
export function mulK(F, S, x, out = new Float64Array(x.length)) {
  out.fill(0);
  for (let i = 0; i < F.n; i++) {
    for (let a = 0; a < 6; a++) { let s = 0; for (let b = 0; b < 6; b++) s += S.Kd[i * 36 + a * 6 + b] * x[i * 6 + b]; out[i * 6 + a] += s; }
    const p = F.par[i]; if (p < 0) continue;
    for (let a = 0; a < 6; a++) { let s = 0, t = 0; for (let b = 0; b < 6; b++) { s += S.Ko[i * 36 + a * 6 + b] * x[p * 6 + b]; t += S.Ko[i * 36 + b * 6 + a] * x[i * 6 + b]; } out[i * 6 + a] += s; out[p * 6 + a] += t; }
  }
  return out;
}

// ---- the outcome query (step 3)

// everything the query needs about one structure, computed once when it comes near: factorization, gravity's load,
// the stresses it already carries, and (with modes) its Ritz basis
export function prepare(F, { extra = null, modes: p = 0 } = {}) {
  const S = assemble(F), Fa = factor(F, S);
  const T = { F, S, Fa, extra, g: null, fg: null };
  if (!Fa.ok) return T;
  T.g = gravity(F, S, 9.81, extra); const xg = solve(Fa, T.g); T.fg = new Float64Array(F.n * 12); memberForces(F, S, xg, T.fg); T.xg = xg;
  if (p) { T.Mb = massBlocks(F, S, extra); T.modes = modes(Fa, T.Mb, p); }
  return T;
}

// the stress state of element i under gravity plus s times a unit load case (raw end forces fu), as the largest ratio
// to strength over both ends: bending + axial against MOR, twist against tau
function ratioAt(F, fg, fu, i, s) {
  const r = F.r[i], A = Math.PI * r * r, I = Math.PI * r ** 4 / 4, o = i * 12;
  let worst = 0;
  for (const e of [0, 6]) {
    const N = fg[o + e] + s * fu[o + e], T = fg[o + e + 3] + s * fu[o + e + 3], My = fg[o + e + 4] + s * fu[o + e + 4], Mz = fg[o + e + 5] + s * fu[o + e + 5];
    const sb = Math.hypot(My, Mz) * r / I + Math.abs(N) / A, st = Math.abs(T) * r / (2 * I);
    worst = Math.max(worst, sb / F.MOR[i], st / F.tau[i]);
  }
  return worst;
}

// the stress ratio of element i under gravity's stresses (T.fg) plus those of a displacement field x (6n), against its
// strength (the larger of bending + axial over MOR and twist over tau, at either end)
const _k12 = new Float64Array(144), _u12 = new Float64Array(12);
export function elementRatio(F, T, x, i, fu = new Float64Array(12)) {
  const p = F.par[i]; if (p < 0 || !(F.MOR[i] < Infinity)) return 0;
  const R = T.S.R.subarray(i * 9, i * 9 + 9), L = T.S.L[i];
  for (let e = 0; e < 4; e++) { const nd = e < 2 ? p : i, o = (e % 2) * 3; for (let a = 0; a < 3; a++) { let s = 0; for (let b = 0; b < 3; b++) s += R[a * 3 + b] * x[nd * 6 + o + b]; _u12[e * 3 + a] = s; } }
  localK(L, F.E[i], F.G[i], F.r[i], _k12);
  for (let a = 0; a < 12; a++) { let s = 0; for (let b = 0; b < 12; b++) s += _k12[a * 12 + b] * _u12[b]; fu[a] = s; }
  const r = F.r[i], A = Math.PI * r * r, I = Math.PI * r ** 4 / 4, g = T.fg, o = i * 12; let worst = 0;
  for (const e of [0, 6]) {
    const N = g[o + e] + fu[e], Tq = g[o + e + 3] + fu[e + 3], My = g[o + e + 4] + fu[e + 4], Mz = g[o + e + 5] + fu[e + 5];
    worst = Math.max(worst, (Math.hypot(My, Mz) * r / I + Math.abs(N) / A) / F.MOR[i], Math.abs(Tq) * r / (2 * I) / F.tau[i]);
  }
  return worst;
}

// What a force does to a structure. node: where it acts; dir: unit direction; Fmax: the most the body part would put
// in; dClear: if set, the body only needs to move the point this far along dir (passing by), so the force is
// min(Fmax, dClear / compliance); unset, the full Fmax is applied (a grab or a pull). still: below this displacement
// it does not move. Linear statics about the loaded rest state (gravity's stresses included).
// Returns { kind: 'free' | 'still' | 'bends' | 'breaks', c (m/N compliance along dir), F (force applied or at failure),
// u (displacement along dir), at (failing element), brittle, crotch, d (distance from the contact to the failure) }
export function respond(T, node, dir, Fmax, { dClear = null, still = 0.01 } = {}) {
  const { F, S, Fa } = T;
  if (!Fa.ok) return { kind: 'free' };
  const b = new Float64Array(F.n * 6); for (let d = 0; d < 3; d++) b[node * 6 + d] = dir[d];
  const x = solve(Fa, b), c = x[node * 6] * dir[0] + x[node * 6 + 1] * dir[1] + x[node * 6 + 2] * dir[2];
  const Fapp = dClear != null ? Math.min(Fmax, dClear / Math.max(c, 1e-12)) : Fmax;
  const fu = new Float64Array(F.n * 12); memberForces(F, S, x, fu);
  let at = -1, Fb = Infinity; // the weakest element: the smallest force that fails it, if under Fapp (bisection: the ratio is convex in s)
  for (let i = 0; i < F.n; i++) {
    if (F.par[i] < 0 || !(F.MOR[i] < Infinity)) continue;
    if (ratioAt(F, T.fg, fu, i, Fapp) < 1) continue;
    let lo = 0, hi = Fapp; if (ratioAt(F, T.fg, fu, i, 0) >= 1) hi = 0;
    for (let k = 0; k < 40 && hi > 0; k++) { const mid = (lo + hi) / 2; if (ratioAt(F, T.fg, fu, i, mid) >= 1) hi = mid; else lo = mid; }
    if (hi < Fb) { Fb = hi; at = i; }
  }
  if (at >= 0) {
    const d = Math.hypot(F.X[at * 3] - F.X[node * 3], F.X[at * 3 + 1] - F.X[node * 3 + 1], F.X[at * 3 + 2] - F.X[node * 3 + 2]);
    return { kind: 'breaks', c, F: Fb, u: c * Fb, at, brittle: F.brittle[at], crotch: F.crotch[at], stub: F.par[at] >= 0 && F.collar[F.par[at]] ? 1 : 0, d };
  }
  const u = c * Fapp;
  return { kind: u < still ? 'still' : 'bends', c, F: Fapp, u };
}

// the job a worker runs for a live structure (src/structures.js modeJob): build, factor, Ritz modes
export function runModeJob(J) {
  const F = create(J.n); for (const k of ['X', 'par', 'r', 'E', 'G', 'rho', 'sup', 'fnd']) F[k].set(J[k]);
  const S = assemble(F), Fa = factor(F, S); if (!Fa.ok) return null;
  const Md = modes(Fa, massBlocks(F, S, J.extra), J.p, { m: Math.max(3 * J.p, 24) }); return { w: Md.w, phi: Md.phi, p: Md.p, n6: Md.n6 };
}

// every node's own compliance at once: the 6×6 diagonal blocks of K⁻¹, in one pass from the roots out (selected
// inversion on the tree factor). K is the precision of a Gaussian on a tree, so given its parent a node is distributed
// with precision D_i and mean −Lm_i x_p: Z_ii = D_i⁻¹ + Lm_i Z_pp Lm_iᵀ. Held dofs are 0. Soil and supports are in K,
// so this is exact for any structure the factor holds.
export function diagInverse(Fa) {
  const { n, par, D, Lm, held } = Fa, Z = new Float64Array(n * 36), col = new Float64Array(6), T = new Float64Array(36);
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < 6; c++) { col.fill(0); col[c] = 1; cholSolve(D, i * 36, col, 0); for (let r = 0; r < 6; r++) Z[i * 36 + r * 6 + c] = col[r]; } // D_i⁻¹
    const p = par[i];
    if (p >= 0) {
      for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) { let s = 0; for (let k = 0; k < 6; k++) s += Lm[i * 36 + a * 6 + k] * Z[p * 36 + k * 6 + b]; T[a * 6 + b] = s; }
      for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) { let s = 0; for (let k = 0; k < 6; k++) s += T[a * 6 + k] * Lm[i * 36 + b * 6 + k]; Z[i * 36 + a * 6 + b] += s; }
    }
    for (let d = 0; d < 6; d++) if (held[i * 6 + d]) for (let e = 0; e < 6; e++) { Z[i * 36 + d * 6 + e] = 0; Z[i * 36 + e * 6 + d] = 0; }
  }
  return Z;
}
