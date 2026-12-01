// The part of building a structure that is pure numbers (docs/physics-v2.md): it runs in the mode worker as well as
// in Node. From a job of typed arrays (structures.js makeJob) to everything a live structure needs: the frame, its
// factorization, gravity's stresses and its Ritz modes. The rules here read only numbers: forks, soil, carrying itself.
import * as FR from './frame.js';

const SOIL_K = 3e6; // soil under an element: N/m³ times its width (loose forest soil: 10⁶–10⁷) [rough]
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export const emptySegments = (n) => ({ n, par: new Int32Array(n), p0: new Float32Array(n * 3), p1: new Float32Array(n * 3), r0: new Float32Array(n), r1: new Float32Array(n), E: new Float64Array(n), G: new Float64Array(n), rho: new Float64Array(n), MOR: new Float64Array(n), tau: new Float64Array(n), brittle: new Uint8Array(n) });
export function setWood(segs, s, w) { segs.E[s] = w.E; segs.G[s] = w.G; segs.rho[s] = w.rho; segs.MOR[s] = w.MOR; segs.tau[s] = w.tau; segs.brittle[s] = w.brittle; }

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
    if (ym - F.r[i] <= ground(xm, zm, i) + 0.01) F.fnd[i] = SOIL_K * 2 * F.r[i]; // resting on or in the soil
  }
  return carryItself(F, extra);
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

// job: { n, par (Int32), ws (Float32 7n, world), r1, E, G, rho, MOR, tau, brittle, extra (per segment), gone (Uint8),
// gy (Float32 3n: ground height at 0, ½ and 1 along each segment), clampRoots, seed, maxEl, p (modes wanted) }.
// A segment whose parent is gone or not there (a fallen tree's branches leave a trunk that is not in the graph) is a
// graph root, welded where it starts.
export function buildJob(J) {
  const n = J.n, keep = [], map = new Int32Array(n).fill(-1), weld = [];
  for (let s = 0; s < n; s++) { if (J.gone[s]) continue; map[s] = keep.length; keep.push(s); }
  const m = keep.length, segs = emptySegments(m);
  keep.forEach((s, j) => {
    const ps = J.par[s], pj = ps >= 0 ? map[ps] : -1; segs.par[j] = pj; if (pj < 0 && (ps >= 0 || J.clampRoots)) weld.push(j);
    for (let d = 0; d < 3; d++) { segs.p0[j * 3 + d] = J.ws[s * 7 + d]; segs.p1[j * 3 + d] = J.ws[s * 7 + 3 + d]; }
    segs.r0[j] = J.ws[s * 7 + 6]; segs.r1[j] = J.r1[s];
    segs.E[j] = J.E[s]; segs.G[j] = J.G[s]; segs.rho[j] = J.rho[s]; segs.MOR[j] = J.MOR[s]; segs.tau[j] = J.tau[s]; segs.brittle[j] = J.brittle[s];
  });
  const { F, nodesOf } = FR.fromSegments(segs, { maxEl: J.maxEl ?? 0.3 });
  const welded = new Uint8Array(m); for (const j of weld) welded[j] = 1;
  for (let i = 0; i < F.n; i++) if (F.par[i] < 0) { const j = nodesOf.findIndex((N) => N.ids[0] === i); if (j >= 0 && welded[j]) for (let d = 0; d < 6; d++) F.sup[i * 6 + d] = Infinity; }
  const extra = new Float64Array(F.n);
  keep.forEach((s, j) => { const w = J.extra[s]; if (!w) return; const ids = nodesOf[j].ids; for (let q = 1; q < ids.length; q++) extra[ids[q]] += w / (ids.length - 1); });
  const ground = (x, z, i) => { // the ground under element i's midpoint, from its segment's three samples
    const j = F.seg[i], p = F.par[i], u1 = F.u[i], u0 = p >= 0 && F.seg[p] === j ? F.u[p] : 0, um = (u0 + u1) / 2, g = J.gy, o = keep[j] * 3;
    return um < 0.5 ? g[o] + (g[o + 1] - g[o]) * um * 2 : g[o + 1] + (g[o + 2] - g[o + 1]) * (um - 0.5) * 2;
  };
  finishFrame(F, extra, { seed: J.seed ?? 1, ground });
  const T = FR.prepare(F, { extra }), rigid = !T.Fa.ok;
  let Md = null, Mb = null; if (!rigid) { Mb = FR.massBlocks(F, T.S, extra); if (J.p) { const M2 = FR.modes(T.Fa, Mb, J.p, { m: Math.max(3 * J.p, 24) }); Md = { w: M2.w, phi: M2.phi, p: M2.p, n6: M2.n6 }; } }
  // how soft each segment is where the body meets it: compliance (m/N) at its middle node, level and across it (the
  // softer way), and downward. All nodes at once from the factor (FR.diagInverse), so this costs about one solve.
  const cLat = new Float32Array(n).fill(NaN), cVert = new Float32Array(n).fill(NaN), C3 = rigid ? null : new Float32Array(F.n * 9);
  if (!rigid) {
    const Z = FR.diagInverse(T.Fa);
    for (let i = 0; i < F.n; i++) for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) C3[i * 9 + a * 3 + b] = Z[i * 36 + a * 6 + b]; // each node's own translational compliance (for contacts)
    nodesOf.forEach((N, j) => {
      const s = keep[j], i = N.ids[Math.max(1, N.ids.length >> 1)], o = i * 36, dx = J.ws[s * 7 + 3] - J.ws[s * 7], dz = J.ws[s * 7 + 5] - J.ws[s * 7 + 2], l = Math.hypot(dx, dz);
      const zxx = Z[o], zxz = Z[o + 2], zzz = Z[o + 14];
      cLat[s] = l > 1e-6 ? ((dz / l) ** 2 * zxx - 2 * (dz / l) * (dx / l) * zxz + (dx / l) ** 2 * zzz) : ((zxx + zzz) / 2 + Math.hypot((zxx - zzz) / 2, zxz)); // (an upright one: the softer level way)
      cVert[s] = Z[o + 7];
    });
  }
  const nodeStart = new Int32Array(m + 1); nodesOf.forEach((N, j) => { nodeStart[j + 1] = nodeStart[j] + N.ids.length; });
  const nodeIds = new Int32Array(nodeStart[m]), nodeUs = new Float64Array(nodeStart[m]); nodesOf.forEach((N, j) => { nodeIds.set(N.ids, nodeStart[j]); nodeUs.set(N.us, nodeStart[j]); });
  return { n, m, keep: Int32Array.from(keep), map, segPar: segs.par, rigid,
    F: { n: F.n, X: F.X, par: F.par, sup: F.sup, r: F.r, E: F.E, G: F.G, MOR: F.MOR, tau: F.tau, brittle: F.brittle, crotch: F.crotch, collar: F.collar, seg: F.seg, u: F.u },
    nodeStart, nodeIds, nodeUs, Fa: rigid ? null : { D: T.Fa.D, Lm: T.Fa.Lm, held: T.Fa.held }, R: T.S.R, L: T.S.L, Kd: T.S.Kd, Ko: T.S.Ko, fg: T.fg, Mb, Md, extra, cLat, cVert, C3 };
}
// the typed arrays of a result, for postMessage's transfer list
export function transferList(r) { const out = []; const add = (a) => { if (a && a.buffer && !out.includes(a.buffer)) out.push(a.buffer); }; for (const k of ['keep', 'map', 'segPar', 'nodeStart', 'nodeIds', 'nodeUs', 'R', 'L', 'Kd', 'Ko', 'fg', 'Mb', 'extra', 'cLat', 'cVert', 'C3']) add(r[k]); for (const k in r.F) add(r.F[k]); if (r.Fa) for (const k in r.Fa) add(r.Fa[k]); if (r.Md) { add(r.Md.w); add(r.Md.phi); } return out; }
