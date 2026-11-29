// The generation boundary for plant physics (docs/physics-v2.md): a grown plant graph (src/plants.js), with its roots
// (PL.growRoots) if given, becomes one frame (src/frame.js) of numbers. Species and segment state are read here, and only
// here; past this point a root, a trunk and a twig differ only in their numbers.
import * as FR from './frame.js';
import * as PL from './plants.js';
import { mulberry32 } from './worldgen.js';

// Material and strength rules [rough: to be checked against the wood handbook and field data]:
// - E, MOR, specific gravity: the species' green-wood row (PL.ARCH[sp].wood). The handbook's green MOR is measured on
//   5 cm square specimens; thinner green stems bend into far tighter curves before they fail (large deflection, and green
//   wood yields in compression), so their bending strength rises to 5× MOR at 5 mm radius and under, falling linearly
//   to 1× at 2.5 cm radius;
// - dead wood: 1.25× stiffer, but decayed on a standing tree: 0.8× green MOR, and brittle (it separates cleanly when
//   it fails; green wood's fibres hold it on as a hinge);
// - G = E/15 (wood's shear modulus along the grain is roughly 1/12–1/20 of E); shear strength in twist 0.15 × MOR;
// - density: green wood about twice its specific gravity × 1000 (the water it holds), dead wood 1.1×;
// - strength varies from segment to segment: × a lognormal factor with a spread of 18 % (clear wood's MOR varies by
//   about 16 % within a species, after the Wood Handbook; knots and decay add to that);
// - forks: where two partners are near equal (the smaller over 0.7 of the larger's radius) bark can be included in the
//   crotch, and the smaller partner's first element is weaker: × 0.5–0.9, drawn per fork (it fails at the fork).
//   Otherwise the branch has a collar, stronger than the branch (× 1.3 on its first element), so it fails just beyond
//   and leaves a stub;
// - grown to carry itself: trees lay down wood where they are stressed, keeping stress roughly uniform and well under
//   strength (Mattheck's axiom of uniform stress). The generator's shapes are not designed that way, so any element whose
//   self-weight stress is over 0.4 of its strength is thickened until it is not (a few passes, re-solving each time).
//   This changes the physics radius only, not the drawn one; it is reported (thickened) so it stays visible;
// - roots: the same wood; an element under the ground surface (its midpoint below −its radius) rests on soil, a
//   Winkler foundation of 3·10⁶ N/m³ (loose forest soil: 10⁶–10⁷) times its width;
// - foliage: each leaf card of size s carries 0.1·s² kg (fresh leaves about 0.2 kg/m², half the card covered).
// The stem's base is clamped (the root plate holds it; how the plate itself rotates is for windthrow, later).
const SOIL_K = 3e6, SPREAD = 0.18;

// one segment's material from its species' wood row (W: { E GPa, MOR MPa, sg }), whether it is dead, its mean radius,
// and a random source for the strength spread
export function woodProps(W, dry, rm, rnd) {
  let g = 0; for (let k = 0; k < 6; k++) g += rnd(); g = (g - 3) * Math.SQRT2; // ≈ unit normal
  const E = W.E * 1e9 * (dry ? 1.25 : 1), thin = dry ? 0.8 : 1 + 4 * Math.min(1, Math.max(0, (0.025 - rm) / 0.02)), MOR = W.MOR * 1e6 * thin * Math.exp(SPREAD * g);
  return { E, G: E / 15, rho: W.sg * 1000 * (dry ? 1.1 : 2), MOR, tau: 0.15 * MOR, brittle: dry ? 1 : 0 };
}
const seg0 = (n) => ({ n, par: new Int32Array(n), p0: new Float32Array(n * 3), p1: new Float32Array(n * 3), r0: new Float32Array(n), r1: new Float32Array(n), E: new Float64Array(n), G: new Float64Array(n), rho: new Float64Array(n), MOR: new Float64Array(n), tau: new Float64Array(n), brittle: new Uint8Array(n) });
export function setWood(segs, s, w) { segs.E[s] = w.E; segs.G[s] = w.G; segs.rho[s] = w.rho; segs.MOR[s] = w.MOR; segs.tau[s] = w.tau; segs.brittle[s] = w.brittle; }
export { seg0 as emptySegments };

export function plantSegments(P, R = null, seed = 1) {
  const W = PL.ARCH[P.sp].wood, nP = P.n, nR = R ? R.n : 0, n = nP + nR, rnd = mulberry32((seed ^ 0x2545f491) >>> 0 || 1), segs = seg0(n);
  for (let s = 0; s < n; s++) {
    const isR = s >= nP, k = isR ? s - nP : s, Q = isR ? R : P;
    segs.par[s] = isR ? (R.par[k] < 0 ? 0 : R.par[k] + nP) : P.par[k]; // a root's first segment joins the stem's first (at its base)
    for (let d = 0; d < 3; d++) { segs.p0[s * 3 + d] = Q.p0[k * 3 + d]; segs.p1[s * 3 + d] = Q.p1[k * 3 + d]; }
    segs.r0[s] = Q.r0[k]; segs.r1[s] = Q.r1[k];
    setWood(segs, s, woodProps(W, !isR && P.st[k] !== PL.LIVE, (Q.r0[k] + Q.r1[k]) / 2, rnd));
  }
  return segs;
}

// the rules applied once the frame is built: forks (weak crotches, collars), soil under the ground surface (ground(x, z):
// its height; plant-local flat ground by default), and growing to carry itself. Returns how many elements were thickened.
export function finishFrame(F, extra, { seed = 1, ground = () => 0 } = {}) {
  const kids = new Array(F.n).fill(0), big = new Float64Array(F.n); // forks: a node with more than one element leaving it
  for (let i = 0; i < F.n; i++) { const p = F.par[i]; if (p >= 0) { kids[p]++; big[p] = Math.max(big[p], F.r[i]); } }
  const rnd = mulberry32((seed ^ 0x6a09e667) >>> 0 || 1);
  for (let i = 0; i < F.n; i++) {
    const p = F.par[i]; if (p < 0) continue;
    if (kids[p] > 1 && F.r[i] < big[p]) {
      if (F.r[i] > 0.7 * big[p]) { F.crotch[i] = 1; const f = 0.5 + 0.4 * rnd(); F.MOR[i] *= f; F.tau[i] *= f; } // near-equal partners: included bark
      else { F.MOR[i] *= 1.3; F.tau[i] *= 1.3; F.collar[i] = 1; } // a branch collar
    }
    const xm = (F.X[p * 3] + F.X[i * 3]) / 2, ym = (F.X[p * 3 + 1] + F.X[i * 3 + 1]) / 2, zm = (F.X[p * 3 + 2] + F.X[i * 3 + 2]) / 2;
    if (ym - F.r[i] <= ground(xm, zm) + 0.01) F.fnd[i] = SOIL_K * 2 * F.r[i]; // resting on or in the soil
  }
  return carryItself(F, extra);
}

export function plantFrame(P, { roots = null, maxEl = 0.25, foliage = true, seed = 1 } = {}) {
  const segs = plantSegments(P, roots, seed), { F, nodesOf } = FR.fromSegments(segs, { maxEl });
  for (let d = 0; d < 6; d++) F.sup[d] = Infinity; // welded into the soil at the collar
  const extra = new Float64Array(F.n);
  if (foliage) for (const lf of P.leaves) { const N = nodesOf[lf.node]; let k = 0; for (let j = 1; j < N.us.length; j++) if (Math.abs(N.us[j] - lf.u) < Math.abs(N.us[k] - lf.u)) k = j; extra[N.ids[k]] += 0.1 * lf.size * lf.size; }
  const thickened = finishFrame(F, extra, { seed, ground: (x, z) => 0 });
  return { F, nodesOf, segs, extra, nPlant: P.n, thickened };
}

// thicken what its own weight overstresses (see the header); returns how many elements were thickened
export function carryItself(F, extra, { target = 0.4, passes = 6 } = {}) {
  const hit = new Uint8Array(F.n);
  for (let pass = 0; pass < passes; pass++) {
    const S = FR.assemble(F), Fa = FR.factor(F, S); if (!Fa.ok) break;
    const mf = FR.memberForces(F, S, FR.solve(Fa, FR.gravity(F, S, 9.81, extra))); let any = false;
    for (let i = 0; i < F.n; i++) {
      if (F.par[i] < 0) continue; const q = Math.max(mf[i * 6 + 4] / F.MOR[i], mf[i * 6 + 5] / F.tau[i]);
      if (q > target) { F.r[i] *= Math.min(2, Math.cbrt(q / target) * 1.02); hit[i] = 1; any = true; } // stress in bending and twist goes as 1/r³
    }
    if (!any) break;
  }
  return hit.reduce((a, b) => a + b, 0);
}
