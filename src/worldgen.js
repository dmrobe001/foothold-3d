// Foothold world generation: terrain + hydrology + an individual-based forest stand simulation.
//
// Pure JavaScript, no dependencies, no DOM: runs in the browser and in Node (see tools/sim-report.mjs).
// Same seed + same options => same world (all randomness flows from seeded PRNGs).
//
// Pipeline
//   1. Terrain: domain-warped fractional Brownian motion (fBm) + ridged noise, then droplet hydraulic erosion.
//   2. Hydrology: multiple-flow-direction (MFD) flow accumulation -> topographic wetness index (TWI), streams.
//   3. Site fields: moisture, elevation, rockiness, aspect.
//   4. Stand simulation: trees establish, compete for light, grow, die, stand as snags, fall as logs, decay.
//      Windstorms knock down patches. Uprooted trees leave pit-and-mound microtopography.
//   5. Microtopography is written back into the heightmap; derived light/debris fields are exported.

export const WORLD = 512;          // metres per side
export const N = 257;              // heightmap vertices per side
export const CELL = WORLD / (N - 1); // 2 m
export const HALF = WORLD / 2;

// ---------------------------------------------------------------- randomness
export function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function hash3(x, y, s) {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(s | 0, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return h >>> 0;
}

export function makeNoise2D(rand) {
  const grad = [[1, 1], [-1, 1], [1, -1], [-1, -1], [1, 0], [-1, 0], [0, 1], [0, -1]];
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) p[i] = i;
  for (let i = 255; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); const t = p[i]; p[i] = p[j]; p[j] = t; }
  const perm = new Uint8Array(512);
  for (let i = 0; i < 512; i++) perm[i] = p[i & 255];
  const F2 = 0.5 * (Math.sqrt(3) - 1), G2 = (3 - Math.sqrt(3)) / 6;
  return function (x, y) {
    const s = (x + y) * F2;
    const i = Math.floor(x + s), j = Math.floor(y + s);
    const t = (i + j) * G2;
    const x0 = x - (i - t), y0 = y - (j - t);
    const i1 = x0 > y0 ? 1 : 0, j1 = x0 > y0 ? 0 : 1;
    const x1 = x0 - i1 + G2, y1 = y0 - j1 + G2, x2 = x0 - 1 + 2 * G2, y2 = y0 - 1 + 2 * G2;
    const ii = i & 255, jj = j & 255;
    let n = 0, tt, g;
    tt = 0.5 - x0 * x0 - y0 * y0; if (tt > 0) { g = grad[perm[ii + perm[jj]] & 7]; tt *= tt; n += tt * tt * (g[0] * x0 + g[1] * y0); }
    tt = 0.5 - x1 * x1 - y1 * y1; if (tt > 0) { g = grad[perm[ii + i1 + perm[jj + j1]] & 7]; tt *= tt; n += tt * tt * (g[0] * x1 + g[1] * y1); }
    tt = 0.5 - x2 * x2 - y2 * y2; if (tt > 0) { g = grad[perm[ii + 1 + perm[jj + 1]] & 7]; tt *= tt; n += tt * tt * (g[0] * x2 + g[1] * y2); }
    return 70 * n;
  };
}
function fbm(nz, x, y, oct, lac = 2, gain = 0.5) {
  let a = 1, f = 1, s = 0, n = 0;
  for (let o = 0; o < oct; o++) { s += a * nz(x * f, y * f); n += a; a *= gain; f *= lac; }
  return s / n;
}
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const smoothstep = (a, b, v) => { const t = clamp((v - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };

// Bilinear sample of an n×n grid spanning the world (origin at -HALF).
export function sampleGrid(G, n, x, z) {
  const c = WORLD / (n - 1);
  const gx = (x + HALF) / c, gz = (z + HALF) / c;
  const i = clamp(Math.floor(gx), 0, n - 2), j = clamp(Math.floor(gz), 0, n - 2);
  const fx = clamp(gx - i, 0, 1), fz = clamp(gz - j, 0, 1);
  const k = j * n + i;
  return G[k] * (1 - fx) * (1 - fz) + G[k + 1] * fx * (1 - fz) + G[k + n] * (1 - fx) * fz + G[k + n + 1] * fx * fz;
}

// ---------------------------------------------------------------- species
// Traits are loosely modelled on a northern mixed forest. Units: dbh (diameter at breast height) in cm,
// growth G in cm of diameter per year at full light on an ideal site, lifespan in years, Hmax in metres.
// mOpt/mW: moisture niche (gaussian centre/width), eBias: preference for high (+) or low (-) ground,
// tol: shade tolerance 0..1, half: light level giving half-maximal growth, disp: seed dispersal length (m),
// decay: multiplier on log residence time.
export const SPECIES = [
  { name: 'Fir',    kind: 'conifer', mOpt: 0.68, mW: 0.26, eBias: 0.35,  tol: 0.9,  half: 0.05, G: 0.58, dmax: 90,  life: 300, Hmax: 36, disp: 14, decay: 1.3,  fPref: 0.5,  phot: 0.25, sinu: 0.02, crownA: 0.12,  crownF: 0.7,  keepLow: 1,   wind: 1 },
  { name: 'Pine',   kind: 'pine',    mOpt: 0.22, mW: 0.22, eBias: 0.15,  tol: 0.15, half: 0.35, G: 0.75, dmax: 85,  life: 260, Hmax: 31, disp: 28, decay: 1.25, fPref: 0.15, phot: 0.6,  sinu: 0.07, crownA: 0.11,  crownF: 0.3,  keepLow: 0.3, wind: 0.85 },
  { name: 'Maple',  kind: 'broad',   mOpt: 0.50, mW: 0.24, eBias: -0.35, tol: 0.75, half: 0.09, G: 0.66, dmax: 95,  life: 240, Hmax: 29, disp: 11, decay: 0.8,  fPref: 0.85, phot: 1.0,  sinu: 0.08, crownA: 0.16,  crownF: 0.48, keepLow: 0.8, wind: 0.9 },
  { name: 'Birch',  kind: 'broad',   mOpt: 0.55, mW: 0.34, eBias: 0.0,   tol: 0.1,  half: 0.4,  G: 0.95, dmax: 50,  life: 110, Hmax: 23, disp: 40, decay: 0.6,  fPref: 0.5,  phot: 1.3,  sinu: 0.1,  crownA: 0.12,  crownF: 0.45, keepLow: 0.4, wind: 1, pale: true },
  { name: 'Spruce', kind: 'conifer', mOpt: 0.80, mW: 0.24, eBias: 0.2,   tol: 0.85, half: 0.06, G: 0.5,  dmax: 75,  life: 280, Hmax: 32, disp: 16, decay: 1.2,  fPref: 0.4,  phot: 0.2,  sinu: 0.02, crownA: 0.095, crownF: 0.75, keepLow: 1,   wind: 1.3 },
  { name: 'Oak',    kind: 'broad',   mOpt: 0.36, mW: 0.22, eBias: 0.25,  tol: 0.45, half: 0.16, G: 0.6,  dmax: 110, life: 350, Hmax: 27, disp: 9,  decay: 1.6,  fPref: 0.6,  phot: 0.9,  sinu: 0.14, crownA: 0.19,  crownF: 0.5,  keepLow: 0.6, wind: 0.7 },
  { name: 'Aspen',  kind: 'broad',   mOpt: 0.47, mW: 0.36, eBias: 0.05,  tol: 0.05, half: 0.45, G: 1.05, dmax: 55,  life: 90,  Hmax: 26, disp: 60, decay: 0.55, fPref: 0.55, phot: 1.1,  sinu: 0.05, crownA: 0.085, crownF: 0.3,  keepLow: 0.25, wind: 1.05, pale: true },
  // ---- beyond the plain "normal tree": drooping, twisted, flowering and fruiting, lumpy or oddly barked, by region
  { name: 'Willow',     kind: 'broad',   mOpt: 0.82, mW: 0.3,  eBias: -0.4,  tol: 0.3,  half: 0.3,  G: 1.2,  dmax: 90,  life: 90,  Hmax: 18, disp: 50, decay: 0.5,  fPref: 0.6,  phot: 1.2,  sinu: 0.2,  crownA: 0.2,   crownF: 0.7,  keepLow: 0.5, wind: 1.1, riparian: 1 },
  { name: 'Juniper',    kind: 'pine',    mOpt: 0.2,  mW: 0.22, eBias: 0.4,   tol: 0.3,  half: 0.2,  G: 0.4,  dmax: 60,  life: 600, Hmax: 9,  disp: 30, decay: 3.0,  fPref: 0.1,  phot: 0.9,  sinu: 0.25, crownA: 0.11,  crownF: 0.8,  keepLow: 0.9, wind: 0.5, rocky: 0.8 },
  { name: 'Cherry',     kind: 'broad',   mOpt: 0.5,  mW: 0.28, eBias: 0.0,   tol: 0.2,  half: 0.3,  G: 0.85, dmax: 60,  life: 100, Hmax: 20, disp: 45, decay: 0.7,  fPref: 0.7,  phot: 1.1,  sinu: 0.06, crownA: 0.14,  crownF: 0.45, keepLow: 0.4, wind: 1 },
  { name: 'Rowan',      kind: 'broad',   mOpt: 0.55, mW: 0.32, eBias: 0.5,   tol: 0.35, half: 0.2,  G: 0.6,  dmax: 35,  life: 120, Hmax: 13, disp: 55, decay: 0.6,  fPref: 0.4,  phot: 1.0,  sinu: 0.1,  crownA: 0.13,  crownF: 0.55, keepLow: 0.5, wind: 0.8, rocky: 0.5 },
  { name: 'Plane',      kind: 'broad',   mOpt: 0.68, mW: 0.14, eBias: -0.8,  tol: 0.2,  half: 0.22, G: 0.5,  dmax: 140, life: 300, Hmax: 30, disp: 25, decay: 0.9,  fPref: 0.75, phot: 1.0,  sinu: 0.1,  crownA: 0.18,  crownF: 0.55, keepLow: 0.6, wind: 0.9, riparian: 0.15 },
  { name: 'Olive',      kind: 'broad',   mOpt: 0.3,  mW: 0.26, eBias: -0.1,  tol: 0.25, half: 0.2,  G: 0.35, dmax: 120, life: 900, Hmax: 10, disp: 12, decay: 2.0,  fPref: 0.45, phot: 1.0,  sinu: 0.3,  crownA: 0.15,  crownF: 0.7,  keepLow: 0.6, wind: 0.6, rocky: 0.4 },
  { name: 'Cork oak',   kind: 'broad',   mOpt: 0.38, mW: 0.24, eBias: 0.1,   tol: 0.4,  half: 0.18, G: 0.5,  dmax: 110, life: 300, Hmax: 18, disp: 9,  decay: 1.4,  fPref: 0.35, phot: 0.9,  sinu: 0.18, crownA: 0.19,  crownF: 0.55, keepLow: 0.5, wind: 0.7 },
  { name: 'Stone pine', kind: 'pine',    mOpt: 0.3,  mW: 0.25, eBias: -0.2,  tol: 0.15, half: 0.3,  G: 0.6,  dmax: 100, life: 250, Hmax: 22, disp: 15, decay: 1.2,  fPref: 0.2,  phot: 0.6,  sinu: 0.1,  crownA: 0.23,  crownF: 0.3,  keepLow: 0.2, wind: 0.9 },
  { name: 'Strawberry tree', kind: 'broad', mOpt: 0.4, mW: 0.26, eBias: 0.2,  tol: 0.55, half: 0.12, G: 0.35, dmax: 45,  life: 150, Hmax: 9,  disp: 35, decay: 0.8,  fPref: 0.3,  phot: 1.1,  sinu: 0.25, crownA: 0.14,  crownF: 0.75, keepLow: 0.8, wind: 0.8, rocky: 0.4 },
  { name: 'Larch',      kind: 'conifer', mOpt: 0.55, mW: 0.26, eBias: 0.6,   tol: 0.08, half: 0.4,  G: 0.7,  dmax: 90,  life: 400, Hmax: 30, disp: 30, decay: 1.5,  fPref: 0.35, phot: 0.4,  sinu: 0.05, crownA: 0.1,   crownF: 0.5,  keepLow: 0.3, wind: 0.9 },
  { name: 'Bristlecone', kind: 'pine',   mOpt: 0.25, mW: 0.25, eBias: 1.0,   tol: 0.2,  half: 0.25, G: 0.3,  dmax: 100, life: 2000, Hmax: 11, disp: 20, decay: 5.0, fPref: 0.15, phot: 0.5,  sinu: 0.35, crownA: 0.12,  crownF: 0.75, keepLow: 0.9, wind: 0.4, rocky: 0.9 },
];
// Where each species grows. A region sets the species pool and shifts the climate (moist: site moisture; snow:
// snowpack and creep on slopes). Rows that name no regions are temperate.
const POOL = {
  temperate: ['Fir', 'Pine', 'Maple', 'Birch', 'Spruce', 'Oak', 'Aspen', 'Willow', 'Juniper', 'Cherry', 'Rowan', 'Plane'],
  mediterranean: ['Pine', 'Oak', 'Juniper', 'Plane', 'Olive', 'Cork oak', 'Stone pine', 'Strawberry tree'],
  mountain: ['Fir', 'Pine', 'Birch', 'Spruce', 'Aspen', 'Juniper', 'Rowan', 'Larch', 'Bristlecone'],
};
export const REGIONS = {
  temperate: { name: 'Cool temperate', moist: 0, snow: 1 },
  mediterranean: { name: 'Mediterranean', moist: -0.12, snow: 0.15 },
  mountain: { name: 'Mountain', moist: 0.04, snow: 1.6 },
};
for (const [r, names] of Object.entries(POOL)) for (const n of names) { const P = SPECIES.find((q) => q.name === n); (P.regions ||= []).push(r); }
// riparian 0..1: favours stream banks (willow, plane) instead of avoiding them; rocky 0..1: tolerates rock and thin
// soil that keeps other trees out (juniper, bristlecone).
// fPref: preferred soil fertility; phot: phototropic lean strength (conifers keep a straight leader through apical control);
// sinu: typical stem sinuosity amplitude in metres.
// kind: the far-crown archetype (conifer: a cone of cards; pine: a flat-topped cloud; broad: a rounded cloud), and needles
// (conifer, pine) versus leaves. crownA: crown radius coefficient (crownRadius); crownF: live crown share of height in a
// stand; keepLow: how far a young open-grown tree keeps live limbs toward the ground (shade tolerance of its own lower
// crown); wind: storm-kill multiplier (shallow-rooted spruce high, deep-rooted oak low); pale: white bark (birch, aspen).
// The new species (spruce, oak, aspen) extend the northern mixed forest: spruce wetter and cooler than fir, oak on
// drier, fertile ground with a long-lived, decay-resistant log, aspen a short-lived pioneer that seeds in from afar.
export const isConifer = (sp) => SPECIES[sp].kind !== 'broad';

// Bedrock sets soil fertility, drainage, depth on slopes, and how rocks look.
// fert 0..1 shifts species composition and growth; drain shifts site moisture; soil scales soil depth, which controls
// windthrow and uprooting (shallow roots), stem form (stress, damage) and how much rock breaks the surface.
export const GEOLOGY = {
  granite:   { name: 'Granite',   fert: 0.4,  drain: 0.0,   soil: 0.55, rockBias: 0.12 },
  sandstone: { name: 'Sandstone', fert: 0.25, drain: -0.09, soil: 0.85, rockBias: 0.0 },
  basalt:    { name: 'Basalt',    fert: 0.85, drain: 0.03,  soil: 0.65, rockBias: 0.08 },
};
export const NF = 1025;              // fine heightmap vertices per side (0.5 m)
export function treeHeight(sp, d) { return 1.3 + SPECIES[sp].Hmax * Math.pow(1 - Math.exp(-0.035 * d), 1.15); }
export function crownRadius(sp, d) {
  return 0.35 + SPECIES[sp].crownA * Math.pow(d, 0.85);
}
// root plate radius (m) for dbh d (cm) and soil depth index 0..1: what tears out when the tree tips over. Shared by the
// pits written here, the root wads the game draws, and the root graphs in plants.js.
export function plateRadius(d, soil = 0.6) { return 0.45 + 0.025 * d * (0.75 + 0.5 * soil); }
export const plateThickness = (d, soil = 0.6) => Math.min(0.2 + 0.01 * d, 0.25 + 0.7 * soil);
export function crownFraction(sp) {
  return SPECIES[sp].crownF;
}

// ---------------------------------------------------------------- terrain
function erode(H, rand, droplets, N = 257) { // N: vertices per side of the grid eroded
  // Droplet erosion (after Hans Theobald Beyer, 2015). Operates on heights normalised to ~0..1.
  const inertia = 0.05, capF = 4, minCap = 0.01, erS = 0.3, depS = 0.3, evap = 0.012, grav = 4, life = 32, R = 2;
  const brush = [];
  let wsum = 0;
  for (let dj = -R; dj <= R; dj++) for (let di = -R; di <= R; di++) {
    const d = Math.hypot(di, dj); if (d > R) continue; const w = 1 - d / R; brush.push([di, dj, w]); wsum += w;
  }
  for (const b of brush) b[2] /= wsum;
  const bil = (x, y) => {
    const ix = x | 0, iy = y | 0, fx = x - ix, fy = y - iy, k = iy * N + ix;
    return H[k] * (1 - fx) * (1 - fy) + H[k + 1] * fx * (1 - fy) + H[k + N] * (1 - fx) * fy + H[k + N + 1] * fx * fy;
  };
  for (let it = 0; it < droplets; it++) {
    let x = 2 + rand() * (N - 5), y = 2 + rand() * (N - 5), dx = 0, dy = 0, speed = 1, water = 1, sed = 0;
    for (let l = 0; l < life; l++) {
      const ix = x | 0, iy = y | 0, fx = x - ix, fy = y - iy, k = iy * N + ix;
      const h00 = H[k], h10 = H[k + 1], h01 = H[k + N], h11 = H[k + N + 1];
      const gx = (h10 - h00) * (1 - fy) + (h11 - h01) * fy, gy = (h01 - h00) * (1 - fx) + (h11 - h10) * fx;
      const h = h00 * (1 - fx) * (1 - fy) + h10 * fx * (1 - fy) + h01 * (1 - fx) * fy + h11 * fx * fy;
      dx = dx * inertia - gx * (1 - inertia); dy = dy * inertia - gy * (1 - inertia);
      const len = Math.hypot(dx, dy);
      if (len < 1e-9) break;
      dx /= len; dy /= len; x += dx; y += dy;
      if (x < 2 || y < 2 || x >= N - 3 || y >= N - 3) break;
      const dh = bil(x, y) - h;
      const cap = Math.max(-dh * speed * water * capF, minCap);
      if (sed > cap || dh > 0) {
        const amt = dh > 0 ? Math.min(dh, sed) : (sed - cap) * depS;
        sed -= amt;
        H[k] += amt * (1 - fx) * (1 - fy); H[k + 1] += amt * fx * (1 - fy); H[k + N] += amt * (1 - fx) * fy; H[k + N + 1] += amt * fx * fy;
      } else {
        const amt = Math.min((cap - sed) * erS, -dh);
        for (const [di, dj, w] of brush) { const kk = (iy + dj) * N + ix + di; H[kk] -= amt * w; }
        sed += amt;
      }
      speed = Math.sqrt(Math.max(0, speed * speed + dh * grav));
      water *= 1 - evap;
    }
  }
}
function blur(G, n, passes, mix = 1) {
  const T = new Float32Array(G.length);
  for (let p = 0; p < passes; p++) {
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      let s = 0, c = 0;
      for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
        const a = i + di, b = j + dj; if (a < 0 || b < 0 || a >= n || b >= n) continue; s += G[b * n + a]; c++;
      }
      T[j * n + i] = G[j * n + i] * (1 - mix) + (s / c) * mix;
    }
    G.set(T);
  }
}

// ---------------------------------------------------------------- the generator
export const MOISTURE = { dry: -0.2, mesic: 0, wet: 0.2 };
export const STORMS = { none: 0, occasional: 1 / 30, frequent: 1 / 10 }; // windthrow events per year per 26 ha

// ---------------------------------------------------------------- patches
// The world is an unbounded lattice of patches, each WORLD metres square: patch (pi, pj) spans x from pi·WORLD − HALF to
// pi·WORLD + HALF (z likewise), so patch (0, 0), the origin, is the original square. Neighbours share their edge vertices.
// What is a function of world position is computed as one everywhere (the noise behind terrain, moisture and rock). What
// is not (erosion, the flow of water, the forest) is computed for each patch on its own, and the patch is then fitted to
// the patches made before it:
//   - order: a patch's rank is 0 for the origin, then by its Chebyshev ring r = max(|pi|, |pj|): 2r − 1 where pi + pj is
//     odd (those share an edge with ring r − 1), 2r for the rest. Patches sharing an edge never have the same rank, and
//     every 2×2 block of patches has one lowest-ranked patch, so the four agree on the corner they share.
//   - predecessors: a patch's (up to 8) neighbours of lower rank. A patch is made from the seed, its own position and its
//     predecessors' finished fields, so it comes out the same whichever way the player walked to it.
//   - margin: terrain is computed MARGIN cells (64 m) beyond the patch, so erosion runs across its edges, and where the
//     margin lies in a predecessor that predecessor's finished heights and flow are used: water flowing in brings its
//     catchment with it.
//   - fit: each field is corrected near shared edges by a harmonic (Laplace) correction that equals predecessor minus
//     this patch on the shared vertices and falls to zero 48 m in. Shared vertices end up identical.
//   - datum: heights are measured from the origin's lowest point, and elevation and wetness use the origin's ranges, so a
//     ridge in one patch is a ridge on the same scale in the next.
// Not continuous across an edge: the forest (each patch's stand is simulated on its own, periodically as before, so its
// structure has no edge effect, but crowns do not shade each other across the edge), and water flowing from a patch into
// an older one (the older one is finished; its stream starts at its own edge).
export const MARGIN = 32, FIT_M = 48, PIT_FADE = 6;
export const patchRank = (pi, pj) => { const r = Math.max(Math.abs(pi), Math.abs(pj)); return r === 0 ? 0 : 2 * r - ((pi + pj) & 1); };
export const patchKey = (pi, pj) => `${pi},${pj}`;
export function predecessors(pi, pj) {
  const out = [], r0 = patchRank(pi, pj);
  for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) if ((di || dj) && patchRank(pi + di, pj + dj) < r0) out.push([pi + di, pj + dj]);
  return out;
}
// distance (in vertices of an n-vertex grid) from vertex (i, j) of a patch to what it shares with its neighbour at offset (di, dj)
const shareDist = (di, dj, i, j, n) => {
  const a = di < 0 ? i : n - 1 - i, b = dj < 0 ? j : n - 1 - j;
  return di && dj ? Math.hypot(a, b) : di ? a : b;
};
// Fit grid G (n×n vertices spanning the patch) to its predecessors: list of { di, dj, G } (offset, and the same field there).
// The correction D is harmonic between the shared vertices (D = theirs − ours) and zero FIT_M metres in.
export function fitToPredecessors(G, n, list) {
  if (!list.length) return;
  const band = FIT_M / (WORLD / (n - 1)), N2 = n * n, D = new Float32Array(N2), dist = new Float32Array(N2).fill(Infinity);
  for (const p of list) {
    const oi = p.di * (n - 1), oj = p.dj * (n - 1);
    for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) {
      const k = j * n + i, d = shareDist(p.di, p.dj, i, j, n);
      if (d < dist[k]) dist[k] = d;
      if (d === 0) D[k] = p.G[(j - oj) * n + (i - oi)] - G[k];
    }
  }
  const free = []; for (let k = 0; k < N2; k++) if (dist[k] > 0 && dist[k] < band) free.push(k);
  const iters = Math.ceil(6 * band), w = 1.85;
  for (let it = 0; it < iters; it++) for (const k of free) {
    const i = k % n, j = (k / n) | 0; let s = 0, c = 0;
    if (i > 0) { s += D[k - 1]; c++; } if (i < n - 1) { s += D[k + 1]; c++; } if (j > 0) { s += D[k - n]; c++; } if (j < n - 1) { s += D[k + n]; c++; }
    D[k] += w * (s / c - D[k]);
  }
  for (let k = 0; k < N2; k++) G[k] += D[k];
}
// how much of a pit a patch keeps at (x, z): it fades out within PIT_FADE m of what the patch shares with its predecessors
// (they were finished without it); preds: offsets [di, dj]; ox, oz: the patch's centre
const pitKeep = (preds, ox, oz, x, z) => {
  let f = 1;
  for (const [di, dj] of preds) {
    const a = di ? Math.abs(x - (ox + di * HALF)) : Infinity, b = dj ? Math.abs(z - (oz + dj * HALF)) : Infinity;
    const d = di && dj ? Math.hypot(a, b) : Math.min(a, b);
    f *= smoothstep(0, PIT_FADE, d);
  }
  return f;
};

// Terrain before erosion, one function of world position: domain-warped fBm plus ridged noise (heights before the datum).
// Beyond the patches made so far, the game draws this (erosion moves valleys by a few metres; it is only seen far off).
export function rawTerrain(seed) {
  const R = (k) => mulberry32((seed * 2654435761 + k * 40503) >>> 0);
  const nzA = makeNoise2D(R(2)), nzB = makeNoise2D(R(3)), nzW = makeNoise2D(R(4)), nzC = makeNoise2D(R(5)), nzD = makeNoise2D(R(6));
  return (x, z) => {
    const wx = x + 50 * fbm(nzW, x / 350, z / 350, 3), wz = z + 50 * fbm(nzW, x / 350 + 31.7, z / 350 - 12.3, 3);
    const base = fbm(nzA, wx / 520, wz / 520, 5) * 36;
    const rmask = 0.45 + 0.55 * smoothstep(-0.4, 0.5, fbm(nzC, x / 700, z / 700, 2));
    const r = 1 - Math.abs(fbm(nzB, wx / 230, wz / 230, 4));
    const det = fbm(nzD, x / 45, z / 45, 3) * 1.4;
    return base + r * r * 20 * rmask + det;
  };
}
// What a successor is given of a finished patch (its predecessor record): the fields it is fitted to, its flow, its pits,
// and its stems near the edges (x, z, dbh triples).
export function predRecord(w) {
  const stems = [];
  if (w.stems) return { pi: w.pi, pj: w.pj, H: w.H, acc: w.acc, slope: w.slope, north: w.north, wet: w.wet, stream: w.stream, light: w.light, conShare: w.conShare, pits: w.pits, predOff: w.predOff, stems: w.stems };
  for (const t of w.trees) if (t.st <= 1 && (Math.abs(t.x - w.ox) > HALF - 5 || Math.abs(t.z - w.oz) > HALF - 5)) stems.push(t.x, t.z, t.d);
  return { pi: w.pi, pj: w.pj, H: w.H, acc: w.acc, slope: w.slope, north: w.north, wet: w.wet, stream: w.stream, light: w.light, conShare: w.conShare, pits: w.pits, predOff: w.predOff, stems };
}

// Stem records packed into one Float64Array (for the worker's reply: one transferred buffer instead of 20 000 objects to
// rebuild on the main thread in one go). A field a record lacks is NaN; up is 0/1. unpackTrees rebuilds records [i0, i1).
const TREE_KEYS = ['x', 'z', 'sp', 'd', 'h', 'hf', 'ba', 'st', 't', 'ang', 'up', 'sh', 'len', 's', 'soil', 'ex', 'bornAt', 'L', 'diedAt', 'snapBase'];
const FORM_KEYS = ['lx', 'lz', 'sx', 'sz', 'A', 'k', 'ph', 'gx', 'gz', 'pull'];
export const TREE_STRIDE = TREE_KEYS.length + FORM_KEYS.length + 1; // (+1: has a form)
export function packTrees(trees) {
  const S = TREE_STRIDE, B = new Float64Array(trees.length * S).fill(NaN);
  trees.forEach((t, n) => {
    const o = n * S; TREE_KEYS.forEach((k, j) => { const v = t[k]; if (v !== undefined) B[o + j] = typeof v === 'boolean' ? +v : v; });
    if (t.form) { B[o + S - 1] = 1; FORM_KEYS.forEach((k, j) => { const v = t.form[k]; if (v !== undefined) B[o + TREE_KEYS.length + j] = v; }); }
  });
  return B;
}
export function unpackTrees(B, i0, i1, out) {
  const S = TREE_STRIDE, nT = TREE_KEYS.length;
  for (let n = i0; n < i1; n++) {
    const o = n * S, t = {};
    for (let j = 0; j < nT; j++) { const v = B[o + j]; if (v === v) t[TREE_KEYS[j]] = TREE_KEYS[j] === 'up' ? v === 1 : v; }
    if (B[o + S - 1] === 1) { const f = {}; for (let j = 0; j < FORM_KEYS.length; j++) { const v = B[o + nT + j]; if (v === v) f[FORM_KEYS[j]] = v; } t.form = f; }
    out.push(t);
  }
  return out;
}

// The origin patch (and the only patch, for the gym and tests): generatePatch with no position.
export async function generateWorld(opt = {}, progress = async () => {}) { return generatePatch(opt, {}, progress); }

// One patch. at: { pi, pj (patch, default 0, 0), datum (the origin's: { hmin, hmax, twiLo, twiHi }), preds (each predecessor's
// finished patch: { pi, pj, H, acc, slope, north, wet, stream, light, conShare, pits, predOff, stems }) }.
export async function generatePatch(opt = {}, at = {}, progress = async () => {}) {
  const seed = opt.seed ?? 1, age = opt.age ?? 160;
  const pi = at.pi ?? 0, pj = at.pj ?? 0, origin = pi === 0 && pj === 0, ox = pi * WORLD, oz = pj * WORLD;
  if (!origin && !at.datum) throw new Error('a patch away from the origin needs the origin datum');
  const preds = (at.preds || []).map((p) => ({ ...p, di: p.pi - pi, dj: p.pj - pj }));
  const moist = MOISTURE[opt.moisture ?? 'mesic'] ?? 0;
  const stormRate = STORMS[opt.storms ?? 'occasional'] ?? STORMS.occasional;
  const geo = GEOLOGY[opt.geology ?? 'granite'] ?? GEOLOGY.granite;
  const regionKey = REGIONS[opt.region] ? opt.region : 'temperate', region = REGIONS[regionKey];
  const snow = clamp((0.6 + (moist + region.moist) * 2.5) * region.snow, 0.05, 1.6); // wetter climate: deeper snowpack, more soil and snow creep on slopes
  const t0 = Date.now();
  // random streams: the noise behind the terrain is one function of world position (seed only); the rest is drawn per patch
  const R = (k) => mulberry32((seed * 2654435761 + k * 40503) >>> 0);
  const RP = origin ? R : (k) => mulberry32(hash3(seed, k * 977 + 13, Math.imul(pi, 65537) + pj) || 1);
  const rand = RP(1);
  const local = (G, n, x, z) => sampleGrid(G, n, x - ox, z - oz); // a field of this patch at world (x, z)

  // 1. terrain, on the patch and its margin ------------------------------------------------------------
  const m = MARGIN, NE = N + 2 * m, NE2 = NE * NE;
  const xOf = (i) => (i - m) * CELL - HALF + ox, zOf = (j) => (j - m) * CELL - HALF + oz;
  const raw = rawTerrain(seed), HE = new Float32Array(NE2);
  for (let j = 0; j < NE; j++) for (let i = 0; i < NE; i++) HE[j * NE + i] = raw(xOf(i), zOf(j));
  await progress('Shaping terrain', 0.04);
  const S = 50;
  for (let k = 0; k < NE2; k++) HE[k] /= S;
  erode(HE, RP(7), Math.round(90000 * ((NE - 5) / (N - 5)) ** 2), NE); // the same droplets per area
  for (let k = 0; k < NE2; k++) HE[k] *= S;
  blur(HE, NE, 1, 0.35);
  let hmin, hmax, twiLo, twiHi;
  const inside = (k) => { const i = k % NE, j = (k / NE) | 0; return i >= m && j >= m && i < m + N && j < m + N; };
  if (origin) { hmin = Infinity; hmax = -Infinity; for (let k = 0; k < NE2; k++) if (inside(k)) { const h = HE[k]; if (h < hmin) hmin = h; if (h > hmax) hmax = h; } hmax -= hmin; }
  else ({ hmin, hmax } = at.datum);
  for (let k = 0; k < NE2; k++) HE[k] -= hmin;
  // where the margin lies in a predecessor, it is the predecessor (finished); kE: margin vertex -> [pred, its vertex index]
  const inPred = new Int32Array(NE2).fill(-1), predIdx = new Int32Array(NE2);
  preds.forEach((p, q) => {
    for (let j = 0; j < NE; j++) for (let i = 0; i < NE; i++) {
      const a = i - m - p.di * (N - 1), b = j - m - p.dj * (N - 1);
      if (a < 0 || b < 0 || a >= N || b >= N) continue;
      const k = j * NE + i; if (inPred[k] >= 0) continue;
      inPred[k] = q; predIdx[k] = b * N + a;
    }
  });
  const crop = (E) => { const G = new Float32Array(N * N); for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) G[j * N + i] = E[(j + m) * NE + i + m]; return G; };
  const uncrop = (G, E) => { for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) E[(j + m) * NE + i + m] = G[j * N + i]; };
  const fitList = (name) => preds.map((p) => ({ di: p.di, dj: p.dj, G: p[name] }));
  if (preds.length) {
    for (let k = 0; k < NE2; k++) if (inPred[k] >= 0) HE[k] = preds[inPred[k]].H[predIdx[k]];
    const Hc = crop(HE); fitToPredecessors(Hc, N, fitList('H')); uncrop(Hc, HE); // fitted before water is routed over it
  }
  await progress('Eroding valleys', 0.14);

  // 2. hydrology -----------------------------------------------------------
  const slopeE = new Float32Array(NE2), northE = new Float32Array(NE2);
  for (let j = 0; j < NE; j++) for (let i = 0; i < NE; i++) {
    const k = j * NE + i;
    const gx = (HE[j * NE + Math.min(i + 1, NE - 1)] - HE[j * NE + Math.max(i - 1, 0)]) / (2 * CELL);
    const gz = (HE[Math.min(j + 1, NE - 1) * NE + i] - HE[Math.max(j - 1, 0) * NE + i]) / (2 * CELL);
    const g = Math.hypot(gx, gz);
    slopeE[k] = g;
    northE[k] = (gz / (g + 1e-6)) * smoothstep(0, 0.3, g); // north is -z; a north-facing slope rises toward +z
  }
  const order = new Uint32Array(NE2).map((_, k) => k).sort((a, b) => HE[b] - HE[a]);
  const accE = new Float32Array(NE2).fill(1);
  for (let k = 0; k < NE2; k++) if (inPred[k] >= 0) accE[k] = preds[inPred[k]].acc[predIdx[k]]; // their flow, finished: nothing more is added to it
  const nb = [[1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1], [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2]];
  const wts = new Float32Array(8);
  for (const k of order) {
    const i = k % NE, j = (k / NE) | 0;
    let sum = 0;
    for (let q = 0; q < 8; q++) {
      const a = i + nb[q][0], b = j + nb[q][1]; wts[q] = 0;
      if (a < 0 || b < 0 || a >= NE || b >= NE) continue;
      const dh = HE[k] - HE[b * NE + a];
      if (dh > 0) { wts[q] = Math.pow(dh / nb[q][2], 1.1); sum += wts[q]; }
    }
    if (sum <= 0) continue;
    for (let q = 0; q < 8; q++) if (wts[q] > 0) { const kk = (j + nb[q][1]) * NE + i + nb[q][0]; if (inPred[kk] < 0) accE[kk] += (accE[k] * wts[q]) / sum; }
  }
  const twi = new Float32Array(NE2);
  for (let k = 0; k < NE2; k++) twi[k] = Math.log((accE[k] * CELL) / Math.max(slopeE[k], 0.02));
  if (origin) { const sorted = Float32Array.from(crop(twi)).sort(); twiLo = sorted[(0.05 * sorted.length) | 0]; twiHi = sorted[(0.97 * sorted.length) | 0]; }
  else ({ twiLo, twiHi } = at.datum);
  const wetE = new Float32Array(NE2), streamE = new Float32Array(NE2);
  for (let k = 0; k < NE2; k++) {
    wetE[k] = clamp((twi[k] - twiLo) / (twiHi - twiLo), 0, 1);
    streamE[k] = smoothstep(900, 4000, accE[k]); // ~0.4–1.6 ha catchment: channel head
  }
  blur(wetE, NE, 2);
  // carve stream beds slightly (in this patch: the margin is someone else's, or nobody's yet)
  for (let j = m; j < m + N; j++) for (let i = m; i < m + N; i++) { const k = j * NE + i; if (streamE[k] > 0) HE[k] -= streamE[k] * (0.35 + 0.25 * Math.log10(accE[k] / 900 + 1)); }
  const streamSoftE = Float32Array.from(streamE); blur(streamSoftE, NE, 1);
  const H = crop(HE), slope = crop(slopeE), north = crop(northE), wet = crop(wetE), streamSoft = crop(streamSoftE), acc = crop(accE);
  for (const [G, name] of [[H, 'H'], [slope, 'slope'], [north, 'north'], [wet, 'wet'], [streamSoft, 'stream']]) fitToPredecessors(G, N, fitList(name));
  await progress('Routing water', 0.2);

  // 3. site fields ---------------------------------------------------------
  const moistF = new Float32Array(N * N), rock = new Float32Array(N * N), elev = new Float32Array(N * N);
  const soil = new Float32Array(N * N), expo = new Float32Array(N * N);
  const nzR = makeNoise2D(R(8));
  for (let k = 0; k < moistF.length; k++) {
    const i = k % N, j = (k / N) | 0, x = i * CELL - HALF + ox, z = j * CELL - HALF + oz;
    moistF[k] = clamp(0.14 + 0.72 * wet[k] + 0.12 * north[k] + moist + region.moist + geo.drain + 0.06 * fbm(nzR, x / 90, z / 90, 2), 0, 1);
    elev[k] = H[k] / hmax;
    rock[k] = clamp(smoothstep(0.5, 0.95, slope[k]) + geo.rockBias * smoothstep(0.25, 0.7, slope[k]) + 0.5 * smoothstep(0.25, 0.7, fbm(nzR, x / 35 + 9, z / 35, 3)) * smoothstep(0.65, 0.95, elev[k]), 0, 1);
    soil[k] = clamp(geo.soil * (1 - rock[k]) * (1 - 0.6 * smoothstep(0.3, 0.9, slope[k])) + 0.25 * wet[k], 0.05, 1);
    expo[k] = smoothstep(0.55, 0.95, elev[k]) * (1 - wet[k]);   // ridge-top wind exposure
  }
  const site = (x, z) => ({
    m: local(moistF, N, x, z), e: local(elev, N, x, z),
    r: local(rock, N, x, z), s: local(streamSoft, N, x, z), w: local(wet, N, x, z),
    soil: local(soil, N, x, z), ex: local(expo, N, x, z),
  });
  const suit = (sp, st) => {
    const P = SPECIES[sp];
    const dm = (st.m - P.mOpt) / P.mW;
    const df = (geo.fert - P.fPref) / 0.6;
    if (!P.regions.includes(regionKey)) return 0;
    const rip = P.riparian || 0, rk = P.rocky || 0;
    return Math.exp(-dm * dm - df * df) * Math.exp(P.eBias * (st.e - 0.5) * 2) * (1 - 0.85 * st.r * (1 - rk) + rk * st.r * 0.8)
      * ((1 - 0.95 * st.s) * (1 - rip) + rip * (0.12 + 1.6 * Math.max(st.s, smoothstep(0.45, 0.8, st.w)))); // riparian: stream banks and wet hollows
  };

  // 4. stand simulation ----------------------------------------------------
  // Periodic boundaries for neighbour interactions, so the domain edge is not an artificial forest edge.
  const areaHa = (WORLD * WORLD) / 1e4;
  const GC = 10, NG = Math.ceil(WORLD / GC), RAD = 10, RAD2 = RAD * RAD, K = 7.5;
  const buckets = Array.from({ length: NG * NG }, () => []);
  const wrap = (d) => (d > HALF ? d - WORLD : d < -HALF ? d + WORLD : d);
  const cellOf = (x, z) => [clamp(Math.floor((x - ox + HALF) / GC), 0, NG - 1), clamp(Math.floor((z - oz + HALF) / GC), 0, NG - 1)];
  const trees = []; // {x,z,sp,d,h,st:0 live|1 snag|2 log, t, ang, up, sh, len, s, bornAt, diedAt}
  const pits = [];  // pit-and-mound records {x,z,ang,r,year}
  const live = () => trees.filter((t) => t.st === 0);
  function rebuild() {
    for (const b of buckets) b.length = 0;
    for (const t of trees) if (t.st === 0) { const [ci, cj] = cellOf(t.x, t.z); buckets[cj * NG + ci].push(t); }
  }
  function shade(x, z, href, ex) {
    const [ci, cj] = cellOf(x, z);
    let s = 0;
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      const b = buckets[((cj + dj + NG) % NG) * NG + ((ci + di + NG) % NG)];
      for (let q = 0; q < b.length; q++) {
        const o = b[q];
        if (o === ex || o.h <= href) continue;
        const dx = wrap(o.x - x), dz = wrap(o.z - z), d2 = dx * dx + dz * dz;
        if (d2 > RAD2) continue;
        s += o.ba * (1 - Math.sqrt(d2) / RAD);
      }
    }
    return Math.exp(-K * s);
  }
  const addTree = (x, z, sp, d, year) => {
    const st = site(x, z);
    const t = { x, z, sp, d, h: treeHeight(sp, d), hf: 1, ba: Math.PI * (d / 200) ** 2, st: 0, t: 0, ang: 0, up: false, sh: 0, len: 0, s: suit(sp, st), soil: st.soil, ex: st.ex, bornAt: year };
    trees.push(t); return t;
  };
  const windDir = rand() * Math.PI * 2;
  const pickSpecies = (st, pioneerBoost) => {
    const w = SPECIES.map((P, i) => suit(i, st) * (P.tol < 0.3 ? pioneerBoost : 1));
    let tot = w.reduce((a, b) => a + b, 0) * rand();
    for (let i = 0; i < w.length; i++) { tot -= w[i]; if (tot <= 0) return i; }
    return 0;
  };
  const uniformXZ = () => [rand() * WORLD - HALF + ox, rand() * WORLD - HALF + oz];

  // t = 0: a stand-replacing fire. Seedlings flush in; fire-killed legacy trees stand as snags or lie as logs.
  for (let n = 0; n < areaHa * 600; n++) {
    const [x, z] = uniformXZ(); const st = site(x, z); const sp = pickSpecies(st, 3);
    if (rand() < suit(sp, st)) addTree(x, z, sp, 0.5 + rand() * 1.5, 0);
  }
  for (let n = 0; n < areaHa * 45; n++) {
    const [x, z] = uniformXZ(); const st = site(x, z); const sp = pickSpecies(st, 0.5);
    if (rand() > suit(sp, st) + 0.15) continue;
    const t = addTree(x, z, sp, 30 + rand() * 50, -200);
    if (rand() < 0.55) { t.st = 1; t.sh = t.h * (0.35 + 0.6 * rand()); t.t = 0; }
    else { t.st = 2; t.ang = rand() * Math.PI * 2; t.len = t.h * (0.5 + 0.4 * rand()); t.t = rand() * 15; t.up = rand() < 0.3; }
    t.diedAt = 0;
  }

  const dt = 5, steps = Math.max(1, Math.round(age / dt));
  const stats = { deaths: 0, storms: 0 };
  for (let step = 0; step < steps; step++) {
    const year = (step + 1) * dt;
    rebuild();
    // growth + mortality of live trees
    for (const t of trees) {
      if (t.st !== 0) continue;
      const P = SPECIES[t.sp];
      const L = shade(t.x, t.z, t.h, t);
      const g = P.G * Math.min(1, 0.25 + t.s) * (0.8 + 0.4 * geo.fert) * (0.7 + 0.3 * t.soil) * (L / (L + P.half)) * Math.max(0, 1 - t.d / P.dmax);
      t.L = L;
      let rate = (1 / P.life) * (1 + 3 * Math.pow(t.d / P.dmax, 4));
      if (g < 0.08) rate += 0.07 * (1 - g / 0.08) * (1 - 0.8 * P.tol);
      if (t.d < 3) rate += 0.02;
      // Height-diameter allocation: shaded stems put growth into height (slender); open-grown, shallow-soiled
      // or wind-exposed stems stay shorter and stouter (thigmomorphogenesis).
      const hfT = (0.86 + 0.24 * (1 - L)) * (0.82 + 0.18 * t.soil) * (1 - 0.15 * t.ex);
      t.hf += (hfT - t.hf) * 0.35;
      t.d += g * dt; t.h = treeHeight(t.sp, t.d) * t.hf; t.ba = Math.PI * (t.d / 200) ** 2;
      if (rand() < 1 - Math.exp(-dt * rate)) killTree(t, year, false);
    }
    // windstorms
    let events = 0; const lam = stormRate * dt * (areaHa / 26);
    { let L = Math.exp(-lam), p = 1; do { p *= rand(); events++; } while (p > L); events--; }
    for (let e = 0; e < events; e++) {
      stats.storms++;
      const [cx, cz] = uniformXZ(); const r = 20 + rand() * 55; const dir = windDir + (rand() - 0.5) * 0.7;
      for (const t of trees) {
        if (t.st !== 0 || t.h < 8) continue;
        const dx = wrap(t.x - cx), dz = wrap(t.z - cz), q = (dx * dx + dz * dz) / (r * r);
        if (q > 1) continue;
        if (rand() < (1 - q) * Math.pow(clamp(t.h / 26, 0, 1), 1.5) * (1.25 - 0.45 * t.soil) * (0.8 + 0.4 * t.ex) * SPECIES[t.sp].wind) killTree(t, year, true, dir + (rand() - 0.5) * 0.5);
      }
    }
    // snags fall, logs decay
    for (const t of trees) {
      if (t.st === 1) {
        t.t += dt;
        if (rand() < 0.15) t.sh *= 0.75 + 0.2 * rand(); // tops break off
        if (rand() < 1 - Math.exp(-dt / (6 + 0.35 * t.d * SPECIES[t.sp].decay))) {
          t.st = 2; t.t = 0; t.len = t.sh * (0.8 + 0.2 * rand());
          t.ang = rand() < 0.5 ? windDir + (rand() - 0.5) * 1.4 : rand() * Math.PI * 2;
        }
      } else if (t.st === 2) {
        t.t += dt;
        if (t.t > (15 + 1.3 * t.d) * SPECIES[t.sp].decay) t.st = 3;
      }
    }
    // recruitment: seeds from parents (dispersal kernel) plus background seed rain; establishment needs light
    rebuild();
    const adults = trees.filter((t) => t.st === 0 && t.d > 12);
    const tries = Math.round(areaHa * 40 * dt);
    for (let n = 0; n < tries; n++) {
      let x, z, sp;
      if (adults.length && rand() < 0.75) {
        const p = adults[(rand() * adults.length) | 0]; sp = p.sp;
        const r = -SPECIES[sp].disp * Math.log(1 - rand()), a = rand() * Math.PI * 2;
        x = p.x + r * Math.cos(a); z = p.z + r * Math.sin(a);
        x = ((x - ox + HALF) % WORLD + WORLD) % WORLD - HALF + ox; z = ((z - oz + HALF) % WORLD + WORLD) % WORLD - HALF + oz;
      } else { [x, z] = uniformXZ(); sp = pickSpecies(site(x, z), 1.5); }
      const P = SPECIES[sp];
      const Lg = shade(x, z, 0.3, null);
      const pEst = suit(sp, site(x, z)) * (Lg / (Lg + P.half)) * 0.55;
      if (rand() < pEst) addTree(x, z, sp, 0.5 + rand(), year);
    }
    // purge fully decayed material
    if (step % 4 === 3) { let w = 0; for (const t of trees) if (t.st !== 3) trees[w++] = t; trees.length = w; }
    await progress(`Growing forest: year ${year} of ${steps * dt}`, 0.2 + 0.7 * (step + 1) / steps);
  }
  { let w = 0; for (const t of trees) if (t.st !== 3) trees[w++] = t; trees.length = w; }

  function killTree(t, year, storm, dir) {
    stats.deaths++;
    t.diedAt = year;
    if (t.d < 5) { t.st = 3; return; } // small stems vanish quickly
    if (storm || (t.h > 15 && rand() < 0.2 * (t.h / 30) * (1.6 - t.soil))) {
      const snapped = storm && rand() < 0.55 * t.soil; // deep-rooted trees snap; shallow-rooted ones tip over
      t.st = 2; t.t = 0; t.ang = dir ?? windDir + (rand() - 0.5) * 2; t.len = t.h * (0.85 + 0.15 * rand());
      if (snapped) { // snapped stem: log plus a jagged high stump
        const stub = addTree(t.x, t.z, t.sp, t.d, t.bornAt); stub.st = 1; stub.sh = 1.5 + rand() * 5; stub.diedAt = year;
        t.len -= stub.sh; t.snapBase = stub.sh;
      } else {
        t.up = true;
        pits.push({ x: t.x, z: t.z, ang: t.ang, r: plateRadius(t.d, t.soil), th: plateThickness(t.d, t.soil), year });
      }
    } else { t.st = 1; t.t = 0; t.sh = t.h * (0.6 + 0.4 * rand()); }
  }

  // At an edge with a predecessor, a stem of this patch standing on one of theirs gives way (theirs are finished): the
  // two stands were grown apart, so nothing kept them from overlapping. preds' stems: [x, z, d] near the edge.
  let trimmed = 0;
  if (preds.some((p) => p.stems?.length)) {
    const near = new Map(), key = (x, z) => Math.floor(x / 4) * 65536 + Math.floor(z / 4);
    for (const p of preds) for (let q = 0; q < (p.stems?.length || 0); q += 3) { const k = key(p.stems[q], p.stems[q + 1]); let a = near.get(k); if (!a) near.set(k, (a = [])); a.push(q, p.stems); }
    let w = 0;
    for (const t of trees) {
      let hit = false;
      if (t.st <= 1 && (Math.abs(t.x - ox) > HALF - 4 || Math.abs(t.z - oz) > HALF - 4))
        for (let a = -1; a <= 1 && !hit; a++) for (let b = -1; b <= 1 && !hit; b++) { const L = near.get(key(t.x + a * 4, t.z + b * 4)); if (L) for (let q = 0; q < L.length; q += 2) { const S2 = L[q + 1], o = L[q]; if (Math.hypot(S2[o] - t.x, S2[o + 1] - t.z) < (S2[o + 2] + t.d) / 200 + 0.4) { hit = true; break; } } }
      if (hit) trimmed++; else trees[w++] = t;
    }
    trees.length = w;
  }

  // 5. microtopography: pits where root plates tore out and mounds where they rot down. Written into the 0.5 m
  //    ground (step 8): on the 2 m grid a pit the size of a root plate barely shows.

  // 6. derived fields for rendering ------------------------------------------------------------------
  rebuild();
  const LN = 129; // 4 m grid
  const light = new Float32Array(LN * LN);
  for (let j = 0; j < LN; j++) for (let i = 0; i < LN; i++) {
    const x = (i * WORLD) / (LN - 1) - HALF + ox, z = (j * WORLD) / (LN - 1) - HALF + oz;
    light[j * LN + i] = shade(x, z, 1.0, null);
  }
  blur(light, LN, 1, 0.5);
  // conifer share of overhead canopy -> needle duff vs leaf litter
  const conShare = new Float32Array(LN * LN);
  {
    const cAcc = new Float32Array(LN * LN), tAcc = new Float32Array(LN * LN);
    for (const t of trees) if (t.st === 0 && t.d > 5) {
      const i = Math.round(((t.x - ox + HALF) / WORLD) * (LN - 1)), j = Math.round(((t.z - oz + HALF) / WORLD) * (LN - 1));
      const k = j * LN + i, k2 = SPECIES[t.sp].kind;
      tAcc[k] += t.ba; if (k2 !== 'broad') cAcc[k] += t.ba;
    }
    blur(cAcc, LN, 3); blur(tAcc, LN, 3);
    for (let k = 0; k < conShare.length; k++) conShare[k] = tAcc[k] > 1e-5 ? cAcc[k] / tAcc[k] : 0.5;
  }
  fitToPredecessors(light, LN, fitList('light')); fitToPredecessors(conShare, LN, fitList('conShare'));

  // 7. stem form: lean toward light, basal sweep from slope creep, sinuosity -------------------------------
  // Offsets are in metres. lean*: displacement of the top of the stem; sweep*: pistol-butt offset reached a
  // couple of metres up; A, k, ph: sinuosity amplitude, wavenumber (rad/m) and phase in the stem's local frame.
  {
    const fr = R(11);
    const gH = (x, z) => local(H, N, x, z);
    for (const t of trees) {
      const P = SPECIES[t.sp], soilT = t.soil ?? 0.6;
      const f = { lx: 0, lz: 0, sx: 0, sz: 0, A: 0, k: 1, ph: fr() * 6.283 };
      if (t.st === 0 && t.h > 3) {
        const y = t.h * 0.6, e = 4;
        const gx = shade(t.x + e, t.z, y, t) - shade(t.x - e, t.z, y, t), gz = shade(t.x, t.z + e, y, t) - shade(t.x, t.z - e, y, t);
        const gm = Math.hypot(gx, gz) + 1e-6, pull = clamp(gm * 4, 0, 1) * (1 - 0.6 * (t.L ?? 0.5)) * P.phot;
        f.lx = (gx / gm) * pull * t.h * 0.09; f.lz = (gz / gm) * pull * t.h * 0.09;
        f.gx = gx / gm; f.gz = gz / gm; f.pull = pull; // toward the light, and how strongly (a one-sided crown in the game)
        const wl = t.ex * t.h * 0.03; f.lx += Math.cos(windDir) * wl; f.lz += Math.sin(windDir) * wl;
        f.lx += (fr() - 0.5) * t.h * 0.02; f.lz += (fr() - 0.5) * t.h * 0.02;
      }
      {
        const hx = gH(t.x + 2, t.z) - gH(t.x - 2, t.z), hz = gH(t.x, t.z + 2) - gH(t.x, t.z - 2), gm = Math.hypot(hx, hz) / 4;
        const sw = Math.min(1.2, gm * 1.6 * snow * (0.5 + 0.8 * soilT) * (P.kind === 'conifer' ? 1.2 : 1)) * (0.5 + fr()) * clamp(t.d / 30, 0.2, 1);
        if (gm > 0.01) { f.sx = (-hx / (gm * 4)) * sw; f.sz = (-hz / (gm * 4)) * sw; }
      }
      f.A = P.sinu * (1 + 1.0 * (1 - soilT)) * (0.4 + 0.8 * fr() * fr()) * clamp(t.d / 25, 0.3, 1);
      f.k = 6.283 / (5 + 8 * fr());
      t.form = f;
    }
  }

  // 8. fine heightmap: bicubic upsampling to 0.5 m plus micro-relief (soil texture, hummocks, rock knobs) --------
  await progress('Detailing ground', 0.93);
  const HF = new Float32Array(NF * NF);
  {
    const n1 = makeNoise2D(R(12)), n2 = makeNoise2D(R(13)), n3 = makeNoise2D(R(14));
    const at = (i, j) => H[clamp(j, 0, N - 1) * N + clamp(i, 0, N - 1)]; // clamped at the edge: then the fine ground on a shared edge depends only on the heights along it, which both sides share
    const cr = (p0, p1, p2, p3, t) => p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
    const ratio = (NF - 1) / (N - 1);
    const col = new Float64Array(4);
    for (let J = 0; J < NF; J++) {
      const gz = J / ratio, j = Math.min(N - 2, Math.floor(gz)), tz = gz - j;
      for (let I = 0; I < NF; I++) {
        const gx = I / ratio, i = Math.min(N - 2, Math.floor(gx)), tx = gx - i;
        for (let q = 0; q < 4; q++) col[q] = cr(at(i - 1, j - 1 + q), at(i, j - 1 + q), at(i + 1, j - 1 + q), at(i + 2, j - 1 + q), tx);
        let h = cr(col[0], col[1], col[2], col[3], tz);
        const x = I * 0.5 - HALF + ox, z = J * 0.5 - HALF + oz;
        const rk = local(rock, N, x, z), st = local(streamSoft, N, x, z), wt = local(wet, N, x, z); // (interpolated, so neighbours agree on their shared edge)
        h += 0.09 * n1(x / 3.1, z / 3.1) + 0.035 * n2(x / 1.15, z / 1.15);
        if (rk > 0.05) { const r = 1 - Math.abs(n3(x / 4.5, z / 4.5)); h += rk * (0.45 * r * r - 0.15); }
        if (wt > 0.5 && st < 0.3) h += (wt - 0.5) * 0.25 * Math.max(0, n3(x / 1.4 + 50, z / 1.4));
        h -= st * 0.06;
        HF[J * NF + I] = h;
      }
    }
    // pit and mound: the plate tore out of a bowl at the stem base (slightly upwind: it hinges on the fall side);
    // it stood up over the base and, as it rots, slumps into a mound there. Pits fill over centuries.
    // A patch's pits fade out near what it shares with its predecessors (finished without them); a predecessor's pits that
    // reach over the edge are added here as they are there, so the shared edge matches.
    const pitSets = [[pits, preds.map((p) => [p.di, p.dj]), ox, oz]];
    for (const p of preds) if (p.pits) pitSets.push([p.pits.filter((q) => Math.abs(q.x - ox) < HALF + q.r * 2.4 && Math.abs(q.z - oz) < HALF + q.r * 2.4), p.predOff || [], p.pi * WORLD, p.pj * WORLD]);
    for (const [list, off, px, pz] of pitSets) for (const p of list) {
      const ageY = age - p.year, fill = Math.exp(-ageY / 300), slump = 1 - Math.exp(-ageY / 25);
      const ca = Math.cos(p.ang), sa = Math.sin(p.ang), R = p.r, Rr = R * 2.4;
      for (let J = Math.max(0, Math.floor((p.z - oz - Rr + HALF) / 0.5)); J <= Math.min(NF - 1, Math.ceil((p.z - oz + Rr + HALF) / 0.5)); J++)
        for (let I = Math.max(0, Math.floor((p.x - ox - Rr + HALF) / 0.5)); I <= Math.min(NF - 1, Math.ceil((p.x - ox + Rr + HALF) / 0.5)); I++) {
          const wx = I * 0.5 - HALF + ox, wz = J * 0.5 - HALF + oz, dx = wx - p.x, dz = wz - p.z, a = dx * ca + dz * sa, b = -dx * sa + dz * ca; // a: along the fall
          const qp = ((a + R * 0.25) / (R * 0.8)) ** 2 + (b / R) ** 2, qm = ((a - R * 0.45) / (R * 0.55)) ** 2 + (b / (R * 0.9)) ** 2;
          const bowl = qp < 1.6 ? -p.th * fill * Math.pow(Math.max(0, 1 - qp / 1.6), 1.6) * 1.35 : 0;
          const keep = off.length ? pitKeep(off, px, pz, wx, wz) : 1;
          HF[J * NF + I] += (bowl + 0.6 * p.th * slump * fill * Math.exp(-qm * 2)) * keep;
        }
    }
  }

  const world = {
    seed, age: steps * dt, opt: { ...opt }, geology: geo, H, HF, hmax, slope, wet, stream: streamSoft, moist: moistF, rock, north, soil,
    light, conShare, LN, trees, pits, windDir, region: regionKey, stats: null, genMs: 0,
    pi, pj, ox, oz, acc, predOff: preds.map((p) => [p.di, p.dj]), datum: { hmin: origin ? hmin : at.datum.hmin, hmax, twiLo, twiHi }, trimmed,
  };
  world.stats = standStats(world, ox, oz);
  world.stats.storms = stats.storms;
  world.genMs = Date.now() - t0;
  await progress('Planting', 0.97);
  return world;
}

// ---------------------------------------------------------------- stand statistics
// Conventions follow forest inventory practice: "trees" are live stems with dbh >= 10 cm,
// coarse woody debris (CWD) is dead wood >= 10 cm diameter. Volumes use a 0.5 form factor (tapered cone-ish).
export function standStats(world, ox = 0, oz = 0) {
  const areaHa = (WORLD * WORLD) / 1e4;
  const s = { areaHa, stems: 0, saplings: 0, ba: 0, snags: 0, logs: 0, logVol: 0, snagVol: 0, uprooted: 0, bySpeciesBA: SPECIES.map(() => 0) };
  const dbhBins = new Array(20).fill(0); // 5 cm bins, live stems >= 5 cm
  const pts = [];
  for (const t of world.trees) {
    const r = t.d / 200;
    if (t.st === 0) {
      if (t.d >= 10) { s.stems++; s.ba += Math.PI * r * r; s.bySpeciesBA[t.sp] += Math.PI * r * r; pts.push(t); }
      else s.saplings++;
      if (t.d >= 5) dbhBins[Math.min(19, Math.floor(t.d / 5))]++;
    } else if (t.st === 1 && t.d >= 10) { s.snags++; s.snagVol += 0.5 * Math.PI * r * r * t.sh; }
    else if (t.st === 2 && t.d >= 10) {
      s.logs++; if (t.up) s.uprooted++;
      const T = (15 + 1.3 * t.d) * SPECIES[t.sp].decay, shrink = 1 - 0.5 * (t.t / T); // decayed wood slumps
      s.logVol += 0.5 * Math.PI * r * r * t.len * shrink;
    }
  }
  for (const k of ['stems', 'saplings', 'ba', 'snags', 'logs', 'logVol', 'snagVol', 'uprooted']) s[k] /= areaHa;
  s.bySpeciesBA = s.bySpeciesBA.map((v) => v / areaHa);
  s.dbhBins = dbhBins.map((v) => v / areaHa);
  // pair correlation function g(r) of live stems >= 10 cm, periodic minimum-image distances
  const dr = 1, rmax = 25, nb = rmax / dr, cnt = new Float64Array(nb);
  const lam = pts.length / (WORLD * WORLD);
  const GC = 25, NG = Math.ceil(WORLD / GC), grid = Array.from({ length: NG * NG }, () => []);
  for (const p of pts) grid[clamp(Math.floor((p.z - oz + HALF) / GC), 0, NG - 1) * NG + clamp(Math.floor((p.x - ox + HALF) / GC), 0, NG - 1)].push(p);
  for (let cj = 0; cj < NG; cj++) for (let ci = 0; ci < NG; ci++) for (const p of grid[cj * NG + ci]) {
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      for (const q of grid[((cj + dj + NG) % NG) * NG + ((ci + di + NG) % NG)]) {
        if (q === p) continue;
        let dx = q.x - p.x, dz = q.z - p.z;
        if (dx > HALF) dx -= WORLD; else if (dx < -HALF) dx += WORLD;
        if (dz > HALF) dz -= WORLD; else if (dz < -HALF) dz += WORLD;
        const d = Math.hypot(dx, dz); if (d < rmax) cnt[(d / dr) | 0]++;
      }
    }
  }
  s.gr = Array.from(cnt, (c, b) => (pts.length ? c / (pts.length * lam * Math.PI * (((b + 1) * dr) ** 2 - (b * dr) ** 2)) : 0));
  s.grDr = dr;
  return s;
}
