// Step 2 checks (docs/physics-v2.md): mass, modes, gravity's geometric stiffness, and the modal response with residual
// flexibility against a full time-stepping solve. node tools/modes-test.mjs
import * as FR from '../src/frame.js';
import * as PL from '../src/plants.js';
import { plantFrame } from '../src/plant-frame.js';

let fails = 0; const rows = [];
function check(name, got, want, tol) {
  const err = Math.abs(got - want) / Math.max(Math.abs(want), 1e-300), ok = err <= tol;
  if (!ok) fails++; rows.push([ok ? 'ok' : 'FAIL', name, (+got).toPrecision(6), (+want).toPrecision(6), err.toExponential(1), tol.toExponential(0)]);
}
function chain(a, b, m, { r = 0.02, E = 10e9, G = 0.7e9, rho = 600 } = {}) {
  const F = FR.create(m + 1);
  for (let i = 0; i <= m; i++) { for (let d = 0; d < 3; d++) F.X[i * 3 + d] = a[d] + (b[d] - a[d]) * i / m; F.par[i] = i - 1; F.r[i] = r; F.E[i] = E; F.G[i] = G; F.rho[i] = rho; }
  F.par[0] = -1; return F;
}
const clamp = (F, i) => { for (let d = 0; d < 6; d++) F.sup[i * 6 + d] = Infinity; };
const E = 10e9, G = 0.7e9, rho = 600, r = 0.02, A = Math.PI * r * r, I = Math.PI * r ** 4 / 4;

// 1. cantilever modes: bending (Euler–Bernoulli, βL = 1.8751, 4.6941, 7.8548; each twice, one per plane) and the first twist
{
  const L = 2, F = chain([0, 0, 0], [0.4, 0.3, L * 0.87], 60); clamp(F, 0); // (an arbitrary direction; length ≈ 2.0)
  const Lr = Math.hypot(0.4, 0.3, L * 0.87), S = FR.assemble(F), Fa = FR.factor(F, S), Mb = FR.massBlocks(F, S), Md = FR.modes(Fa, Mb, 7);
  const c = Math.sqrt(E * I / (rho * A)) / Lr ** 2;
  [1.8751, 1.8751, 4.6941, 4.6941, 7.8548, 7.8548].forEach((b, j) => check(`cantilever bending mode ${j + 1}, ω (rad/s)`, Md.w[j], b * b * c, 3e-3));
  check('cantilever first twist, ω = (π/2L)√(G/ρ)', Md.w[6], Math.PI / (2 * Lr) * Math.sqrt(G / rho), 3e-3);
  let off = 0; const N6 = Md.n6; for (let a = 0; a < 7; a++) for (let b = 0; b < 7; b++) { const Mx = FR.mulBlocks(Mb, Md.phi.subarray(b * N6, (b + 1) * N6)); let s = 0; for (let k = 0; k < N6; k++) s += Md.phi[a * N6 + k] * Mx[k]; off = Math.max(off, Math.abs(s - (a === b ? 1 : 0))); }
  check('modes M-orthonormal (worst |φᵀMφ − I|, as 1 + it)', 1 + off, 1, 1e-8);
}

// 2. geometric stiffness: a cantilever column buckles at π²EI/4L² (inverse iteration on K x = λ (−K_G) x)
{
  const L = 2, F = chain([0, 0, 0], [0, L, 0], 40); clamp(F, 0);
  const S = FR.assemble(F), Fa = FR.factor(F, S), N = new Float64Array(F.n).fill(-1), SG = FR.assemble(F, { N, KG: true });
  let x = new Float64Array(F.n * 6); for (let i = 0; i < F.n; i++) x[i * 6] = i / F.n; let lam = 0;
  for (let it = 0; it < 200; it++) { const b = FR.mulK(F, SG, x).map((v) => -v); for (let d = 0; d < 6; d++) b[d] = 0; const y = FR.solve(Fa, b); let num = 0, den = 0; const By = FR.mulK(F, SG, y).map((v) => -v); for (let k = 6; k < y.length; k++) { num += y[k] * b[k]; den += y[k] * By[k]; } lam = num / den; const m = Math.max(...y.map(Math.abs)); x = y.map((v) => v / m); }
  check('column buckling load π²EI/4L² (N)', lam, Math.PI ** 2 * E * I / (4 * L * L), 1e-3);
  // the same column loaded at 60 % of that: the first frequency drops by about √(1 − 0.6) (exact for a pinned
  // column; for a cantilever a close approximation)
  const Ncomp = new Float64Array(F.n).fill(-0.6 * lam), S2 = FR.assemble(F, { N: Ncomp }), Mb = FR.massBlocks(F, S);
  const w0 = FR.modes(Fa, Mb, 1).w[0], w1 = FR.modes(FR.factor(F, S2), Mb, 1).w[0];
  rows.push(['info', 'column at 60 % of buckling: ω/ω₀ (√0.4 = 0.632 for a pinned column)', (w1 / w0).toPrecision(4), '', '', '']);
}

// 3. grown trees: modes with foliage and gravity's geometric stiffness, and their cost
const trees = [], tree = (sp, d, seed = 7) => { const h = 1.3 + d * 0.55; return PL.growPlant({ sp, d, h, crownLen: h * 0.6, cr: 0.4 + d * 0.06, seed }); };
for (const [sp, d] of [[0, 4], [2, 12], [0, 30]]) {
  const P = tree(sp, d), { F, extra } = plantFrame(P), S0 = FR.assemble(F), Mb = FR.massBlocks(F, S0, extra);
  const g = FR.gravity(F, S0, 9.81, extra), Fa0 = FR.factor(F, S0), mf = FR.memberForces(F, S0, FR.solve(Fa0, g)), N = new Float64Array(F.n); for (let i = 0; i < F.n; i++) N[i] = mf[i * 6];
  const t0 = performance.now(), Md0 = FR.modes(Fa0, Mb, 12), t1 = performance.now();
  const SG = FR.assemble(F, { N }), FaG = FR.factor(F, SG), MdG = FR.modes(FaG, Mb, 12);
  let mass = 0, fol = 0; for (let i = 0; i < F.n; i++) { mass += Mb[i * 36]; fol += extra[i]; }
  trees.push([PL.ARCH[sp].name, `${d} cm`, F.n, mass.toFixed(1), fol.toFixed(1), Array.from(Md0.w.slice(0, 4), (w) => (w / 2 / Math.PI).toFixed(2)).join(', '), Array.from(MdG.w.slice(0, 4), (w) => (w / 2 / Math.PI).toFixed(2)).join(', '), (MdG.w[11] / 2 / Math.PI).toFixed(1), `${Md0.nconv} of 12 (basis ${Md0.basis})`, (t1 - t0).toFixed(0)]);
}

// 4. the response to a push: modal (12 modes) with and without residual flexibility, against a full implicit
// time-stepping solve (Newmark average acceleration, dt = 0.2 ms, undamped, all degrees of freedom).
// 20 N across a twig near the top of a 4 cm fir, ramped on over 0.1 s, held to 0.8 s, let go over 0.05 s, then free to 1.6 s.
const resp = [];
{
  const P = tree(0, 4), { F, extra } = plantFrame(P), S = FR.assemble(F), Mb = FR.massBlocks(F, S, extra), Fa = FR.factor(F, S), N6 = F.n * 6;
  let c = -1, best = -Infinity; // the contact: a twig-end node high and far out (an end node: no element has it as parent)
  const isParent = new Uint8Array(F.n); for (let i = 0; i < F.n; i++) if (F.par[i] >= 0) isParent[F.par[i]] = 1;
  for (let i = 0; i < F.n; i++) if (!isParent[i]) { const s = F.X[i * 3 + 1] + 2 * Math.hypot(F.X[i * 3], F.X[i * 3 + 2]); if (s > best) { best = s; c = i; } }
  let top = 0; for (let i = 0; i < F.n; i++) if (F.seg[i] >= 0 && P.ord[F.seg[i]] === 0 && F.X[i * 3 + 1] > F.X[top * 3 + 1]) top = i; // (the stem's top, picked by the test to watch it)
  const dir = [0, 0, 1], b1 = new Float64Array(N6); for (let d = 0; d < 3; d++) b1[c * 6 + d] = 20 * dir[d];
  const force = (t) => Math.max(0, Math.min(1, t / 0.1, (0.85 - t) / 0.05)), // on over 0.1 s, held, let go over 0.05 s at 0.8 s
    dt = 2e-4, T = 1.6, steps = Math.round(T / dt), watch = [c * 6 + 2, top * 6 + 2];
  // full: (K + 4/dt² M) x⁺ = f⁺ + M (4/dt² x + 4/dt v + a)
  const FaN = FR.factor(F, S, { M: Mb, c: 4 / dt / dt }); let x = new Float64Array(N6), v = new Float64Array(N6), a = new Float64Array(N6);
  const full = watch.map(() => new Float64Array(steps)), rhs = new Float64Array(N6);
  const tf0 = performance.now();
  for (let s = 0; s < steps; s++) {
    const t = (s + 1) * dt; for (let k = 0; k < N6; k++) rhs[k] = 4 / dt / dt * x[k] + 4 / dt * v[k] + a[k];
    const r2 = FR.mulBlocks(Mb, rhs), f = force(t); for (let k = 0; k < N6; k++) r2[k] += b1[k] * f;
    const xn = FR.solve(FaN, r2); for (let k = 0; k < N6; k++) { const an = 4 / dt / dt * (xn[k] - x[k]) - 4 / dt * v[k] - a[k]; v[k] += dt / 2 * (a[k] + an); a[k] = an; } x = xn;
    watch.forEach((w, j) => { full[j][s] = x[w]; });
  }
  const tfull = (performance.now() - tf0) / steps;
  for (const p of [6, 12, 24]) {
    const Md = FR.modes(Fa, Mb, p), fm = FR.modalForces(Md, b1), res = FR.residual(Fa, Md, b1), st = { q: new Float64Array(p), v: new Float64Array(p) }, fq = new Float64Array(p);
    for (const useRes of [false, true]) {
      st.q.fill(0); st.v.fill(0); const err = watch.map(() => ({ e2: 0, m: 0 })), dtm = 1 / 60; // the game's frame
      const tm0 = performance.now(); let n = 0;
      for (let s = 0; s < steps; s++) {
        const t = (s + 1) * dt; // the modal update is exact for piecewise-constant forces; step it on the fine grid with the force at the step's midpoint
        const f = force(t - dt / 2); for (let j = 0; j < p; j++) fq[j] = fm[j] * f; FR.modalStep(Md, st, fq, dt, 0);
        const fe = force(t);
        watch.forEach((w, j) => { let u = 0; for (let k = 0; k < p; k++) u += Md.phi[k * N6 + w] * st.q[k]; if (useRes) u += res[w] * fe; const e = u - full[j][s]; err[j].e2 += e * e; err[j].m = Math.max(err[j].m, Math.abs(full[j][s])); });
        n++;
      }
      // its cost at the game's frame rate (one exact update per frame, then the displacement at one point)
      const tc0 = performance.now(); for (let k = 0; k < 6000; k++) FR.modalStep(Md, st, fq, dtm, 0.05); const tcost = (performance.now() - tc0) / 6000;
      resp.push([`${p} (${Md.nconv} converged)`, useRes ? 'with residual' : 'modes only', ...err.map((e) => (100 * Math.sqrt(e.e2 / n) / e.m).toFixed(2) + ' %'), (tcost * 1000).toFixed(1) + ' µs']);
      if (p === 12 && useRes) { check('12 modes + residual: contact point RMS error / peak < 5 %', Math.sqrt(err[0].e2 / n) / err[0].m < 0.05 ? 1 : 0, 1, 0); check('12 modes + residual: stem top RMS error / peak < 5 %', Math.sqrt(err[1].e2 / n) / err[1].m < 0.05 ? 1 : 0, 1, 0); }
    }
  }
  resp.push(['full', 'Newmark, all DOF', `peak ${(100 * Math.max(...full[0].map(Math.abs))).toFixed(1)} cm`, `peak ${(100 * Math.max(...full[1].map(Math.abs))).toFixed(2)} cm`, `${(tfull * 1000).toFixed(0)} µs / step`]);
  resp.push(['static', 'K⁻¹f (20 N)', `${(100 * FR.solve(Fa, b1)[c * 6 + 2]).toFixed(1)} cm`, `${(100 * FR.solve(Fa, b1)[top * 6 + 2]).toFixed(2)} cm`, '']);
}

console.log('\n' + ['', 'check', 'measured', 'expected', 'rel. error', 'tolerance'].join(' | ')); for (const r2 of rows) console.log(r2.join(' | '));
console.log('\n' + ['species', 'dbh', 'nodes', 'mass kg', 'of it foliage kg', 'first 4 modes Hz', 'with gravity stiffness Hz', '12th mode Hz', 'converged modes', 'modes ms'].join(' | ')); for (const r2 of trees) console.log(r2.join(' | '));
console.log('\n' + ['modes', 'model', 'contact point RMS err / peak', 'stem top RMS err / peak', 'cost per frame'].join(' | ')); for (const r2 of resp) console.log(r2.join(' | '));
console.log(fails ? `\n${fails} FAILED` : '\nall passed'); process.exit(fails ? 1 : 0);
