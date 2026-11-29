// Patches beyond the origin (src/worldgen.js, "patches"): builds the origin and its neighbours to the east, south and
// south-east in rank order, then reports (1) how well shared edges match, field by field, (2) whether each patch is like
// the origin (relief, slope, wetness, stand), and (3) that a patch comes out the same when made twice.
// Run: node tools/patch-test.mjs [seed]
import { generatePatch, predecessors, patchKey, WORLD, HALF, N, NF, sampleGrid } from '../src/worldgen.js';
const seed = +(process.argv[2] || 1), opt = { seed };
const made = new Map();
// what a successor is given of a finished patch
export function predRecord(w) {
  const stems = [];
  for (const t of w.trees) if (t.st <= 1 && (Math.abs(t.x - w.ox) > HALF - 5 || Math.abs(t.z - w.oz) > HALF - 5)) stems.push(t.x, t.z, t.d);
  return { pi: w.pi, pj: w.pj, H: w.H, acc: w.acc, slope: w.slope, north: w.north, wet: w.wet, stream: w.stream, light: w.light, conShare: w.conShare, pits: w.pits, predOff: w.predOff, stems };
}
async function make(pi, pj) {
  const k = patchKey(pi, pj); if (made.has(k)) return made.get(k);
  const preds = [];
  for (const [a, b] of predecessors(pi, pj)) preds.push(predRecord(await make(a, b)));
  const t0 = Date.now(), w = await generatePatch(opt, { pi, pj, datum: made.get('0,0')?.datum, preds });
  console.log(`patch ${k}: ${Date.now() - t0} ms, ${w.trees.length} records, predecessors ${predecessors(pi, pj).map(([a, b]) => patchKey(a, b)).join(' ') || '-'}, stems trimmed at edges ${w.trimmed}`);
  made.set(k, w); return w;
}
const P = process.env.PATCHES ? JSON.parse(process.env.PATCHES) : [[0, 0], [1, 0], [0, 1], [1, 1]];
if (process.env.NOTEST) { await make(0, 0); await make(1, 0); globalThis.made = made; }
for (const [a, b] of P) await make(a, b);

// 1. shared edges: field values at shared vertices, and how much the field changes across the edge versus within
console.log('\nshared edges (max |a − b| on shared vertices; step: mean |change| across the edge 1 cell either side, vs inside)');
const edge = (A, B, name, n, horiz) => { // A west/north of B
  const G1 = A[name], G2 = B[name]; let mx = 0, step = 0, inside = 0;
  for (let s = 1; s < n - 1; s++) {
    const a = horiz ? G1[s * n + n - 1] : G1[(n - 1) * n + s], b = horiz ? G2[s * n] : G2[s];
    mx = Math.max(mx, Math.abs(a - b));
    const a1 = horiz ? G1[s * n + n - 2] : G1[(n - 2) * n + s], b1 = horiz ? G2[s * n + 1] : G2[n + s];
    step += Math.abs(b1 - a1) / 2; inside += Math.abs((horiz ? G2[s * n + 3] : G2[3 * n + s]) - (horiz ? G2[s * n + 1] : G2[n + s])) / 2;
  }
  return `${name} ${mx.toExponential(1)} step ${(step / (n - 2)).toFixed(3)} vs ${(inside / (n - 2)).toFixed(3)}`;
};
const o = made.get('0,0'), e = made.get('1,0'), s = made.get('0,1'), se = made.get('1,1');
for (const [A, B, horiz, label] of [[o, e, true, '0,0 | 1,0'], [o, s, false, '0,0 / 0,1'], [e, se, false, '1,0 / 1,1'], [s, se, true, '0,1 | 1,1']]) {
  console.log(label + ':  ' + ['H', 'wet', 'stream', 'rock', 'soil', 'moist'].map((f) => edge(A, B, f, N, horiz)).join(' | '));
  console.log('            ' + edge(A, B, 'HF', NF, horiz) + ' | ' + edge(A, B, 'light', A.LN, horiz) + ' | ' + edge(A, B, 'conShare', A.LN, horiz));
}
// 2. like the origin?
console.log('\npatch      relief m   p5..p95 m    mean slope  wet>0.6  stream>0.3  rock>0.35  trees/ha  BA m²/ha  logs/ha');
for (const [a, b] of P) {
  const w = made.get(patchKey(a, b)), H = Float32Array.from(w.H).sort(), q = (f) => H[Math.floor(f * (H.length - 1))];
  const frac = (G, t) => G.reduce((c, v) => c + (v > t), 0) / G.length, ms = w.slope.reduce((c, v) => c + v, 0) / w.slope.length;
  console.log(`${patchKey(a, b).padEnd(9)}  ${(q(1) - q(0)).toFixed(1).padStart(7)}  ${q(0.05).toFixed(1).padStart(5)}..${q(0.95).toFixed(1).padEnd(6)}  ${ms.toFixed(3).padStart(10)}  ${frac(w.wet, 0.6).toFixed(3).padStart(7)}  ${frac(w.stream, 0.3).toFixed(3).padStart(10)}  ${frac(w.rock, 0.35).toFixed(3).padStart(9)}  ${w.stats.stems.toFixed(0).padStart(8)}  ${w.stats.ba.toFixed(1).padStart(8)}  ${w.stats.logs.toFixed(1).padStart(7)}`);
}
// 3. the same twice
{
  const again = await generatePatch(opt, { pi: 1, pj: 1, datum: o.datum, preds: predecessors(1, 1).map(([a, b]) => predRecord(made.get(patchKey(a, b)))) });
  let same = again.trees.length === se.trees.length; for (let k = 0; k < se.H.length && same; k++) same = se.H[k] === again.H[k];
  for (let k = 0; k < se.HF.length && same; k++) same = se.HF[k] === again.HF[k];
  console.log(`\npatch 1,1 made twice: ${same ? 'identical' : 'DIFFERENT'}`);
}
