# Distant objects as cards baked from where you stand: implementation plan

Status: built (phases 0–6, first pass), on the preview branch. See "As built" at the end for what changed from this plan and the measurements.

## The problem

A tree's grown mesh replaces its card at a fixed ring. Today the card is a picture of a *library* tree, taken from fixed
directions, at a resolution set ahead of time. So at the swap its outline, angle and sharpness can all be wrong, and you
see it change. Dithering hid the swap but looked bad. Other objects (snags, logs, rocks, stumps, root plates) have their
own far representations, each with its own rules.

## The idea, in one rule

Every object is drawn one of three ways, chosen by distance from you:

| Band | Representation |
|---|---|
| 0 to the mesh distance | its meshes |
| the mesh distance to the card distance | a **card**: a picture of *this* object, taken from where you stood when it was baked |
| beyond the card distance | its far representation as today (library cards for trees, reduced meshes for the rest), until region bundles exist |

A card is good enough while its error on your screen is below ε pixels. When the error passes ε, the card is baked
again. If the card matches the mesh to within about a pixel, the swap needs no dissolve.

**What "uniform" covers.** Every *object* type goes through the same pipeline: live trees, snags, logs, stumps, rocks
and root plates. Two things don't:

- **The ground** is one continuous surface, not a set of objects, so it stays a mesh. It joins later, through region
  bundles.
- **Grass and ground cover** keep their present chain: near-field clumps, then the ground texture.

## Definitions

- **f**: the screen's pixels per radian, canvas height ÷ vertical field of view. Your phone (canvas 953 px, 68°)
  gives about 800.
- **Object**: anything with a position and a bounding sphere (centre **c**, radius **R**) that the tile batches draw.
- **Bake**: rendering one object alone, from eye position **e₀**, into a slot of the card pool.
- **Card plane**: the plane through **c** facing **e₀**. Between bakes the card stays fixed in that plane in the world.
  It does not turn to follow you, so the picture distorts exactly as a flat picture would.
- **Screen size**: for an object at distance d, **s = 2R·f/d** pixels.
- **Parallax error**: after your eye moves from **e₀** to **e**, the direction to **c** has turned by **Δθ**. Points
  of the object up to R in front of or behind the card plane are drawn off by about **e_p = (s/2)·Δθ** pixels.
  Turning your head changes nothing: only moving does.
- **Resolution error**: the ratio **ρ = s_now / s_baked**. Above 1.5 the card is blurrier than k texels per screen
  pixel allows. Below 0.5 it holds texels it no longer needs.
- **k**: texels per screen pixel, per axis: 1, ½ or ¼. A weak device uses a smaller k. Rendering at a lower resolution
  and upscaling is a separate setting that combines with this one.

## Settings, and where they come from

| Setting | Proposed default | Basis |
|---|---|---|
| ε | 1 px | Bakes are cheap on your phone (measured, below) |
| k | 1 at high quality, ½ at low | Bake time hardly depends on size (measured); memory does |
| Bake budget | 2 ms of submission per frame, plus a cap on the number of bakes | Calibrated from the bake benchmark on the device |
| Mesh distance | 25 m | Within this, wind sway and close detail matter. The grown-tree ring (32 m) moves to match. |
| Card distance | 120 m | Rebake rate grows like ln(card distance ÷ mesh distance); beyond 120 m the library cards stay |
| Pool memory | 64 MB at k = 1, 16 MB at k = ½ | Estimate below; least recently seen slots are evicted |

### Measured on your phone (Mali-G715, low quality, bake benchmark)

| Case | Time |
|---|---|
| One object bake, 32 to 512 px, 1,900 to 6,400 triangles | 0.2 to 0.5 ms |
| Target switch alone | 0.04 ms |
| 16 bakes into 16 targets / into one atlas | 0.19 / 0.29 ms each |
| A 64 m region as one picture | 25 to 50 ms (it draws about 2.5 million triangles: nearly the whole scene) |
| Graphics memory in use | 214 MB: mesh buffers 125, fallen crown cards 45, distant tree cards 24 |

### Estimates (to be replaced by measurements in phase 0)

- **Rebake rate.** Walking at 1.5 m/s, an object at distance d needs a rebake every ε·d²/(R·f·v) seconds. Summed over
  trees in view between 25 m and 120 m, at 550 trees per hectare, 3 m crowns and ε = 1 px: about 200 bakes a second,
  so about 7 a frame at 30 frames a second, about 1.4 ms. Rocks, snags and logs add to the count. Phase 0 counts them.
- **Pool memory at k = 1.** The texels in view fall off like 1/d², so the sum over the band is dominated by its near
  edge: about 45 MB for trees in view on your screen, plus slack for objects just out of view. Hence 64 MB.

## Data structures

```
ObjectRecord {
  id
  c: vec3, R                    // bounding sphere, world metres
  parts: [Part]                 // what to draw to bake it
  far: [InstanceRef]            // its instances in the tile batches (hidden while its card or mesh shows)
  card: CardRef | null
}
Part {
  geometry, material            // the same ones the tile batches use
  matrix: mat4, color: vec3     // this object's instance data
  attrs: { aBend, aWob, aImp, ... }   // per-instance attributes the material reads
  drawRange?: [start, count]    // for objects inside merged geometry (root wads)
}
InstanceRef { mesh, index }     // where to set the representation flag
CardRef {
  page, rect: [x, y, w, h]      // slot in the pool, texels
  e0: vec3, sBaked              // eye and screen size at the bake
  plane: { c, right, up }       // world-space card plane (right and up scaled to the half-extent)
  depthScale                    // metres per unit of the stored depth
  lastSeen                      // frame number, for eviction
}
CardPool {
  pages: [render target 2048×2048, RGBA8, no depth buffer, no mip levels]
  allocator: shelves by power-of-two height, 16 to 512 texels
}
```

Each object's record is built once, when its patch is installed, from the same data the tile batches already receive.
Each batch item gains an object id, and each batch gains a per-instance representation attribute **aRep**: 0 means
draw the far representation, 1 means hidden because a card or mesh shows.

## How a bake works

1. **Camera**: a perspective camera at the current eye, aimed at **c**, with its field of view fitted to the sphere.
   The slot size is k·s texels, rounded up to the allocator's size class.
2. **Scene**: the object's parts, drawn as single-instance meshes that share the batches' geometry and materials. A
   small cache of these "solo" meshes per geometry and material avoids building them each time.
3. **Same look as the mesh**: the same materials, the same lights and the same shadow map, so a tree within shadow
   range bakes with the shadows it really has. Fog is off during the bake; the card applies fog when drawn. The hide
   uniforms (ring, fade, fallen-log radius) are neutralised for the bake.
4. **Depth**: each texel's distance in front of or behind the card plane goes into alpha (0.5 to 1, as the fallen
   crown cards do now; 0 means empty), so cards hide one another and meet the ground correctly.
5. **Into the pool**: render into a small scratch target that has a depth buffer, then copy into the slot, as the
   atlases do now. No mip levels: cards are drawn at about one texel per pixel.

## How cards are drawn

One instanced mesh of quads per pool page. Per instance: the card plane (centre, right, up), the slot rectangle and the
depth scale. The fragment shader samples the slot, discards empty texels, writes per-pixel depth (as the fallen crown
cards do) and applies fog. The material is lit like the bake, so the card's colour is used as it is.

## The scheduler (each frame)

1. **Re-estimate errors** for a quarter of the objects in the card band each frame (round robin): e_p, ρ, and whether
   the sphere is in view.
2. **Queue**: in-view objects with e_p > ε or ρ outside [0.5, 1.5], ordered by e_p/ε. Objects entering the band with
   no card come first.
3. **Bake** from the head of the queue until the budget is spent. A slot is evicted only if it hasn't been seen for a
   few seconds.
4. **Flags**: when an object gets its first card, set aRep = 1 on its far instances. When it leaves the band, set
   aRep = 0 and free the slot.

Out-of-view objects keep their old card. If they come into view stale, they are near the head of the queue, and the
stale card shows until the rebake: off by more than ε, never missing.

## Representation switching

- **Mesh to card**: the existing ring mechanism. Objects within the ring of the last refresh point draw as meshes, and
  the card shader hides cards inside that ring. For trees that is the grown plant ring. For other types, phase 5
  extends the ring to all object types, so "mesh" means the same thing for everyone.
- **Card to far**: aRep per instance. A far representation shows until its object has a card.
- **No dithering**: it is removed. The hard swap is judged by the pop metric (phase 0).

## Phases

| Phase | Work | Done when |
|---|---|---|
| 0. Measure | Pop metric: render one object as its mesh and as its card from the same eye, and report the share of pixels in its box that differ by more than a threshold. Count objects per band by type. | Baseline numbers for the current library cards; object counts |
| 1. Object records | ObjectRecord built at install for every batch type; object ids on batch items; aRep attribute in every far material | Debug view draws any object alone, from its record, identical to its batch instance |
| 2. Bake and pool | Solo meshes, bake camera, depth in alpha, scratch-then-copy, shelf allocator, eviction | Bake a chosen object on demand and show its slot |
| 3. Card drawing | Instanced card quads, per-pixel depth, fog | A card drawn in place of an object, frozen in its plane, from a few viewpoints |
| 4. Scheduler | Error estimates, queue, budget, flags | Walking keeps every in-view card within ε; panel shows bakes a second and stale cards |
| 5. Switch over | Trees first (where the pop shows), then the other types through the same path; ring for all object types; remove dithering and the fallen-crown library | Pop metric at the mesh swap below target (proposed: under 2% of pixels in the object's box); no type-specific code in the card path |
| 6. Settings and panel | ε, k, budget and band in the performance panel; pool memory in the memory readout | Defaults chosen from your phone's numbers |

Each phase is committed separately and checked under three.js 0.160, the version the page loads.

## Measurements to report at each step

- **Pop metric** at the mesh swap, before and after.
- **Frame time** standing and walking, with the current benchmark.
- **Bakes a second** and **stale cards** while walking.
- **Graphics memory** by category. The two library atlases (69 MB on your phone) should mostly go, offset by the pool.

## Risks and open questions

- **Bake rate with all object types.** Rocks and logs may outnumber trees in the band. If the rate is too high, raise ε
  for small objects: their error grows more slowly anyway, since e_p ∝ R.
- **Per-pixel depth costs early depth rejection.** Writing depth from the shader stops the graphics card skipping
  hidden pixels early. The fallen crown cards already do it; phase 3 measures it for hundreds of cards.
- **Wind** sways the mesh but not the card. At 25 m a tall tree's sway is a few pixels, which may show at the swap.
  A fallback is to apply the same sway to the card quad.
- **Shadows** baked in are those at bake time. The sun doesn't move, so only falling objects change them.
- **Moving objects** (logs simulated by physics, falling pieces) stay meshes. Their records are marked dynamic.
- **Region bundles** (ground and far tiles as one picture) need the scene organised by region first, because a region
  bake currently draws nearly everything. They are a later step, not part of this plan.

## As built (first pass)

Code: `src/cards.js` (the whole pipeline; it knows nothing about object types) and its hooks in `src/game.js`
(`cardRecs`, `repPatch`, `cards.update` each frame). Every tile batch item with a ref becomes a record: live trees
(parts: their own grown plant), snags, stumps, log pieces, outcrops, root plates. Not yet: root wads (merged
geometry) and fallen crowns' branches (their meshes reach 100 m and the old crown cards remain beyond).

What changed from the plan:

- **Hiding the far version** uses a negative instance colour, not a new attribute. The colour pass collapses the
  instance, while the shadow pass reads no colour, so objects in the card band keep their shadows.
- **Texels where they are seen.** Measured in the first test view (seed 1): k = 1 for every object in the band would
  need about 745 MB at an 800 × 500 canvas. Along a line of sight from 25 to 120 m there are tens of crowns. A feedback
  pass (a 1/16-size render with each card writing its id, read back asynchronously about once a second) measures the
  seen share φ of each card. A card gets k·√φ texels per pixel, at least k/4. Full k applies within 10 m of the mesh
  ring and for anything under 48 px. Measured seen share: about 20% at 20–30 m, 6–10% at 30–50 m, 1–3% beyond. The whole
  band in every direction (about 3,300 objects) then used about 12 MB of texels.
- **Coverage per texel.** Bakes coarser than the screen are rendered at up to 4× and reduced. Each texel keeps its
  coverage in eighths, plus its depth in 31 steps, in alpha. A partly covered texel keeps that share of its pixels,
  chosen by a pattern fixed to the card, so it moves with the object rather than with the screen.
- **Mesh ring 25 m**, and the dithered crossfade is removed.

Measured (headless software renderer, so timings are not meaningful; images and coverage are):

- **Whole frame against a reference** (every tree and full mesh out to 120 m), share of pixels differing by more than
  24/255: old far versions 2.6%, cards 1.6%.
- **Single objects at 26–31 m**, card against mesh from the same eye at their real screen size: covered pixels agree
  to within 0–5%. 18–34% of silhouette pixels differ in colour by more than 24/255; that is individual leaves landing
  on different pixels.
- **The frame-level swap test** (ring 25 m against 35 m) changes the same hazy regions for old and new alike, so it is
  confounded by the test itself. It is not yet a valid pop measure.

Open: timings on a phone (bake CPU per frame, feedback cost), wind (the card holds the sway of its bake), cards for
fallen crowns and root wads, region bundles beyond 120 m.
