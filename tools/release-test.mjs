// Release check (docs/physics-v2.md, step 4): a twig held by a force, then let go at once. The live structure (12 modes +
// an attachment vector at the held point) against implicit time stepping of every degree of freedom (Newmark average
// acceleration, 80 steps a frame), both undamped. Also the earlier model's way, modes + a static residual, to show the
// one-frame snap back. node tools/release-test.mjs
import * as ST from '../src/structures.js';
import * as FR from '../src/frame.js';
import * as PL from '../src/plants.js';
import { woodProps } from '../src/plant-frame.js';
import { mulberry32 } from '../src/worldgen.js';
ST.setDamping(0, 0);
const P = (() => { const d = 2, h = 1.3 + d * 0.55; return PL.growPlant({ sp: 3, d, h, crownLen: h * 0.85, cr: 0.52, seed: 7 }); })();
const n = P.n, ws = new Float32Array(n * 7), r1 = new Float32Array(n), rnd = mulberry32(5);
for (let i = 0; i < n; i++) { for (let d = 0; d < 3; d++) { ws[i * 7 + d] = P.p0[i * 3 + d]; ws[i * 7 + 3 + d] = P.p1[i * 3 + d]; } ws[i * 7 + 6] = P.r0[i]; r1[i] = P.r1[i]; }
const wood = Array.from({ length: n }, (_, i) => woodProps(PL.ARCH[3].wood, false, (P.r0[i] + P.r1[i]) / 2, rnd));
const spec = { n, par: P.par, ws, r1, wood: (s) => wood[s], clampRoots: true, ground: () => 0, seed: 3 };
const S = ST.build(spec, 12);
// the held point: the end of a twig high and far out
let seg = -1, best = -Infinity; const kids = new Uint8Array(n); for (let i = 0; i < n; i++) if (P.par[i] >= 0) kids[P.par[i]] = 1;
for (let i = 0; i < n; i++) if (!kids[i] && P.st[i] === PL.LIVE) { const sc = P.p1[i * 3 + 1] + 2 * Math.hypot(P.p1[i * 3], P.p1[i * 3 + 2]); if (sc > best) { best = sc; seg = i; } }
const j = S.map[seg], node = S.nodesOf[j].ids[S.nodesOf[j].ids.length - 1], dir = [0, 0, 1], F0 = 0.5;
const force = (t) => (t <= 0.5 + 1e-9 ? F0 * Math.min(1, t / 0.3) : 0); // on over 0.3 s, held, let go at 0.5 s at once
// reference: every degree of freedom (same frame and mass as the structure's)
const F = FR.create(S.F.n); for (const k of ['X', 'par', 'r', 'E', 'G', 'sup']) F[k].set(S.F[k]); F.rho.set(new Float64Array(S.F.n).fill(1)); // (rho: only used through Mb below)
const Sa = FR.assemble(F), Mb = S.Mb, dtN = 1 / 60 / 80, FaN = FR.factor(F, Sa, { M: Mb, c: 4 / dtN / dtN }), N6 = F.n * 6; if (!FaN.ok) console.log("reference factor failed at node", FaN.free);
let x = new Float64Array(N6), v = new Float64Array(N6), a = new Float64Array(N6); const ref = [];
for (let s = 0; s < 60 * 80; s++) {
  const t = (s + 1) * dtN, rhs = new Float64Array(N6); for (let k = 0; k < N6; k++) rhs[k] = 4 / dtN / dtN * x[k] + 4 / dtN * v[k] + a[k];
  const r2 = FR.mulBlocks(Mb, rhs); for (let d = 0; d < 3; d++) r2[node * 6 + d] += dir[d] * force(t);
  const xn = FR.solve(FaN, r2); for (let k = 0; k < N6; k++) { const an = 4 / dtN / dtN * (xn[k] - x[k]) - 4 / dtN * v[k] - a[k]; v[k] += dtN / 2 * (a[k] + an); a[k] = an; } x = xn;
  if ((s + 1) % 80 === 0) ref.push(x[node * 6 + 2]);
}
// the live structure at the game's frame rate, the load as given
const live = []; for (let f = 1; f <= 60; f++) { const t = f / 60, Fm = force(t - 1 / 120); ST.step(S, 1 / 60, [], Fm > 0 ? [{ seg, t: 1, F: [0, 0, Fm] }] : []); live.push(ST.moved(S, node, dir)); }
// the earlier way: 12 modes + a static residual (quasi-static), stepped exactly with the same frame
const T0 = FR.prepare(F), Md = FR.modes(T0.Fa, Mb, 12), b1 = new Float64Array(N6); b1[node * 6 + 2] = 1;
const fm1 = FR.modalForces(Md, b1), res1 = FR.residual(T0.Fa, Md, b1), st = { q: new Float64Array(12), v: new Float64Array(12) }, old = [];
for (let f = 1; f <= 60; f++) { const t = f / 60, Fm = force(t - 1 / 120); FR.modalStep(Md, st, fm1.map((q) => q * Fm), 1 / 60, 0); let u = res1[node * 6 + 2] * force(t); for (let m = 0; m < 12; m++) u += Md.phi[m * N6 + node * 6 + 2] * st.q[m]; old.push(u); }
const at = (arr, t) => arr[Math.round(t * 60) - 1];
console.log('held twig end, displacement along the push (cm), frames at 60 per second; let go at 0.5 s');
console.log(['t s', 'reference (all DOF)', 'live (modes + attachment)', 'earlier (modes + static residual)'].join(' | '));
for (const t of [0.45, 0.5, 0.5167, 0.5333, 0.55, 0.5667, 0.6, 0.65, 0.7, 0.8, 1.0]) console.log([t.toFixed(3), (100 * at(ref, t)).toFixed(2), (100 * at(live, t)).toFixed(2), (100 * at(old, t)).toFixed(2)].join(' | '));
const rms = (A) => { let e = 0, mx = 0; for (let f = 30; f < 60; f++) { e += (A[f] - ref[f]) ** 2; mx = Math.max(mx, Math.abs(ref[f])); } return (100 * Math.sqrt(e / 30) / mx).toFixed(1) + ' %'; };
console.log(`after release, RMS error / peak: live ${rms(live)}, earlier ${rms(old)}; held twig: ${(S.F.r[node] * 1000).toFixed(1)} mm radius`);
