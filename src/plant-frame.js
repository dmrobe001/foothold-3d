// The generation boundary for plant physics (docs/physics-v2.md): a grown plant graph (src/plants.js) becomes a frame
// (src/frame.js) of numbers. Species and segment state are read here, and only here.
import * as FR from './frame.js';
import * as PL from './plants.js';

// Rough material rules [rough: to be checked against the wood handbook and field data]:
// - E, MOR, specific gravity: the species' green-wood row (PL.ARCH[sp].wood), dead wood stiffer by 1.25×;
// - G = E/15 (wood's shear modulus along the grain is roughly 1/12–1/20 of E);
// - density: green wood about twice its specific gravity × 1000 (the water it holds), dead wood 1.1×;
// - foliage: each leaf card of size s carries 0.1·s² kg (fresh leaves about 0.2 kg/m², half the card covered).
export function plantSegments(P) {
  const W = PL.ARCH[P.sp].wood, n = P.n, segs = { n, par: P.par, p0: P.p0, p1: P.p1, r0: P.r0, r1: P.r1, E: new Float64Array(n), G: new Float64Array(n), rho: new Float64Array(n), MOR: new Float64Array(n), dry: new Uint8Array(n) };
  for (let s = 0; s < n; s++) {
    const dry = P.st[s] !== PL.LIVE; segs.dry[s] = dry ? 1 : 0;
    segs.E[s] = W.E * 1e9 * (dry ? 1.25 : 1); segs.G[s] = segs.E[s] / 15; segs.rho[s] = W.sg * 1000 * (dry ? 1.1 : 2); segs.MOR[s] = W.MOR * 1e6;
  }
  return segs;
}
export function plantFrame(P, { maxEl = 0.25, foliage = true } = {}) {
  const segs = plantSegments(P), { F, nodesOf } = FR.fromSegments(segs, { maxEl });
  for (let d = 0; d < 6; d++) F.sup[d] = Infinity; // welded into the soil at the collar
  const extra = new Float64Array(F.n);
  if (foliage) for (const lf of P.leaves) { const N = nodesOf[lf.node]; let k = 0; for (let j = 1; j < N.us.length; j++) if (Math.abs(N.us[j] - lf.u) < Math.abs(N.us[k] - lf.u)) k = j; extra[N.ids[k]] += 0.1 * lf.size * lf.size; }
  return { F, nodesOf, segs, extra };
}
