// Distant objects as cards baked from where you stand (docs/cards.md).
//
// Every object the tile batches draw (a tree, a snag, a log piece, a stump, a rock, a root plate) has a record: its
// bounding box and the parts that draw it (geometry, material, instance data). Between the mesh ring and CARD_R it is
// drawn as a card: a picture of that one object taken from the eye where it was baked, lit by the same lights and
// shadow map, with each texel's depth kept so cards cut the ground and each other where the object would. A card stays
// fixed in its plane in the world; when its error on your screen passes ε pixels (parallax from moving, or the wrong
// resolution for its distance now), it is baked again. Nothing here knows what kind of object a record is.
//
// No three.js import: the game passes its THREE in, so the bundle and the module page share one copy.
export function createCards(THREE, renderer, env) {
  // env: { lights: [Object3D], ring: {value: Vector3(x, z, R)}, gpuMem?, quality: 'high' | 'low' }
  const S = { fade: true, eps: 3, budgetMs: 2, cardR: 120, on: true }; // ε: the error a card may reach before it is baked again, in screen pixels; per frame, CPU time submitting bakes; beyond cardR the far representation draws
  function quality(q) { // k: texels per screen pixel, per axis; a cap on bakes a frame; the largest card side; 2048² pages (16 MB each)
    Object.assign(S, { k: 1, maxBakes: q === 'high' ? 12 : 8, maxTex: 1024, maxPages: 40 }); // one texel per screen pixel at every quality; up to 640 MB of cards, in 16 MB pages made as needed (a phone, Mali-G715, ran out near 2.5–3 GB in all)
  }
  quality(env.quality);
  const PAGE = 2048, CAP = 2048; // page side; card instances per page
  const stats = { bakes: 0, bakeMs: 0, frameBakes: 0, queued: 0, stale: 0, inView: 0, cards: 0, active: 0, records: 0, evicted: 0, failed: 0, maxErr: 0, bakesPerSec: 0 };
  let frame = 0, secT = 0, secBakes = 0, fullAt = -1e9;

  // ---------------------------------------------------------------- records, kept in 16 m cells
  const cells = new Map(), CELL = 16, ck = (x, z) => Math.floor(x / CELL) * 65536 + Math.floor(z / CELL);
  let nextId = 1;
  const _v = new THREE.Vector3(), _b = new THREE.Box3(), _m = new THREE.Matrix4();
  // rec: { parts: [{ geo, mat, m (16 numbers), col [r, g, b] (linear), bend?, wob? }], far: [{ mesh, i }] | () => [...],
  //        dyn?: () => bool (it moves or changed: drawn as a mesh from then on) }
  function add(rec) {
    const box = new THREE.Box3();
    for (const p of rec.parts) {
      if (!p.geo.boundingBox) p.geo.computeBoundingBox();
      _b.copy(p.geo.boundingBox); _m.fromArray(p.m); _b.applyMatrix4(_m);
      if (p.bend || p.wob) { const B = p.bend || [0, 0, 0, 0], pad = Math.hypot(B[0], B[1]) + Math.hypot(B[2], B[3]) + Math.abs(p.wob?.[0] || 0); _b.expandByScalar(pad); } // (a bent stem leans out of its rest box: the bend is in metres)
      box.union(_b);
    }
    rec.id = nextId++; rec.box = box; rec.c = box.getCenter(new THREE.Vector3()); rec.R = Math.max(0.05, box.getSize(_v).length() / 2);
    rec.at ||= [rec.c.x, rec.c.z]; // (where the mesh ring tests it: a tree by its base, as its grown mesh is)
    rec.card = null; rec.shown = false; rec.key = ck(rec.c.x, rec.c.z);
    let a = cells.get(rec.key); if (!a) cells.set(rec.key, (a = [])); a.push(rec); stats.records++;
    activeAt.x = Infinity; // (the active list is rebuilt)
    return rec;
  }
  function remove(rec) {
    const a = cells.get(rec.key); if (a) { const i = a.indexOf(rec); if (i >= 0) { a.splice(i, 1); stats.records--; } if (!a.length) cells.delete(rec.key); }
    release(rec); setShown(rec, false); rec.gone = true; activeAt.x = Infinity;
  }
  const farOf = (rec) => (typeof rec.far === 'function' ? rec.far() : rec.far) || [];
  // the far representation is hidden by a negative instance colour (its colour material collapses such instances; its
  // shadow pass reads no colour, so the far version still casts the object's shadow)
  const dirty = new Set();
  function flushDirty() { for (const C of dirty) { if (C.updateRanges.length >= 64) C.clearUpdateRanges(); C.needsUpdate = true; } dirty.clear(); }
  function setShown(rec, on) {
    if (rec.shown === on) return; rec.shown = on;
    for (const I of farOf(rec)) {
      const C = I.mesh.instanceColor; if (!C) continue; const A = C.array, j = I.i * 3;
      if (on) { if (A[j] >= 0) { I.saved = [A[j], A[j + 1], A[j + 2]]; A[j] = -1; } } else if (A[j] < 0) { const s = I.saved || [1, 1, 1]; A[j] = s[0]; A[j + 1] = s[1]; A[j + 2] = s[2]; }
      if (C.updateRanges.length < 64) C.addUpdateRange(j, 3); dirty.add(C); // (only what changed is uploaded; past 64 changes, the whole buffer)
    }
  }

  // ---------------------------------------------------------------- the pool: 2048² pages, shelves by power-of-two height
  const pages = [];
  function newPage() {
    const rt = new THREE.WebGLRenderTarget(PAGE, PAGE, { depthBuffer: false, generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    const pc = renderer.getClearColor(new THREE.Color()), pa = renderer.getClearAlpha(), pr = renderer.getRenderTarget();
    renderer.setClearColor(0x000000, 0); renderer.setRenderTarget(rt); renderer.clear(true, false, false); renderer.setRenderTarget(pr); renderer.setClearColor(pc, pa);
    const pg = { rt, cols: [{ shelves: [], rows: [], top: 0 }, { shelves: [], rows: [], top: 0 }], n: 0, free: [], used: 0, mesh: null, attrs: null, recs: [], index: pages.length };
    pg.mesh = cardMesh(pg); pages.push(pg); env.onPage?.(pg.mesh); env.onPage?.(pg.blend);
    return pg;
  }
  const H_CLASSES = [16, 24, 32, 48, 64, 96, 128, 192, 256, 384, 512, 768, 1024], hClass = (h) => H_CLASSES.find((c) => c >= h) || 1024; // (steps of 1.5: less height wasted per shelf than doubling)
  // A page is two columns, each rows of shelves; a shelf holds cards of one height class side by side. A shelf that
  // empties gives its rows back (merged with free neighbours, and with the unused top of its column), so tall shelves can
  // be made again. (Columns: a lightly used height class wastes half as much as across the whole page.)
  const COLW = PAGE / 2;
  function allocCol(pg, c, w, h) {
    const H = hClass(h), col = pg.cols[c], x0 = c * COLW;
    const take = (sh, k) => { const g = sh.gaps[k], x = g[0]; g[0] += w; if (g[0] >= g[1]) sh.gaps.splice(k, 1); return { pg, col, sh, x: x0 + x, y: sh.y, w, h }; };
    for (const sh of col.shelves) if (sh.h === H) for (let k = 0; k < sh.gaps.length; k++) if (sh.gaps[k][1] - sh.gaps[k][0] >= w) return take(sh, k);
    const R = col.rows;
    for (let k = 0; k < R.length; k++) if (R[k][1] - R[k][0] >= H) { const sh = { y: R[k][0], h: H, gaps: [[0, COLW]] }; R[k][0] += H; if (R[k][0] >= R[k][1]) R.splice(k, 1); col.shelves.push(sh); return take(sh, 0); }
    if (col.top + H <= PAGE) { const sh = { y: col.top, h: H, gaps: [[0, COLW]] }; col.top += H; col.shelves.push(sh); return take(sh, 0); }
    let best = null, bk = -1; // room on a taller shelf (a little height wasted, rather than no card)
    for (const sh of col.shelves) if (sh.h > H && sh.h <= 2 * H && (!best || sh.h < best.h)) for (let k = 0; k < sh.gaps.length; k++) if (sh.gaps[k][1] - sh.gaps[k][0] >= w) { best = sh; bk = k; break; }
    return best ? take(best, bk) : null;
  }
  function allocIn(pg, w, h) {
    if (w > COLW) return null;
    const order = pg.cols[0].top <= pg.cols[1].top ? [0, 1] : [1, 0];
    for (const pass of [0, 1]) for (const c of order) { // first a shelf already open for its class, then any room
      const col = pg.cols[c], H = hClass(h);
      if (pass === 0 && !col.shelves.some((sh) => sh.h === H && sh.gaps.some((g) => g[1] - g[0] >= w))) continue;
      const s = allocCol(pg, c, w, h); if (s) return s;
    }
    return null;
  }
  function freeSlot(s) {
    const sh = s.sh, g = sh.gaps, x = s.x - (s.pg.cols.indexOf(s.col)) * COLW; g.push([x, x + s.w]); g.sort((a, b) => a[0] - b[0]);
    for (let k = g.length - 1; k > 0; k--) if (g[k - 1][1] >= g[k][0]) { g[k - 1][1] = Math.max(g[k - 1][1], g[k][1]); g.splice(k, 1); }
    if (g.length === 1 && g[0][0] === 0 && g[0][1] === COLW) { // empty: its rows go back
      const col = s.col; col.shelves.splice(col.shelves.indexOf(sh), 1);
      const R = col.rows; R.push([sh.y, sh.y + sh.h]); R.sort((a, b) => a[0] - b[0]);
      for (let k = R.length - 1; k > 0; k--) if (R[k - 1][1] >= R[k][0]) { R[k - 1][1] = Math.max(R[k - 1][1], R[k][1]); R.splice(k, 1); }
      if (R.length && R[R.length - 1][1] >= col.top) { col.top = R[R.length - 1][0]; R.pop(); }
    }
  }
  function alloc(w, h) {
    for (const pg of pages) { if (pg.n >= CAP && !pg.free.length) continue; const s = allocIn(pg, w, h); if (s) return s; }
    if (pages.length < S.maxPages) return allocIn(newPage(), w, h);
    return null;
  }
  function instIndex(pg) { if (pg.free.length) return pg.free.pop(); return pg.n++; }
  function release(rec) {
    const c = rec.card; if (!c) return; rec.card = null; stats.cards--;
    c.slot.sh.recs?.delete(rec); freeSlot(c.slot); const pg = c.slot.pg; pg.recs[c.inst] = null; pg.attrs.aT.array[c.inst * 4 + 2] = 0; pg.attrs.aT.needsUpdate = true; pg.free.push(c.inst); pg.used -= c.slot.w * c.slot.h;
  }
  function evictFor(w, h, keep, dReq = Infinity) { // room for a card in view: first a whole shelf of cards out of view (its rows can then
    // hold a shelf of any lower class), the lowest such shelf; then single cards out of view longest
    const H = hClass(h); let best = null;
    for (const pg of pages) for (const col of pg.cols) for (const sh of col.shelves) {
      if (sh.h < H || (best && sh.h >= best.h)) continue;
      let ok = true; for (const r of sh.recs || []) if (r === keep || !r.card || frame - r.card.seen <= 30) { ok = false; break; }
      if (ok) best = sh;
    }
    if (best) { for (const r of [...(best.recs || [])]) { release(r); setShown(r, false); stats.evicted++; } const s = alloc(w, h); if (s) return s; }
    const cand = [];
    for (const r of active) if (r.card && r !== keep && frame - r.card.seen > 30) cand.push(r);
    cand.sort((a, b) => a.card.seen - b.card.seen);
    for (const r of cand) { release(r); setShown(r, false); stats.evicted++; const s = alloc(w, h); if (s) return s; }
    // then cards in view farther than this one (by a fifth, so two at about the same distance do not trade places),
    // farthest first: those objects go back to their far version. Nearer cards always win.
    const far = []; for (const r of active) if (r.card && r !== keep && r.card.D > dReq * 1.2) far.push(r);
    far.sort((a, b) => b.card.D - a.card.D);
    for (const r of far) { release(r); setShown(r, false); stats.evicted++; stats.pushedOut = (stats.pushedOut || 0) + 1; const s = alloc(w, h); if (s) return s; }
    return null;
  }

  // ---------------------------------------------------------------- drawing cards
  const quad = new THREE.PlaneGeometry(1, 1).translate(0.5, 0.5, 0);
  const cardU = { uRing: env.ring, uTint: { value: 0 }, uNow: { value: 0 }, uFadeDur: { value: 0.4 } }; // (a crossfade lasts uFadeDur seconds)
  function cardMesh(pg) {
    const g = new THREE.InstancedBufferGeometry(); g.index = quad.index; g.setAttribute('position', quad.attributes.position); g.setAttribute('uv', quad.attributes.uv);
    const A = {}; for (const k of ['aE', 'aO', 'aR', 'aU', 'aS', 'aT', 'aK']) { A[k] = new THREE.InstancedBufferAttribute(new Float32Array(CAP * 4), 4); A[k].setUsage(THREE.DynamicDrawUsage); g.setAttribute(k, A[k]); }
    g.instanceCount = 0; pg.attrs = A;
    const m = new THREE.ShaderMaterial({
      uniforms: THREE.UniformsUtils.merge([THREE.UniformsLib.fog]), fog: true,
      vertexShader: `
        attribute vec4 aE, aO, aR, aU, aS, aT, aK; uniform vec3 uRing; uniform float uNow, uFadeDur; flat out vec4 vK; out float vAlpha;
        varying vec3 vQ; varying vec2 vTex; flat out vec4 vE; flat out vec4 vO; flat out vec4 vT;
        #include <fog_pars_vertex>
        void main() {
          // between bakes the card turns about the object's centre to face you (the rotation taking the bake's line of sight
          // to yours), with the eye it was baked from turned alongside, so the depth of each texel stays along its own ray
          vec3 C = aO.xyz, f0 = normalize(C - aE.xyz), f1 = normalize(C - cameraPosition), v = cross(f0, f1); float cs = dot(f0, f1);
          mat3 K = mat3(0.0, v.z, -v.y, -v.z, 0.0, v.x, v.y, -v.x, 0.0), Rm = cs > -0.9 ? mat3(1.0) + K + K * K / (1.0 + cs) : mat3(1.0);
          vec3 Q = C + Rm * (aR.xyz * (aR.w + uv.x * aS.x) + aU.xyz * (aU.w + uv.y * aS.y));
          vQ = Q; vTex = aT.xy + uv * aT.zw; vE = vec4(C + Rm * (aE.xyz - C), aE.w); vO = aO; vT = aT; vK = aK;
          vec4 mvPosition = viewMatrix * vec4(Q, 1.0); gl_Position = projectionMatrix * mvPosition;
          // crossfades (aK.y: when it began, seconds; aK.z: 1 coming in, 2 going out). A card coming in (its object leaving the
          // mesh ring, or a fresh bake) is blended over what it replaces, which still draws; one going out is blended over
          // what replaces it (also inside the ring, over the mesh)
          float ft = clamp((uNow - aK.y) / uFadeDur, 0.0, 1.0); bool fading = aK.z > 0.5 && ft < 1.0;
          vAlpha = aK.z > 1.5 ? 1.0 - ft : ft;
          bool hidden = aT.z <= 0.0 || (distance(aS.zw, uRing.xy) < uRing.z && !(fading && aK.z > 1.5)) || (aK.z > 1.5 && !fading);
          #ifdef BLEND
          if (!fading) hidden = true;
          #else
          if (fading) hidden = true;
          #endif
          if (hidden) gl_Position = vec4(0.0, 0.0, -2.0, 1.0); // a free slot, the object is a mesh now, faded out, or drawn by the other pass
          #include <fog_vertex>
        }`,
      fragmentShader: `
        uniform sampler2D uPage; uniform float uTint; uniform mat4 projectionMatrix; flat in vec4 vK; in float vAlpha; varying vec3 vQ; varying vec2 vTex; flat in vec4 vE; flat in vec4 vO; flat in vec4 vT;
        #include <fog_pars_fragment>
        void main() {
          // bilinear over the four nearest texels, each weighted by how much of it the object covers (so edges keep their
          // colour and depth, not the background's); the card's own rectangle only. A texel's alpha holds its coverage (in
          // eighths) and its depth (31 steps): 0 is empty.
          vec2 p = vTex - 0.5, f = fract(p); ivec2 i0 = ivec2(floor(p)), lo = ivec2(vT.xy), hi = ivec2(vT.xy + vT.zw) - 1;
          vec3 col = vec3(0.0); float cov = 0.0, dep = 0.0, cmax = 0.0;
          for (int k = 0; k < 4; k++) {
            ivec2 o = ivec2(k & 1, k >> 1); vec4 s = texelFetch(uPage, clamp(i0 + o, lo, hi), 0);
            float w = (o.x == 1 ? f.x : 1.0 - f.x) * (o.y == 1 ? f.y : 1.0 - f.y);
            int a8 = int(s.a * 255.0 + 0.5); if (a8 == 0) continue;
            float c = float((a8 >> 5) + 1) / 8.0, wc = w * c; cmax = max(cmax, c);
            col += wc * s.rgb; cov += wc; dep += wc * (float((a8 & 31) - 1) / 15.0 - 1.0);
          }
          // an edge (any of the four texels at least half covered) is cut at half coverage: clean, like the mesh's. Only where
          // every texel is mostly empty (sparse twigs and leaves, finer than the texels) does each keep its share of
          // pixels, chosen by a pattern fixed to the card
          float th = 0.5;
          if (cmax < 0.5) { uvec2 q = uvec2(floor(vTex * 4.0)); uint h = q.x * 1664525u ^ q.y * 22695477u; h ^= h >> 13; h *= 0x5bd1e995u; h ^= h >> 15; th = (float(h & 0xffffu) + 0.5) / 65536.0; }
          if (cov < th || cov <= 0.0) discard;
          vec4 acc = vec4(col / cov, 0.0);
          float dz = dep / cov * vE.w; // how far behind (+) or in front of the card plane, along the bake axis
          vec3 P = vE.xyz + (vQ - vE.xyz) * (1.0 + dz / vO.w); // the baked surface point, on the ray it was seen along
          #ifdef BLEND
          vec3 Pd = P + normalize(cameraPosition - P) * 0.3; // (a blended card sits a little in front of what it fades over, so it is not lost behind it)
          #else
          vec3 Pd = P;
          #endif
          vec4 cp = projectionMatrix * viewMatrix * vec4(Pd, 1.0); gl_FragDepth = clamp(cp.z / cp.w * 0.5 + 0.5, 0.0, 1.0);
          gl_FragColor = vec4(pow(acc.rgb, vec3(2.2)) * 3.0, 1.0);
          if (uTint > 0.5) gl_FragColor.rgb = mix(gl_FragColor.rgb, vK.x > 1.5 ? vec3(0.8, 0.05, 0.05) : vK.x > 0.5 ? vec3(0.05, 0.1, 0.9) : vec3(0.05, 0.8, 0.1), 0.45); // (debug: how it was baked)
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
          #ifdef USE_FOG
          { float fd = -(viewMatrix * vec4(P, 1.0)).z; gl_FragColor.rgb = mix(gl_FragColor.rgb, fogColor, 1.0 - exp(-fogDensity * fogDensity * fd * fd)); }
          #endif
          #ifdef BLEND
          gl_FragColor.a = vAlpha;
          #endif
        }`,
    });
    m.uniforms.uRing = cardU.uRing; m.uniforms.uPage = { value: pg.rt.texture }; m.uniforms.uTint = cardU.uTint; m.uniforms.uNow = cardU.uNow; m.uniforms.uFadeDur = cardU.uFadeDur; // (set after the merge: merging clones textures, and a clone is not the target's)
    const mesh = new THREE.Mesh(g, m); mesh.layers.enable(1); mesh.frustumCulled = false; mesh.castShadow = false; mesh.receiveShadow = false; mesh.renderOrder = 0; mesh.userData.cards = true;
    // the same instances again, for those in a crossfade: blended, after everything opaque
    const mb = m.clone(); mb.uniforms = m.uniforms; mb.defines = { BLEND: 1 }; mb.transparent = true; mb.depthWrite = false;
    pg.blend = new THREE.Mesh(g, mb); pg.blend.frustumCulled = false; pg.blend.castShadow = false; pg.blend.renderOrder = 10;
    return mesh;
  }

  // ---------------------------------------------------------------- crossfades
  const dying = []; // old cards fading out after a rebake: [page, instance, slot, until]
  function setMode(card, mode) { const A = card.slot.pg.attrs.aK; A.array[card.inst * 4 + 1] = cardU.uNow.value; A.array[card.inst * 4 + 2] = mode; A.needsUpdate = true; }
  function retire() {
    for (let i = dying.length - 1; i >= 0; i--) {
      const [pg, inst, slot, until] = dying[i]; if (cardU.uNow.value < until) continue;
      dying.splice(i, 1); freeSlot(slot); pg.attrs.aT.array[inst * 4 + 2] = 0; pg.attrs.aT.needsUpdate = true; pg.free.push(inst); pg.used -= slot.w * slot.h;
    }
  }

  // ---------------------------------------------------------------- baking
  const bakeScene = new THREE.Scene(); bakeScene.matrixWorldAutoUpdate = true;
  const downU = { uSrc: { value: null }, uM: { value: 1 }, uOrigin: { value: new THREE.Vector2() } };
  const downScene = new THREE.Scene(), downQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.ShaderMaterial({
    uniforms: downU, depthTest: false, depthWrite: false, blending: THREE.NoBlending, toneMapped: false,
    vertexShader: 'void main() { gl_Position = vec4(position.xy, 0.0, 1.0); }',
    fragmentShader: `uniform sampler2D uSrc; uniform int uM; uniform vec2 uOrigin;
      void main() {
        ivec2 o = ivec2(gl_FragCoord.xy - uOrigin) * uM; vec3 c = vec3(0.0); float d = 0.0, n = 0.0;
        for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) { if (i >= uM || j >= uM) continue; vec4 s = texelFetch(uSrc, o + ivec2(i, j), 0); if (s.a > 0.25) { c += pow(s.rgb, vec3(2.2)); d += s.a; n += 1.0; } }
        float cov = n / float(uM * uM); int c8 = int(round(cov * 8.0)); // (to the nearest eighth: rounding up thickened sparse foliage)
        if (n == 0.0 || c8 == 0) { gl_FragColor = vec4(0.0); return; }
        int c3 = clamp(c8 - 1, 0, 7), d5 = clamp(int(round(((d / n - 0.75) * 2.0 + 0.5) * 30.0)) + 1, 1, 31);
        gl_FragColor = vec4(pow(c / n, vec3(1.0 / 2.2)), float(c3 * 32 + d5) / 255.0);
      }`,
  }));
  downQuad.frustumCulled = false; downScene.add(downQuad);
  const bakeCam = new THREE.PerspectiveCamera();
  const bakeU = { uCardBake: { value: new THREE.Vector4(1, 100, 50, 10) } };
  const bakeMats = new Map(); // material -> its bake twin: the same program but for depth (and a wide range) in the output
  function bakeMat(mat) {
    let b = bakeMats.get(mat); if (b) return b;
    b = mat.clone(); const base = mat.onBeforeCompile, key = mat.customProgramCacheKey ? mat.customProgramCacheKey() : '';
    b.onBeforeCompile = (sh, r) => {
      if (base) base.call(mat, sh, r);
      sh.uniforms.uCardBake = bakeU.uCardBake;
      if (sh.uniforms.uWind) sh.uniforms.uWind = { value: 0 }; // baked at rest: a card holding one moment of the sway steps with every bake
      sh.fragmentShader = 'uniform vec4 uCardBake;\n' + sh.fragmentShader.replace('#include <dithering_fragment>', `#include <dithering_fragment>
        { float zn = gl_FragCoord.z * 2.0 - 1.0, n = uCardBake.x, fa = uCardBake.y, vz = 2.0 * n * fa / (fa + n - zn * (fa - n));
          gl_FragColor = vec4(pow(clamp(gl_FragColor.rgb / 3.0, 0.0, 1.0), vec3(1.0 / 2.2)), 0.75 + 0.25 * clamp((vz - uCardBake.z) / uCardBake.w, -1.0, 1.0)); }`);
    };
    b.customProgramCacheKey = () => `${key}|cardBake`; b.transparent = false; b.fog = false;
    bakeMats.set(mat, b); return b;
  }
  const solos = new Map(); // geometry -> single-instance mesh sharing its vertex data
  function solo(geo, mat) {
    let s = solos.get(geo);
    if (!s) {
      const g = new THREE.BufferGeometry(); for (const [k, a] of Object.entries(geo.attributes)) if (!a.isInstancedBufferAttribute) g.setAttribute(k, a);
      g.setIndex(geo.index); for (const gr of geo.groups) g.addGroup(gr.start, gr.count, gr.materialIndex); g.userData.shared = true;
      g.setAttribute('aBend', new THREE.InstancedBufferAttribute(new Float32Array(4), 4)); g.setAttribute('aWob', new THREE.InstancedBufferAttribute(new Float32Array([0, 1, 0, 1]), 4));
      s = new THREE.InstancedMesh(g, mat, 1); s.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(3), 3); s.frustumCulled = false; s.receiveShadow = true; s.castShadow = false;
      solos.set(geo, s);
    }
    s.material = bakeMat(mat); return s;
  }
  const corners = Array.from({ length: 8 }, () => new THREE.Vector3());
  let lightsHome = null;
  // (each light goes back to its old place among its parent's children: the game tells its shadow lights apart by their order)
  function lightsIn() { if (lightsHome) return; lightsHome = env.lights.map((l) => [l.parent, l.parent ? l.parent.children.indexOf(l) : -1]); for (const l of env.lights) bakeScene.add(l); }
  function lightsOut() {
    if (!lightsHome) return;
    const back = env.lights.map((l, i) => [l, ...lightsHome[i]]).filter(([, p]) => p).sort((a, b) => a[2] - b[2]);
    for (const [l, p, k] of back) { p.add(l); const c = p.children; c.splice(c.indexOf(l), 1); c.splice(Math.min(k, c.length), 0, l); }
    lightsHome = null;
  }
  const _fw = new THREE.Vector3(), _rt = new THREE.Vector3(), _up = new THREE.Vector3();
  let scratch = null;
  function bake(rec, eye, f, vis = true) { // vis: in view (only those may evict other cards)
    // the camera: at the eye, aimed at the object's centre, its frustum fitted to the object's box
    const c = rec.c; _fw.subVectors(c, eye); const Dc = _fw.length(); if (Dc < rec.R * 1.05) return false; _fw.divideScalar(Dc);
    _rt.crossVectors(_fw, Math.abs(_fw.y) > 0.99 ? _v.set(1, 0, 0) : _v.set(0, 1, 0)).normalize(); _up.crossVectors(_rt, _fw);
    const bx = rec.box; let l = Infinity, r = -Infinity, b = Infinity, t = -Infinity, zn = Infinity, zf = 0, k = 0;
    for (let i = 0; i < 8; i++) { const p = corners[k++].set(i & 1 ? bx.max.x : bx.min.x, i & 2 ? bx.max.y : bx.min.y, i & 4 ? bx.max.z : bx.min.z).sub(eye); const z = p.dot(_fw), x = p.dot(_rt) / z, y = p.dot(_up) / z; l = Math.min(l, x); r = Math.max(r, x); b = Math.min(b, y); t = Math.max(t, y); zn = Math.min(zn, z); zf = Math.max(zf, z); }
    zn = Math.max(0.05, zn * 0.98); zf *= 1.02;
    // its size: k texels per screen pixel, the largest side capped (and halved while the pool has no room)
    // its resolution is set for the near edge of its distance band (bands double: 25–50 m, 50–100 m, ...), so it holds
    // for the whole band and needs baking again for resolution only when it moves to another band
    const band = bandOf(Dc), up = Dc / bandD(band), q = qOf(rec, Math.max(r - l, t - b) * f * up, Dc);
    let w = Math.ceil((r - l) * f * up * S.k * q), h = Math.ceil((t - b) * f * up * S.k * q); const big = Math.max(w, h); if (big > S.maxTex) { w = Math.ceil(w * S.maxTex / big); h = Math.ceil(h * S.maxTex / big); }
    w = Math.max(4, Math.min(w, S.maxTex)); h = Math.max(4, Math.min(h, S.maxTex));
    let slot = null; const old = rec.card;
    const fadeOld = old && S.fade && rec.shown && vis; // (a card on screen is replaced by a crossfade: the new one is baked into a new slot)
    if (old && !fadeOld && w <= old.slot.w && h <= old.slot.h && w * h >= 0.6 * old.slot.w * old.slot.h) { slot = old.slot; w = slot.w; h = slot.h; } // the same slot, baked over
    if (!slot) {
      if (old && fadeOld) { old.slot.sh.recs?.delete(rec); old.slot.pg.recs[old.inst] = null; rec.card = null; stats.cards--; setMode(old, 2); dying.push([old.slot.pg, old.inst, old.slot, cardU.uNow.value + cardU.uFadeDur.value + 0.05]); }
      else if (old) release(rec);
      slot = alloc(w, h) || (vis ? evictFor(w, h, rec, Dc) : null); // (never smaller: no room means the far version stays)
      if (!slot) { stats.failed++; fullAt = frame; return false; }
    }
    // render the object alone into the scratch target, then copy it into its slot
    // supersampled (at least 2 × 2, more when its texels are coarser than the screen's pixels), so each texel's colour
    // is the mean of what it covers and its coverage is known
    const kd = w / Math.max(1e-6, (r - l) * f); let m = Math.max(2, Math.min(4, Math.ceil(0.999 / kd))); while (m > 1 && Math.max(w, h) * m > 2048) m--; // (always at least 2 × 2 samples a texel: a card drawn once per texel, as one baked from just past a band's edge was, shaded and edged differently from its neighbours)
    if (!scratch || scratch.width < w * m || scratch.height < h * m) { const W2 = Math.max(w * m, scratch?.width || 0, 256), H2 = Math.max(h * m, scratch?.height || 0, 256); scratch?.dispose(); scratch = new THREE.WebGLRenderTarget(W2, H2, { generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }); }
    bakeCam.position.copy(eye); bakeCam.up.copy(_up); bakeCam.lookAt(c); bakeCam.updateMatrixWorld(true);
    bakeCam.projectionMatrix.makePerspective(l * zn, r * zn, t * zn, b * zn, zn, zf); bakeCam.projectionMatrixInverse.copy(bakeCam.projectionMatrix).invert();
    bakeU.uCardBake.value.set(zn, zf, Dc, Math.max(Dc - zn, zf - Dc, 0.05));
    const meshes = [];
    for (const p of rec.parts) {
      const s = solo(p.geo, p.mat); s.instanceMatrix.array.set(p.m); s.instanceMatrix.needsUpdate = true;
      s.instanceColor.array.set(p.col); s.instanceColor.needsUpdate = true;
      const gb = s.geometry.attributes.aBend, gw = s.geometry.attributes.aWob; gb.array.set(p.bend || [0, 0, 0, 0]); gw.array.set(p.wob || [0, 1, 0, 1]); gb.needsUpdate = gw.needsUpdate = true;
      bakeScene.add(s); meshes.push(s);
    }
    scratch.scissorTest = false; scratch.viewport.set(0, 0, w * m, h * m); renderer.setRenderTarget(scratch); renderer.clear(true, true, false);
    renderer.render(bakeScene, bakeCam);
    for (const s of meshes) bakeScene.remove(s);
    // into its slot: each texel from its m × m samples (coverage, the mean colour and depth of the covered ones)
    downU.uSrc.value = scratch.texture; downU.uM.value = m; downU.uOrigin.value.set(slot.x, slot.y);
    const prt = slot.pg.rt; prt.viewport.set(slot.x, slot.y, w, h); prt.scissor.set(slot.x, slot.y, w, h); prt.scissorTest = true; renderer.setRenderTarget(prt);
    renderer.render(downScene, bakeCam); prt.scissorTest = false;
    // the card: its plane through the centre, square to the bake axis, and where it is in the pool
    const pg = slot.pg, inst = old && old.slot === slot ? old.inst : instIndex(pg), A = pg.attrs, j = inst * 4;
    A.aE.array.set([eye.x, eye.y, eye.z, Math.max(Dc - zn, zf - Dc, 0.05)], j);
    A.aO.array.set([c.x, c.y, c.z, Dc], j);
    A.aR.array.set([_rt.x, _rt.y, _rt.z, l * Dc], j); A.aU.array.set([_up.x, _up.y, _up.z, b * Dc], j);
    A.aS.array.set([(r - l) * Dc, (t - b) * Dc, rec.at[0], rec.at[1]], j);
    A.aT.array.set([slot.x, slot.y, w, h], j);
    { const ring = env.ring.value, inRing = (rec.at[0] - ring.x) ** 2 + (rec.at[1] - ring.y) ** 2 < ring.z * ring.z; // how it was baked (the debug tint): 0 a mesh in the ring, 1 within shadow range, 2 beyond
      A.aK.array.set([inRing ? 0 : Math.hypot(rec.at[0] - eye.x, rec.at[1] - eye.z) < (env.shadowR || 50) ? 1 : 2, cardU.uNow.value, 0, 0], j); }
    for (const a of Object.values(A)) a.needsUpdate = true;
    pg.mesh.geometry.instanceCount = Math.max(pg.mesh.geometry.instanceCount, inst + 1);
    if (!(old && old.slot === slot)) { pg.used += slot.w * slot.h; stats.cards++; }
    pg.recs[inst] = rec; (slot.sh.recs ||= new Set()).add(rec);
    if (S.debugBakes) { // (tests: what each bake saw: its distance, and the contrast of what it drew)
      const px = new Uint8Array(w * h * 4); renderer.readRenderTargetPixels(slot.pg.rt, slot.x, slot.y, w, h, px); let n = 0, m = 0, m2 = 0;
      for (let i = 0; i < px.length; i += 4) if (px[i + 3]) { const L = px[i] + px[i + 1] + px[i + 2]; n++; m += L; m2 += L * L; }
      (rec.hist ||= []).push({ frame, D: +Dc.toFixed(1), mean: n ? +(m / n).toFixed(1) : 0, sd: n ? +Math.sqrt(m2 / n - (m / n) ** 2).toFixed(1) : 0, why: rec._why });
    }
    rec.card = { slot, inst, band, D: Dc, e0: eye.clone(), Lb: Math.max(w, h), pxb: Math.max(r - l, t - b) * f, Db: Dc, area: (r - l) * (t - b) * Dc * Dc, seen: frame, frame };
    return true;
  }

  // ---------------------------------------------------------------- texels where they are seen
  // In a forest most of a distant object is hidden behind nearer ones (along a line of sight between 25 and 120 m there
  // are tens of crowns), so k texels per pixel of each whole object would be several times the screen's pixel count.
  // About once a second a small render of the scene with each card writing its own id says how many pixels of each card
  // are actually seen (the feedback pass of virtual texturing). A card gets k·√φ texels per pixel, φ the seen share of
  // what it covers, at least k/4; a card never measured takes the mean φ measured at its distance.
  const FB_EVERY = 60, FB_SCALE = 4, FILL0 = 0.12;
  const fb = { every: FB_EVERY, rt: null, pbo: null, sync: null, buf: null, w: 0, h: 0, at: -1e9, eye: new THREE.Vector3(), f: 1, frame: 0, ms: 0, bins: new Float32Array(16), binN: new Float32Array(16), n: 0 };
  function priorPhi(d) { const i = Math.min(15, Math.floor(d / 10)); return fb.binN[i] > 3 ? fb.bins[i] / fb.binN[i] : 0.25; } // (before any measurement: a quarter)
  const bandOf = (d) => Math.max(0, Math.floor(2 * Math.log2(Math.max(1, d) / Math.max(5, env.ring.value.z || 25)))); // bands a factor √2 deep: 25–35, 35–50, 50–71, 71–100, 100–141 m
  const bandD = (b) => Math.max(5, env.ring.value.z || 25) * Math.SQRT2 ** b;
  function qOf() { return 1; } // (every card: k texels per pixel at its band's near edge, whether or not it is partly hidden)

  const FB_LAYER = 1, fbCam = new THREE.PerspectiveCamera(); // the feedback render draws only what is on this layer: the ground, the grown plants and the cards (the main occluders), not every batch
  const idMats = new Map();
  function idMat(pg) {
    let m = idMats.get(pg); if (m) return m;
    const base = pg.mesh.material; m = base.clone(); m.uniforms = base.uniforms; m.fog = false; m.toneMapped = false;
    m.vertexShader = base.vertexShader.replace('varying vec3 vQ;', 'varying vec3 vQ; flat out int vId;').replace('vQ = Q;', 'vQ = Q; vId = gl_InstanceID;');
    m.fragmentShader = base.fragmentShader.replace('varying vec3 vQ;', 'varying vec3 vQ; flat in int vId; uniform float uPageI;')
      .replace(/gl_FragColor = vec4\(pow[\s\S]*#endif\n        \}/, `{ int r = vId & 255, g = (vId >> 8) | (int(uPageI) << 4); gl_FragColor = vec4(float(r), float(g), float((r + 3 * g + 101) & 255), 255.0) / 255.0; }
        }`);
    m.uniforms = { ...base.uniforms, uPageI: { value: pg.index } };
    idMats.set(pg, m); return m;
  }
  function feedback(camera, f) {
    const gl = renderer.getContext();
    if (fb.sync) { // the last one's pixels, once the GPU has them
      const st = gl.clientWaitSync(fb.sync, 0, 0); if (st === gl.TIMEOUT_EXPIRED) return;
      gl.deleteSync(fb.sync); fb.sync = null;
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, fb.pbo); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, fb.buf); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      readFeedback(); return;
    }
    if (frame - fb.at < FB_EVERY || !pages.length || !env.scene) return;
    const t0 = performance.now(), dw = renderer.getDrawingBufferSize(_dbs), w = Math.max(16, Math.floor(dw.x / FB_SCALE)), h = Math.max(16, Math.floor(dw.y / FB_SCALE));
    if (!fb.rt || fb.w !== w || fb.h !== h) { fb.rt?.dispose(); fb.rt = new THREE.WebGLRenderTarget(w, h, { generateMipmaps: false, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter }); fb.w = w; fb.h = h; fb.buf = new Uint8Array(w * h * 4); if (fb.pbo) gl.deleteBuffer(fb.pbo); fb.pbo = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, fb.pbo); gl.bufferData(gl.PIXEL_PACK_BUFFER, w * h * 4, gl.STREAM_READ); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); }
    const pRT = renderer.getRenderTarget(), pCol = renderer.getClearColor(new THREE.Color()), pA = renderer.getClearAlpha(), pSh = renderer.shadowMap.needsUpdate, pAuto = renderer.autoClear;
    for (const pg of pages) { pg.mat0 = pg.mesh.material; pg.mesh.material = idMat(pg); }
    renderer.shadowMap.needsUpdate = false; renderer.setClearColor(0x000000, 0); renderer.autoClear = true; renderer.setRenderTarget(fb.rt); fbCam.copy(camera); fbCam.layers.set(FB_LAYER); renderer.render(env.scene, fbCam);
    for (const pg of pages) pg.mesh.material = pg.mat0;
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, fb.pbo); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, 0); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    fb.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
    if (S.fbSync) { gl.clientWaitSync(fb.sync, gl.SYNC_FLUSH_COMMANDS_BIT, 0); gl.deleteSync(fb.sync); fb.sync = null; gl.bindBuffer(gl.PIXEL_PACK_BUFFER, fb.pbo); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, fb.buf); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); readFeedback(); } // (tests: one task runs many frames, and a fence is only seen to pass between tasks)
    renderer.setRenderTarget(pRT); renderer.setClearColor(pCol, pA); renderer.shadowMap.needsUpdate = pSh; renderer.autoClear = pAuto;
    fb.at = frame; fb.frame = frame; fb.eye.copy(camera.getWorldPosition(_v)); fb.f = f * (h / dw.y); fb.ms = performance.now() - t0; fb.n++;
  }
  function readFeedback() {
    const B = fb.buf, cnt = new Map();
    for (let i = 0; i < B.length; i += 4) {
      if (B[i + 3] !== 255) continue; const r = B[i], g = B[i + 1]; if (B[i + 2] !== ((r + 3 * g + 101) & 255)) continue;
      const key = (g >> 4) * 4096 + ((g & 15) << 8 | r); cnt.set(key, (cnt.get(key) || 0) + 1);
    }
    const bins = new Float32Array(16), binN = new Float32Array(16), f2 = fb.f * fb.f;
    for (const pg of pages) for (let i = 0; i < pg.recs.length; i++) {
      const r = pg.recs[i]; if (!r || !r.card || r.card.seen < fb.frame) continue; // (in view when it was drawn)
      const d = Math.max(1, r.c.distanceTo(fb.eye)), area = r.card.area * f2 / (d * d); if (area < 64) continue; // its rectangle on that render, pixels (too small to judge)
      const seen = (cnt.get(pg.index * 4096 + i) || 0) / area;
      r.fillMax = Math.max(r.fillMax || 0, seen);
      const phi = Math.min(1, seen / Math.max(r.fillMax, FILL0));
      r.phi = r.phi === undefined ? phi : Math.max(phi, 0.7 * r.phi); // up at once, down slowly
      const bi = Math.min(15, Math.floor(d / 10)); bins[bi] += phi; binN[bi]++;
    }
    for (let i = 0; i < 16; i++) { fb.bins[i] = 0.5 * fb.bins[i] + bins[i]; fb.binN[i] = 0.5 * fb.binN[i] + binN[i]; }
    stats.vis = Array.from({ length: 12 }, (_, i) => (fb.binN[i] > 0.5 ? +(fb.bins[i] / fb.binN[i]).toFixed(2) : null));
  }
  const _dbs = new THREE.Vector2();

  // ---------------------------------------------------------------- each frame: which cards are worst, bake them
  const activeAt = { x: Infinity, z: Infinity }; let active = [];
  const frustum = new THREE.Frustum(), _pm = new THREE.Matrix4(), _sph = new THREE.Sphere();
  const queue = [];
  // Each frame a sixth of the records in reach are looked at again (their error, whether in view, which version shows);
  // those that need a bake wait in `cand` with their priority. A change of the mesh ring updates every record's flag.
  const SLICES = 6, cand = new Map(), ringAt = new THREE.Vector3(NaN, NaN, NaN);
  let cursor = 0, acc = { stale: 0, inView: 0, maxErr: 0, reach: 0, missing: 0 };
  function look(r, eye, ring, f, R0) {
    if (r.dyn && r.dyn()) { if (r.card) release(r); setShown(r, false); cand.delete(r); return; }
    const dx = r.c.x - eye.x, dy = r.c.y - eye.y, dz = r.c.z - eye.z, d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d > R0) { if (r.card && d > R0 + 6) release(r); setShown(r, false); cand.delete(r); return; }
    _sph.center.copy(r.c); _sph.radius = r.R; const vis = frustum.intersectsSphere(_sph); r.vis = vis; if (r.card) r.card.D = d;
    if (vis) acc.inView++;
    if (r.card && vis) r.card.seen = frame;
    const inRing = (r.at[0] - ring.x) ** 2 + (r.at[1] - ring.y) ** 2 < ring.z * ring.z;
    if (inRing) { // a mesh. Within 3 m of leaving the ring (measured from you), its card is made ready, hidden: the snapshot it becomes
      setShown(r, false);
      if (Math.hypot(r.at[0] - eye.x, r.at[1] - eye.z) < ring.z - 3) { cand.delete(r); return; }
    }
    let pr = 0;
    if (!r.card && vis && !inRing) acc.missing++;
    if (!r.card) pr = vis ? (inRing ? 2e6 : 1e6) - d : usage() < 0.5 ? 1e3 - d : 0; // none yet: nearest first; out of view only while the pool is half empty
    else {
      if (!inRing) setShown(r, true);
      const s = 2 * r.R * f / Math.max(d, 1e-3), e0 = r.card.e0, ax = r.c.x - e0.x, ay = r.c.y - e0.y, az = r.c.z - e0.z, la = Math.sqrt(ax * ax + ay * ay + az * az);
      const cx = ay * dz - az * dy, cy = az * dx - ax * dz, cz = ax * dy - ay * dx, sinT = Math.sqrt(cx * cx + cy * cy + cz * cz) / (la * d), dot = (ax * dx + ay * dy + az * dz) / (la * d);
      const ep = s / 2 * Math.atan2(sinT, dot);
      // resolution: the texels its long side should have now (k per seen screen pixel, the cap) against what it has
      // resolution: into a nearer band, or seen much more than when it was baked (its share φ rose): baked again. Into a
      // farther band (10% past its edge, so a card on the edge does not flip): baked again smaller, when nothing is stale
      const band = bandOf(d), cb = r.card.band, pxB = r.card.pxb * r.card.Db / bandD(cb), want = Math.min(S.maxTex, Math.max(4, S.k * qOf(r, pxB, d) * pxB)), ratio = r.card.Lb / want;
      let e = ep / S.eps; if (band < cb || ratio < 0.7) e = Math.max(e, 1.5);
      if (vis && !inRing) { acc.reach = Math.max(acc.reach, d); if (e > 1) acc.stale++; acc.maxErr = Math.max(acc.maxErr, ep); pr = e > 1 ? e : 0; } else if (vis && e > 1) pr = e; // (out of view: left as it is until seen)
      if (!pr && vis && band > cb && d > bandD(cb + 1) * 1.1) pr = 0.5;
    }
    if (pr > 0) cand.set(r, pr); else cand.delete(r);
  }
  function update(camera, viewH) {
    frame++;
    const tu = performance.now();
    flushDirty();
    if (!S.on) { for (const pg of pages) pg.mesh.visible = pg.blend.visible = false; for (const r of active) setShown(r, false); cand.clear(); flushDirty(); return; }
    for (const pg of pages) pg.mesh.visible = pg.blend.visible = true;
    cardU.uNow.value = performance.now() / 1000; retire();
    const eye = camera.getWorldPosition(_eye), ring = env.ring.value, R0 = S.cardR;
    if (Math.hypot(eye.x - activeAt.x, eye.z - activeAt.z) > 4) { // the records within reach
      activeAt.x = eye.x; activeAt.z = eye.z; const R1 = R0 + 8, prev = active; active = [];
      for (let i = Math.floor((eye.x - R1) / CELL); i <= Math.floor((eye.x + R1) / CELL); i++) for (let j = Math.floor((eye.z - R1) / CELL); j <= Math.floor((eye.z + R1) / CELL); j++) for (const r of cells.get(i * 65536 + j) || []) active.push(r);
      const now = new Set(active); for (const r of prev) if (!now.has(r) && !r.gone) { release(r); setShown(r, false); cand.delete(r); }
      cursor = 0;
    }
    _pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse); frustum.setFromProjectionMatrix(_pm);
    const f = viewH / (camera.fov * Math.PI / 180);
    if (!ringAt.equals(ring)) { // the ring moved: every flag at once, so nothing shows twice or not at all; cards fade in over the
      // meshes of what left the ring (they are kept a moment: see the plants' ring) and out over those of what entered it
      ringAt.copy(ring);
      for (const r of active) {
        const inRing = (r.at[0] - ring.x) ** 2 + (r.at[1] - ring.y) ** 2 < ring.z * ring.z;
        if (r.card && r._inRing !== undefined && inRing !== r._inRing && S.fade) setMode(r.card, inRing ? 2 : 1);
        r._inRing = inRing; setShown(r, !!r.card && !inRing);
      }
    }
    const per = Math.ceil(active.length / SLICES);
    for (let k = 0; k < per && active.length; k++) {
      if (cursor >= active.length) { cursor = 0; Object.assign(stats, { stale: acc.stale, inView: acc.inView, maxErr: +acc.maxErr.toFixed(2), reach: Math.round(acc.reach), missing: acc.missing }); acc = { stale: 0, inView: 0, maxErr: 0, reach: 0, missing: 0 }; }
      look(active[cursor++], eye, ring, f, R0);
    }
    // the worst few
    const top = [];
    for (const [r, pr] of cand) { if (top.length < S.maxBakes) { top.push([pr, r]); top.sort((a, b) => b[0] - a[0]); } else if (pr > top[top.length - 1][0]) { top[top.length - 1] = [pr, r]; top.sort((a, b) => b[0] - a[0]); } }
    const t0 = performance.now(); let n = 0;
    if (top.length) {
      const pRT = renderer.getRenderTarget(), pAuto = renderer.autoClear, pCol = renderer.getClearColor(new THREE.Color()), pA = renderer.getClearAlpha(), pSh = renderer.shadowMap.needsUpdate, pAutoSh = renderer.shadowMap.autoUpdate;
      renderer.autoClear = false; renderer.setClearColor(0x000000, 0); renderer.shadowMap.needsUpdate = false; renderer.shadowMap.autoUpdate = false; lightsIn();
      for (const [prw, r] of top) { r._why = prw;
        if (n >= S.maxBakes || performance.now() - t0 > S.budgetMs) break;
        cand.delete(r);
        if (!r.card && fullAt === frame) continue; // (no room this frame for new cards)
        if (bake(r, eye, f, r.vis)) { n++; setShown(r, !((r.at[0] - ring.x) ** 2 + (r.at[1] - ring.y) ** 2 < ring.z * ring.z)); }
      }
      lightsOut(); renderer.setRenderTarget(pRT); renderer.autoClear = pAuto; renderer.setClearColor(pCol, pA); renderer.shadowMap.needsUpdate = pSh; renderer.shadowMap.autoUpdate = pAutoSh;
    }
    flushDirty();
    const ms = performance.now() - t0;
    Object.assign(stats, { frameBakes: n, queued: cand.size, active: active.length });
    stats.bakes += n; stats.bakeMs = 0.9 * stats.bakeMs + 0.1 * ms; stats.updMs = 0.9 * (stats.updMs || 0) + 0.1 * (performance.now() - tu); secBakes += n;
    const now = performance.now(); if (now - secT > 1000) { stats.bakesPerSec = Math.round(secBakes * 1000 / Math.max(1, now - secT)); secBakes = 0; secT = now; }
  }
  const _eye = new THREE.Vector3();

  // ---------------------------------------------------------------- measuring: the pop at the swap
  // Draws `rec` from `eye` twice into an offscreen target, once as its mesh parts and once as its card, and returns the
  // share of pixels in the union of the two silhouettes whose colour differs by more than `thr` (0–255 per channel, max).
  function popMetric(rec, camera, { thr = 24, size = 256 } = {}) {
    if (!rec.card) return null;
    const rt = new THREE.WebGLRenderTarget(size, size), cam = camera.clone(); cam.aspect = 1; cam.updateProjectionMatrix();
    // aim at the object, fitted
    const eye = camera.getWorldPosition(new THREE.Vector3()), D = eye.distanceTo(rec.c); cam.position.copy(eye); cam.lookAt(rec.c); cam.fov = 2 * Math.atan(rec.R * 1.1 / D) * 180 / Math.PI; cam.updateProjectionMatrix(); cam.updateMatrixWorld(true);
    const read = (setup) => {
      const sc = new THREE.Scene(); setup(sc); const pRT = renderer.getRenderTarget(), pc = renderer.getClearColor(new THREE.Color()), pa = renderer.getClearAlpha(), pSh = renderer.shadowMap.needsUpdate;
      renderer.shadowMap.needsUpdate = false; renderer.setClearColor(0x000000, 0); renderer.setRenderTarget(rt); renderer.clear(); renderer.render(sc, cam);
      const px = new Uint8Array(size * size * 4); renderer.readRenderTargetPixels(rt, 0, 0, size, size, px); renderer.setRenderTarget(pRT); renderer.setClearColor(pc, pa); renderer.shadowMap.needsUpdate = pSh; return px;
    };
    const ringZ = env.ring.value.z; env.ring.value.z = 0;
    lightsIn();
    const A = read((sc) => { for (const p of rec.parts) { const s = solo(p.geo, p.mat); s.material = p.mat; s.instanceMatrix.array.set(p.m); s.instanceMatrix.needsUpdate = true; s.instanceColor.array.set(p.col); s.instanceColor.needsUpdate = true; s.geometry.attributes.aBend.array.set(p.bend || [0, 0, 0, 0]); s.geometry.attributes.aWob.array.set(p.wob || [0, 1, 0, 1]); s.geometry.attributes.aBend.needsUpdate = s.geometry.attributes.aWob.needsUpdate = true; sc.add(s.clone()); } });
    const pg = rec.card.slot.pg, only = pg.mesh.clone(); only.geometry = pg.mesh.geometry.clone(); for (const k of ['aT']) { const a = only.geometry.attributes[k].clone(); a.array = a.array.slice(); for (let i = 0; i < a.count; i++) if (i !== rec.card.inst) a.array[i * 4 + 2] = 0; only.geometry.setAttribute(k, a); }
    const B = read((sc) => sc.add(only));
    lightsOut(); env.ring.value.z = ringZ; rt.dispose(); only.geometry.dispose();
    let uni = 0, diff = 0, cov = 0, covB = 0;
    for (let i = 0; i < A.length; i += 4) {
      const a = A[i + 3] > 0, b = B[i + 3] > 0; if (!a && !b) continue; uni++; if (a) cov++; if (b) covB++;
      if (a !== b || Math.max(Math.abs(A[i] - B[i]), Math.abs(A[i + 1] - B[i + 1]), Math.abs(A[i + 2] - B[i + 2])) > thr) diff++;
    }
    return { pop: uni ? diff / uni : 0, meshPx: cov, cardPx: covB, A, B, size };
  }

  function usage() { let u = 0; for (const pg of pages) u += pg.used; return u / (S.maxPages * PAGE * PAGE); }
  function memory() { return pages.length * PAGE * PAGE * 4; }
  function records() { const out = []; for (const a of cells.values()) out.push(...a); return out; }
  function clear() { for (const a of cells.values()) for (const r of a) { release(r); setShown(r, false); } cells.clear(); active = []; activeAt.x = Infinity; stats.records = 0; }
  return { S, stats, tint: cardU.uTint, fb, usage, quality, add, remove, update, pages, memory, records, popMetric, clear, bakeNow: (rec, camera, viewH) => { const pRT = renderer.getRenderTarget(), pAuto = renderer.autoClear, pc = renderer.getClearColor(new THREE.Color()), pa = renderer.getClearAlpha(); renderer.autoClear = false; renderer.setClearColor(0x000000, 0); lightsIn(); const ok = bake(rec, camera.getWorldPosition(new THREE.Vector3()), viewH / (camera.fov * Math.PI / 180)); lightsOut(); renderer.setRenderTarget(pRT); renderer.autoClear = pAuto; renderer.setClearColor(pc, pa); return ok; }, get active() { return active; } };
}
