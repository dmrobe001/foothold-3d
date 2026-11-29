// Checks of src/frame.js against textbook results and a dense solver (node tools/frame-test.mjs).
// Each check prints measured, expected and the relative error; the run fails if any is off by more than its tolerance.
import * as FR from '../src/frame.js';
import * as PL from '../src/plants.js';
import { plantFrame as plantFrame0 } from '../src/plant-frame.js';

let fails = 0;
const rows = [];
function check(name, got, want, tol) {
  const err = Math.abs(got - want) / Math.max(Math.abs(want), 1e-300), ok = err <= tol;
  if (!ok) fails++; rows.push([ok ? 'ok' : 'FAIL', name, got.toPrecision(6), want.toPrecision(6), err.toExponential(1), tol.toExponential(0)]);
}

// a straight chain of m elements from a to b, all one section; node 0 at a
function chain(a, b, m, { r = 0.02, E = 10e9, G = 0.7e9, rho = 600 } = {}) {
  const F = FR.create(m + 1);
  for (let i = 0; i <= m; i++) { for (let d = 0; d < 3; d++) F.X[i * 3 + d] = a[d] + (b[d] - a[d]) * i / m; F.par[i] = i - 1; F.r[i] = r; F.E[i] = E; F.G[i] = G; F.rho[i] = rho; }
  F.par[0] = -1; return F;
}
const clamp = (F, i) => { for (let d = 0; d < 6; d++) F.sup[i * 6 + d] = Infinity; };
const load = (F, i, v) => { const b = new Float64Array(F.n * 6); for (let d = 0; d < 6; d++) b[i * 6 + d] = v[d] || 0; return b; };
const sec = (r) => ({ A: Math.PI * r * r, I: Math.PI * r ** 4 / 4, J: Math.PI * r ** 4 / 2 });
const dot = (x, i, v) => x[i * 6] * v[0] + x[i * 6 + 1] * v[1] + x[i * 6 + 2] * v[2];

const E = 10e9, G = 0.7e9, r = 0.02, { A, I, J } = sec(r), P = 50;

// 1. cantilever, tip loads, along an arbitrary direction in 3D (so the rotation into local axes is exercised)
{
  const L = 2, dir = [0.3, 0.8, -0.52], dl = Math.hypot(...dir), e = dir.map((v) => v / dl);
  let t = [e[1], -e[0], 0]; const tl = Math.hypot(...t); t = t.map((v) => v / tl); // a direction across the beam
  const F = chain([0, 0, 0], e.map((v) => v * L), 8); clamp(F, 0);
  const Fa = FR.factor(F), tip = F.n - 1;
  let x = FR.solve(Fa, load(F, tip, [t[0] * P, t[1] * P, t[2] * P]));
  check('cantilever tip deflection PL³/3EI', dot(x, tip, t), P * L ** 3 / (3 * E * I), 1e-6);
  const mf = FR.memberForces(F, Fa.S, x);
  check('cantilever root moment PL', mf[1 * 6 + 2], P * L, 1e-6);
  x = FR.solve(Fa, load(F, tip, [e[0] * P, e[1] * P, e[2] * P]));
  check('axial PL/EA', dot(x, tip, e), P * L / (E * A), 1e-6);
  x = FR.solve(Fa, load(F, tip, [0, 0, 0, e[0] * 10, e[1] * 10, e[2] * 10]));
  check('torsion TL/GJ', x[tip * 6 + 3] * e[0] + x[tip * 6 + 4] * e[1] + x[tip * 6 + 5] * e[2], 10 * L / (G * J), 1e-6);
}

// 2. cantilever under its own weight, horizontal: wL⁴/8EI (weight lumped to nodes: converges with elements)
{
  const L = 2, m = 40, F = chain([0, 0, 0], [L, 0, 0], m); clamp(F, 0);
  const S = FR.assemble(F), Fa = FR.factor(F, S), x = FR.solve(Fa, FR.gravity(F, S));
  const w = 600 * A * 9.81;
  check('self-weight sag wL⁴/8EI (40 elements)', -x[m * 6 + 1], w * L ** 4 / (8 * E * I), 2e-3);
}

// 3. L-frame: a vertical post (h) clamped at its foot, a horizontal arm (a) welded to its top. The welded corner
// carries moment and torsion from the arm into the post.
{
  const h = 1.5, a = 1.0, m = 6, F = FR.create(2 * m + 1);
  for (let i = 0; i <= 2 * m; i++) {
    const X = i <= m ? [0, h * i / m, 0] : [a * (i - m) / m, h, 0];
    F.X.set(X, i * 3); F.par[i] = i - 1; F.r[i] = r; F.E[i] = E; F.G[i] = G; F.rho[i] = 600;
  }
  clamp(F, 0); const Fa = FR.factor(F), tip = 2 * m;
  let x = FR.solve(Fa, load(F, tip, [0, -P, 0])); // in the frame's plane: arm bending, post bending under P·a, post shortening
  check('L-frame, load in plane', -x[tip * 6 + 1], P * a ** 3 / (3 * E * I) + P * a * a * h / (E * I) + P * h / (E * A), 1e-6);
  x = FR.solve(Fa, load(F, tip, [0, 0, P])); // out of plane: arm bending, post bending, and the post twisting under P·a
  check('L-frame, load out of plane (torsion)', x[tip * 6 + 2], P * a ** 3 / (3 * E * I) + P * h ** 3 / (3 * E * I) + P * a * a * h / (G * J), 1e-6);
}

// 4. simply supported span (pinned at both ends: translations held, rotations free): center load PL³/48EI.
// This is a root arching out of the soil and back in.
{
  const L = 2, m = 10, F = chain([0, 0, 0], [L, 0, 0], m);
  for (const i of [0, m]) for (let d = 0; d < 3; d++) F.sup[i * 6 + d] = Infinity;
  F.sup[0 * 6 + 3] = Infinity; // hold the spin about the span's axis (otherwise free: a mechanism)
  const Fa = FR.factor(F), x = FR.solve(Fa, load(F, m / 2, [0, -P, 0]));
  check('pinned span PL³/48EI', -x[(m / 2) * 6 + 1], P * L ** 3 / (48 * E * I), 1e-6);
}

// 5. beam on soil (Winkler foundation), long, a point load in the middle: Hetényi's infinite beam, w = Pβ/2k,
// β = (k/4EI)^¼. With the soil lumped to nodes it converges as elements shrink.
{
  const k = 2e5, beta = (k / (4 * E * I)) ** 0.25, L = 12 / beta, m = 400, F = chain([0, 0, 0], [L, 0, 0], m);
  for (let i = 1; i <= m; i++) F.fnd[i] = k;
  F.sup[0 * 6 + 3] = Infinity; // the spin about the axis is the only thing soil does not hold
  const Fa = FR.factor(F), x = FR.solve(Fa, load(F, m / 2, [0, -P, 0]));
  check('beam on soil Pβ/2k (Hetényi)', -x[(m / 2) * 6 + 1], P * beta / (2 * k), 2e-3);
}

// 6. a mechanism is reported, not solved: nothing holds it
{
  const F = chain([0, 0, 0], [1, 0, 0], 4); const Fa = FR.factor(F);
  check('unsupported structure flagged (1 = flagged)', Fa.ok ? 0 : 1, 1, 0);
}

// 7. the tree factorization against a dense solve, on a random branching frame with mixed supports
function dense(F) {
  const n6 = F.n * 6, K = new Float64Array(n6 * n6), S = FR.assemble(F);
  for (let i = 0; i < F.n; i++) {
    for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) K[(i * 6 + a) * n6 + i * 6 + b] += S.Kd[i * 36 + a * 6 + b];
    const p = F.par[i]; if (p >= 0) for (let a = 0; a < 6; a++) for (let b = 0; b < 6; b++) { const v = S.Ko[i * 36 + a * 6 + b]; K[(i * 6 + a) * n6 + p * 6 + b] += v; K[(p * 6 + b) * n6 + i * 6 + a] += v; }
    for (let d = 0; d < 6; d++) { const s = F.sup[i * 6 + d]; if (s && s !== Infinity) K[(i * 6 + d) * n6 + i * 6 + d] += s; }
  }
  for (let i = 0; i < F.n; i++) for (let d = 0; d < 6; d++) if (F.sup[i * 6 + d] === Infinity) { const q = i * 6 + d; for (let j = 0; j < n6; j++) { K[q * n6 + j] = 0; K[j * n6 + q] = 0; } K[q * n6 + q] = 1; } // held: dropped (the rhs there is zeroed by the caller)
  return K;
}
function gauss(K, b, n) { // dense Gaussian elimination with partial pivoting
  const A = Float64Array.from(K), x = Float64Array.from(b);
  for (let c = 0; c < n; c++) {
    let p = c; for (let r2 = c + 1; r2 < n; r2++) if (Math.abs(A[r2 * n + c]) > Math.abs(A[p * n + c])) p = r2;
    if (p !== c) { for (let j = 0; j < n; j++) { const t = A[c * n + j]; A[c * n + j] = A[p * n + j]; A[p * n + j] = t; } const t = x[c]; x[c] = x[p]; x[p] = t; }
    for (let r2 = c + 1; r2 < n; r2++) { const f = A[r2 * n + c] / A[c * n + c]; if (!f) continue; for (let j = c; j < n; j++) A[r2 * n + j] -= f * A[c * n + j]; x[r2] -= f * x[c]; }
  }
  for (let c = n - 1; c >= 0; c--) { let s = x[c]; for (let j = c + 1; j < n; j++) s -= A[c * n + j] * x[j]; x[c] = s / A[c * n + c]; }
  return x;
}
let rs = 12345; const rnd = () => ((rs = (rs * 1103515245 + 12345) >>> 0) / 4294967296);
function randomTree(n) {
  const F = FR.create(n);
  for (let i = 1; i < n; i++) {
    const p = Math.floor(rnd() * i); F.par[i] = p;
    for (let d = 0; d < 3; d++) F.X[i * 3 + d] = F.X[p * 3 + d] + (rnd() - 0.5) * 0.6 + (d === 1 ? 0.3 : 0);
    F.r[i] = 0.005 + 0.03 * rnd(); F.E[i] = 8e9 + 4e9 * rnd(); F.G[i] = F.E[i] / 15; F.rho[i] = 500 + 300 * rnd(); F.fnd[i] = rnd() < 0.1 ? 1e5 : 0;
  }
  F.par[0] = -1; for (let d = 0; d < 6; d++) F.sup[d] = 1e9 * (1 + d); // the root held by stiff springs (not a penalty: comparable with the dense matrix)
  for (let k = 0; k < 3; k++) { const i = 1 + Math.floor(rnd() * (n - 1)); F.sup[i * 6 + 1] = 1e6; } // a few resting points
  return F;
}
{
  const F = randomTree(80), b = new Float64Array(F.n * 6); for (let q = 0; q < b.length; q++) b[q] = rnd() - 0.5;
  const x = FR.solve(FR.factor(F), b), xd = gauss(dense(F), b, F.n * 6);
  let e = 0, m = 0; for (let q = 0; q < b.length; q++) { e = Math.max(e, Math.abs(x[q] - xd[q])); m = Math.max(m, Math.abs(xd[q])); }
  check('tree factor vs dense solve (80 nodes, worst entry)', m - e, m, 1e-8);
}

// 8. a grown tree from the game's generator: built, solved under its own weight and a push, and timed
const wood = (sp) => PL.ARCH[sp].wood, plantFrame = (P, maxEl) => plantFrame0(P, { maxEl, foliage: false });
const timing = [];
for (const [sp, d] of [[0, 4], [2, 12], [0, 30]]) {
  const h = 1.3 + d * 0.55, P = PL.growPlant({ sp, d, h, crownLen: h * 0.6, cr: 0.4 + d * 0.06, seed: 7 });
  const { F } = plantFrame(P, 0.25);
  const t0 = performance.now(); let S, Fa; for (let k = 0; k < 20; k++) { S = FR.assemble(F); Fa = FR.factor(F, S); } const tf = (performance.now() - t0) / 20;
  const g = FR.gravity(F, S), t1 = performance.now(); let x; for (let k = 0; k < 50; k++) x = FR.solve(Fa, g); const ts = (performance.now() - t1) / 50;
  let tip = 0, sag = 0; for (let i = 0; i < F.n; i++) if (-x[i * 6 + 1] > sag) { sag = -x[i * 6 + 1]; tip = i; }
  const mf = FR.memberForces(F, S, x); let smax = 0; for (let i = 1; i < F.n; i++) smax = Math.max(smax, mf[i * 6 + 4]);
  timing.push([PL.ARCH[sp].name, `${d} cm`, P.n, F.n, tf.toFixed(2), ts.toFixed(3), (sag * 100).toFixed(1), (smax / 1e6).toFixed(1), wood(sp).MOR]);
  if (F.n < 400) { // verify this real tree against the dense solver too
    const gz = Float64Array.from(g); for (let q = 0; q < 6; q++) gz[q] = 0; const K = dense(F), N6 = F.n * 6, xd = gauss(K, gz, N6);
    const resid = (v) => { let e = 0, m = 0; for (let a = 0; a < N6; a++) { let s = -gz[a]; for (let c = 0; c < N6; c++) s += K[a * N6 + c] * v[c]; e = Math.max(e, Math.abs(s)); m = Math.max(m, Math.abs(gz[a])); } return e / m; };
    let e = 0, m = 0; for (let q = 0; q < g.length; q++) { e = Math.max(e, Math.abs(x[q] - xd[q])); m = Math.max(m, Math.abs(xd[q])); }
    check(`grown ${PL.ARCH[sp].name} ${d} cm vs dense (worst entry)`, m - e, m, 1e-5);
    check(`grown ${PL.ARCH[sp].name} ${d} cm residual |Kx−b|/|b|, tree factor (0 = exact)`, 1 + resid(x), 1, 1e-7);
    check(`grown ${PL.ARCH[sp].name} ${d} cm residual, dense solve (for scale)`, 1 + resid(xd), 1, 1e-7);
  }
}

// 9. every node's compliance at once (selected inversion) against a solve per node, on a grown fir with roots in soil
{
  const h = 1.3 + 4 * 0.55, P = PL.growPlant({ sp: 0, d: 4, h, crownLen: h * 0.6, cr: 0.64, seed: 7 }), R = PL.growRoots({ sp: 0, d: 4, seed: 3 });
  const { F } = plantFrame0(P, { roots: R, foliage: false }), Fa = FR.factor(F), Z = FR.diagInverse(Fa);
  let worst = 0, scale = 0; const t0 = performance.now(); FR.diagInverse(Fa); const tz = performance.now() - t0;
  for (let i = 1; i < F.n; i += 7) for (let d = 0; d < 3; d++) { const b = new Float64Array(F.n * 6); b[i * 6 + d] = 1; const x = FR.solve(Fa, b); for (let e = 0; e < 6; e++) { worst = Math.max(worst, Math.abs(x[i * 6 + e] - Z[i * 36 + e * 6 + d])); scale = Math.max(scale, Math.abs(x[i * 6 + e])); } }
  check(`compliance diagonal vs solves (${F.n} nodes, with roots on soil; worst entry, as 1 + it / largest)`, 1 + worst / scale, 1, 1e-9);
  rows.push(['info', `all ${F.n} diagonal blocks in`, tz.toFixed(1) + ' ms', '', '', '']);
}

console.log('\n' + ['', 'check', 'measured', 'expected', 'rel. error', 'tolerance'].join(' | '));
for (const r2 of rows) console.log(r2.join(' | '));
console.log('\n' + ['species', 'dbh', 'segments', 'frame nodes', 'assemble+factor ms', 'solve ms', 'largest self-weight sag cm', 'peak stress MPa', 'MOR MPa'].join(' | '));
for (const r2 of timing) console.log(r2.join(' | '));
console.log(fails ? `\n${fails} FAILED` : '\nall passed'); process.exit(fails ? 1 : 0);
