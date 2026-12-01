// Step 3 (docs/physics-v2.md): the outcome query across a patch of forest. Every standing plant within RADIUS of the
// patch centre is grown (crown and roots), made a frame, and touched at sampled points the body can reach, three ways:
//   foot passing:  up to 40 N, moving the point at most 0.15 m (enough to clear a foot), points under 0.5 m;
//   body passing:  up to 250 N, moving it at most 0.3 m, points 0.3–1.8 m up;
//   hand pulling:  150 N, force-limited (a grab), points 0.5–2.0 m up.
// Directions are level and across the element. Outcomes are tallied by the radius of the element touched. Which part
// of the generator a point came from (crown or roots) is used only to label the report, never by the query.
// node tools/outcome-census.mjs [seed] [x] [z] [radius]
import * as FR from '../src/frame.js';
import * as PL from '../src/plants.js';
import { plantFrame } from '../src/plant-frame.js';
import { generateWorld, sampleGrid, N, SPECIES, crownRadius, crownFraction, hash3, mulberry32, clamp } from '../src/worldgen.js';

const [seed = 1, cx = 0, cz = 0, RADIUS = 18] = process.argv.slice(2).map(Number);
const W = await generateWorld({ seed, age: 160 });
const ground = (x, z) => sampleGrid(W.H, N, x, z);
const crownFrac = (sp, d) => { const f = crownFraction(sp), young = clamp((25 - d) / 20, 0, 1); return f + (0.93 - f) * young * SPECIES[sp].keepLow; }; // as the game (light 1)
const trees = W.trees.filter((t) => t.st === 0 && Math.hypot(t.x - cx, t.z - cz) < RADIUS);

const CASES = [
  { name: 'foot passing', Fmax: 40, dClear: 0.15, y: [-0.05, 0.5] },
  { name: 'body passing', Fmax: 250, dClear: 0.3, y: [0.3, 1.8] },
  { name: 'hand pulling', Fmax: 150, dClear: null, y: [0.5, 2.0] },
];
const RBINS = [[0, 0.005, '< 1 cm thick'], [0.005, 0.02, '1–4 cm'], [0.02, 0.05, '4–10 cm'], [0.05, Infinity, '> 10 cm']];
const KINDS = ['still', 'bends', 'snaps', 'dangles', 'gravity'];
const tally = CASES.map(() => ({ crown: RBINS.map(() => Object.fromEntries(KINDS.map((k) => [k, 0]))), roots: RBINS.map(() => Object.fromEntries(KINDS.map((k) => [k, 0]))) }));
const where = CASES.map(() => ({ same: 0, near: 0, far: 0, fork: 0, stub: 0, thicker: 0, n: 0 }));
const bendU = CASES.map(() => []), forces = CASES.map(() => []);
let nq = 0, tq = 0, tprep = 0, nodesAll = 0, notHeld = 0, thick = 0, thickPlants = 0;
const rnd = mulberry32(seed * 7919 + 1);

for (const t of trees) {
  const d = t.d, h = t.h * (t.hf ?? 1), s1 = hash3(Math.round(t.x * 10), Math.round(t.z * 10), 11) >>> 0;
  const P = PL.growPlant({ sp: t.sp, d, h, crownLen: Math.min(h * 0.95, h * crownFrac(t.sp, d)), cr: crownRadius(t.sp, d), seed: s1 || 1 });
  const gx = (ground(t.x + 1.5, t.z) - ground(t.x - 1.5, t.z)) / 3, gz = (ground(t.x, t.z + 1.5) - ground(t.x, t.z - 1.5)) / 3;
  const R = PL.growRoots({ sp: t.sp, d, seed: hash3(Math.round(t.x * 10), Math.round(t.z * 10), 57), soil: t.soil ?? 0.6, slope: [gx, gz], wet: sampleGrid(W.wet, N, t.x, t.z), rocky: sampleGrid(W.rock, N, t.x, t.z) });
  const { F, extra, nPlant, thickened } = plantFrame(P, { roots: R, seed: s1 }); thick += thickened; if (thickened) thickPlants++;
  const t0 = performance.now(), T = FR.prepare(F, { extra }); tprep += performance.now() - t0; nodesAll += F.n;
  if (!T.Fa.ok) { notHeld++; continue; }
  CASES.forEach((C, ci) => {
    const cand = []; for (let i = 1; i < F.n; i++) { const y = F.X[i * 3 + 1]; if (y >= C.y[0] && y <= C.y[1] && y + F.r[i] > 0) cand.push(i); }
    for (let k = cand.length - 1; k > 0; k--) { const j = Math.floor(rnd() * (k + 1)); [cand[k], cand[j]] = [cand[j], cand[k]]; }
    for (const i of cand.slice(0, 40)) {
      const p = F.par[i]; let ax = F.X[i * 3] - F.X[p * 3], az = F.X[i * 3 + 2] - F.X[p * 3 + 2]; const l = Math.hypot(ax, az);
      let dir; if (l < 1e-6 * 0 + 0.2 * Math.hypot(ax, F.X[i * 3 + 1] - F.X[p * 3 + 1], az)) { const a = rnd() * 6.283; dir = [Math.cos(a), 0, Math.sin(a)]; } else dir = [-az / l, 0, ax / l]; // level, across the element
      if (rnd() < 0.5) dir = dir.map((v) => -v);
      const q0 = performance.now(), o = FR.respond(T, i, dir, C.Fmax, { dClear: C.dClear }); tq += performance.now() - q0; nq++;
      const bin = RBINS.findIndex(([a, b]) => F.r[i] >= a && F.r[i] < b), part = F.seg[i] >= nPlant ? 'roots' : 'crown';
      const kind = o.kind === 'breaks' ? (o.F === 0 ? 'gravity' : o.brittle ? 'snaps' : 'dangles') : o.kind;
      tally[ci][part][bin][kind]++;
      if (o.kind === 'bends') bendU[ci].push(o.u);
      if (o.kind === 'breaks' && o.F > 0) {
        const w = where[ci]; w.n++; forces[ci].push(o.F);
        if (o.at === i || o.at === F.par[i] && o.d < 0.3) w.same++; else if (o.d < 0.5) w.near++; else w.far++;
        if (o.crotch) w.fork++; if (o.stub) w.stub++; if (F.r[o.at] > F.r[i] * 1.5) w.thicker++;
      }
    }
  });
}

const pct = (a, n) => (n ? (100 * a / n).toFixed(0) + ' %' : '—'), med = (a) => { if (!a.length) return NaN; const b = [...a].sort((x, y) => x - y); return b[b.length >> 1]; };
console.log(`seed ${seed}, patch (${cx}, ${cz}) r ${RADIUS} m: ${trees.length} standing plants (dbh ${Math.min(...trees.map((t) => t.d)).toFixed(1)}–${Math.max(...trees.map((t) => t.d)).toFixed(1)} cm), ${nodesAll} frame nodes; ${notHeld} not held; ${thick} elements in ${thickPlants} plants thickened to carry their own weight`);
console.log(`prepare (assemble, factor, gravity) ${(tprep / trees.length).toFixed(1)} ms per plant; query ${(tq / nq).toFixed(2)} ms mean over ${nq}`);
CASES.forEach((C, ci) => {
  console.log(`\n${C.name} (≤ ${C.Fmax} N${C.dClear ? `, ≤ ${C.dClear} m` : ''})`);
  console.log(['from', 'element', 'n', ...KINDS].join(' | '));
  for (const part of ['crown', 'roots']) RBINS.forEach((B, bi) => { const r = tally[ci][part][bi], n = KINDS.reduce((s, k) => s + r[k], 0); if (n) console.log([part, B[2], n, ...KINDS.map((k) => pct(r[k], n))].join(' | ')); });
  const w = where[ci]; if (w.n) console.log(`breaks: ${w.n}; at the touched element ${pct(w.same, w.n)}, within 0.5 m ${pct(w.near, w.n)}, farther ${pct(w.far, w.n)}; at a weak fork ${pct(w.fork, w.n)}, just past a collar (a stub) ${pct(w.stub, w.n)}; in wood 1.5× thicker than touched ${pct(w.thicker, w.n)}; median breaking force ${med(forces[ci]).toFixed(0)} N`);
  if (bendU[ci].length) console.log(`bends: median ${(100 * med(bendU[ci])).toFixed(1)} cm`);
});
