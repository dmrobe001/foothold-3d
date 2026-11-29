// Step 4 checks (docs/physics-v2.md): a body capsule walked through plants at walking pace, with src/structures.js as the
// game will run it (contacts found against the drawn segments, forces by the one-step compliance, modes from the same
// job the worker runs). node tools/structures-test.mjs
import * as ST from '../src/structures.js';
import * as PL from '../src/plants.js';
import { woodProps } from '../src/plant-frame.js';
import { mulberry32 } from '../src/worldgen.js';

function plantSpec(P, at = [0, 0, 0]) {
  const W = PL.ARCH[P.sp].wood, rnd = mulberry32(5), n = P.n, ws = new Float32Array(n * 7), r1 = new Float32Array(n), extra = new Float64Array(n);
  for (let i = 0; i < n; i++) { for (let d = 0; d < 3; d++) { ws[i * 7 + d] = P.p0[i * 3 + d] + at[d]; ws[i * 7 + 3 + d] = P.p1[i * 3 + d] + at[d]; } ws[i * 7 + 6] = P.r0[i]; r1[i] = P.r1[i]; }
  for (const lf of P.leaves) extra[lf.node] += 0.1 * lf.size * lf.size;
  const wood = Array.from({ length: n }, (_, i) => woodProps(W, P.st[i] !== PL.LIVE, (P.r0[i] + P.r1[i]) / 2, rnd));
  return { n, par: P.par, ws, r1, wood: (s) => wood[s], extra, clampRoots: true, ground: () => at[1], seed: 3 };
}
const rows = [];
function walk(name, P, { modes = true, x0 = -1.2, z = 0, speed = 1.3, R = 0.2, y = [0.3, 1.6], Fcap = 250 } = {}) {
  const spec = plantSpec(P), gone = new Uint8Array(P.n); spec.gone = gone;
  const t0 = performance.now(); let S = ST.build(spec); const tb = performance.now() - t0;
  let tm = 0; if (modes) { const a = performance.now(); ST.attachModes(S, ST.runModeJob(ST.modeJob(S, 12))); tm = performance.now() - a; }
  const dt = 1 / 60, steps = Math.round((2.4 / speed) / dt) + 90; let maxLeft = 0, sumLeft = 0, nLeft = 0, maxF = 0, touched = 0, tstep = 0, brk = [], rebuilds = 0;
  for (let s = 0; s < steps; s++) {
    const x = Math.min(x0 + speed * dt * s, x0 + 2.4), caps = new Float64Array([x, y[0], z, x, y[1], z, R]);
    const a = performance.now(), cs = ST.findContacts(S, caps, () => Fcap, () => 1 / 2600), res = ST.step(S, dt, cs); tstep += performance.now() - a;
    for (const r2 of res) { if (r2.c.depth > 0) touched++; maxF = Math.max(maxF, r2.f); if (r2.c.depth > 0) { maxLeft = Math.max(maxLeft, r2.left); sumLeft += r2.left; nLeft++; } }
    if (S.broken.length) { // what broke comes away (both kinds, for now: a dangling piece is not yet hung), and the rest is rebuilt
      brk.push(...S.broken.map((b) => `${b.brittle ? 'snap' : 'dangle'}${b.crotch ? ' (fork)' : b.stub ? ' (stub)' : ''} r ${(S.F.r[b.node] * 1000).toFixed(1)} mm`));
      for (const b of S.broken) { const sub = PL.subtree(P, b.seg); for (let i = 0; i < P.n; i++) if (sub[i]) gone[i] = 1; }
      const old = S; S = ST.build(spec); if (modes) ST.attachModes(S, ST.runModeJob(ST.modeJob(S, 12))); void old; rebuilds++;
    }
  }
  rows.push([name, P.n, S.F.n, tb.toFixed(1), tm.toFixed(0), modes ? 'modes + residual' : 'quasi-static', touched, maxF.toFixed(0), (100 * maxLeft).toFixed(1), nLeft ? (100 * sumLeft / nLeft).toFixed(2) : '—', (tstep / steps).toFixed(2), S.awake ? 'moving' : 'asleep', `${brk.length}: ` + (brk.slice(0, 3).join('; ') || '—')]);
}
const grow = (sp, d, seed = 7) => { const h = 1.3 + d * 0.55; return PL.growPlant({ sp, d, h, crownLen: h * 0.85, cr: 0.4 + d * 0.06, seed }); };
const fir1 = grow(0, 1), fir4 = grow(0, 4), birch2 = grow(3, 2), fir30 = grow(0, 30);
for (const m of [false, true]) { walk('fir 1 cm', fir1, { modes: m, z: 0.15 }); walk('birch 2 cm', birch2, { modes: m, z: 0.2 }); walk('fir 4 cm', fir4, { modes: m, z: 0.3 }); }
walk('fir 30 cm, into the trunk', fir30, { modes: true, z: 0.1, x0: -1.0 });
console.log(['plant', 'segments', 'nodes', 'build ms', 'modes ms', 'model', 'contact-frames', 'max force N', 'max overlap left cm', 'mean left cm', 'step ms', 'after 1.5 s', 'breaks'].join(' | '));
for (const r2 of rows) console.log(r2.join(' | '));
