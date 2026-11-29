# Physics v2: one structural model, queried per contact

This replaces the per-branch modal model (`src/modal.js`, docs/physics.md "Modal plants"), the label-specific
break rules and the rigid-body worker, step by step. Status: **steps 1–3 done; step 4 wired into the game** (it replaces `modal.js`, now removed), not yet tried on a
real device. See "Step 4, second part" for what is and is not in.

## Why the model in physics.md is replaced

What the current code does (read from `src/modal.js` and the contact code in `src/game.js`):
- **Springy joints.** Each segment has its own hinge at its base (the "local bend", springing back over 0.3 s), and a
  branch that gave way becomes a hinge at 1 % stiffness. These are pivots at joints.
- **Children ride rigidly.** A child branch is turned by its parent's rotation and pulls on the parent only as a static
  spring force. The parent's motion does not shake the child.
- **One transverse mode per branch.** No twisting.
- **Frequencies clamped** to 0.35–8 Hz, independently of stiffness and mass.
- **Contact by displacement.** A segment is pushed out of the body as far as the overlap; anything that gives under
  200 N goes as far as the body is inside it, with each segment turned up to 1.5 rad.
- **Supports only at the base of a chain.** Ground or another tree touching it along its length is not a constraint.
- **Labels in the engine.** Trees, logs, plants and roots each have their own activation and break routines.

Conjecture, not tested: rigid carrying with one mode per stem makes a shrub sway as a stack of stiff lollipops about
its base (the "bobble head"); contact by displacement gives the dramatic leans; base-only supports let a half-buried
log bend. In real trees branch sway damps the trunk (branches act as many small tuned dampers; Spatz, James and
others in tree biomechanics), which only a coupled whole-tree model shows.

## The design

### 1. One graph; labels only at generation
- A **node** is a point; an **edge** (an element) is a segment between two nodes, welded at both ends.
- An edge carries numbers only: length, radius, material (stiffness in bending and twisting, density, strength,
  dryness, decay), the leaf mass and drag it carries, and supports.
- Species and organ (root, trunk, twig, leaf) set those numbers when the world is generated. After that the engine
  reads numbers. Reducing the model (for instance lumping very thin edges into the mass of their parent) is decided
  by physical thresholds, not by labels.
- **Supports**, all of one kind of thing:
  - a node welded into the soil (clamped);
  - an edge's buried length resting on soil: distributed springs along it (a Winkler foundation, the standard
    structural model of a beam on soil, after Winkler 1867);
  - a node resting on a rock, the ground or another trunk (a spring, and later a one-sided contact with friction).

  So a root arching out of the soil is a beam held at both ends (nearly rigid at walking forces), a half-buried log
  doesn't bend, and a lodged tree is one structure with the tree it rests on.

### 2. Frame analysis with welded joints
- Each structure is a 3D frame of Euler–Bernoulli beam elements. Each node has 6 degrees of freedom (DOF):
  3 displacements and 3 rotations. Joints are welds: every bend is beam bending, and twisting comes with it.
- Gravity's geometric stiffness (a top-heavy upright stem is softened, a hanging one stiffened) is planned for step 2.
- **Why it is cheap:** a branching graph's stiffness matrix has the graph's own sparsity. Eliminating nodes from the
  tips toward the root creates no fill, so a factorization or a solve is linear in the number of nodes. Supports to the
  ground add only to a node's own block; tree-to-tree contacts (step 5) add a little fill.
- Consequence: "precomputing the response" is mostly factorizing once when a structure comes near. A contact is then
  answered exactly, not looked up in a table.

### 3. One query per contact
Input: a point, a direction, the body part, and the most force that part would use. Output, from one static solve:

| Outcome | Test |
|---|---|
| **Doesn't move** | Displacement at that force is under about 1 cm. The body takes the contact; no physics runs. |
| **Bends** | It moves, and every element stays below its strength. |
| **Breaks (clean)** | Some element's bending, twisting or crotch stress beats its strength below that force. The weakest point is where it breaks, often not where it was touched. |
| **Breaks and dangles** | As above, but green wood: the failed weld becomes a weak hinge with friction, and gravity makes the hanging part a pendulum. Joints exist only where wood has failed. |
| **Rolls, slides or tips** | The structure has no welded support (the solver reports it as a mechanism), or the push beats friction or tipping at its resting supports. It becomes a rigid body. |

Where breaks happen:
- stress is evaluated along each element, so breaks can be mid-span;
- a seeded spread of strength per edge, so similar pushes break in different places;
- a separate crotch strength for a fork forced open: a clean break at the fork, a stub (the weakest point just past
  it), or a tear-out taking a length of the parent;
- a dry piece keeps breaking while still loaded, so a twig crumbles in the hand.

### 4. Motion: modes of the whole structure
- The lowest 10–20 modes of each structure (subspace iteration with the same factorization). Twig, bough and trunk
  move together with proper lag and whip.
- A contact force excites the modes by where it acts and its direction; each mode keeps the exact damped-oscillator
  update the current code already has.
- A few modes make the local response at a contact too stiff. The standard remedy in structural dynamics is residual
  flexibility: add back the compliance of the dropped modes, taken from the static solve.
- The pose is drawn by composing each node's rotation from the root outward, so segments keep their length.
- Known weak spot (conjecture): very large folds are beyond a linear model. Rotations are bounded and the body yields.

### 5. The player relates to things by how they respond
- The body is constrained by every edge: an edge either bends out of the way or stops the body. Edges may pass through
  each other.
- Tolerance depends on the body part. Feet and shins tolerate almost nothing (tripping is the risk): a root that could
  be bent is still stepped on, over or round. The torso passively brushes only what is very soft.
- What bends at modest force becomes something the hands move. The planner reads the edge's slant: steer to the high
  side and lift, or to the low side and press down. What is stiff at walking forces goes to the existing duck,
  step-round and mantle planning.

### 6. Falling and settling
- While a tree falls, only edges thicker than a threshold form a few rigid bodies, jointed at failed hinges. Thinner
  edges pass through.
- When it settles, its contacts become supports, and the structure (with the tree it lodged on, if any) is factorized
  again. A climber is then a static load: past the strength or friction limits it breaks or slides and falls again.

### Kept and retired
- **Kept:** the segment graph; the exact oscillator update; posing by composed rotations; segment–segment contact
  geometry; the movement planner's duck, step-round and mantle paths.
- **Retired as v2 lands:** one mode per branch; the local hinges and the 1 % "gave way" hinge; the tree / log / plant /
  root split; the separate break rules (`standLoad`, `crunchFoot`, `overLoad`), which become one stress query; the
  unused rod solver and its worker.

## Steps
1. **Frame solver**, a standalone module tested in Node against textbook results and timed on generated trees. Done.
2. **Modes and residual flexibility**, with gravity's geometric stiffness, checked against full dynamic solves. Done.
3. **The outcome query across a whole forest** under a standard push: a histogram of outcomes and break locations,
   before anything touches the game. Done.
4. **Into the game**, replacing `modal.js` and the label-specific paths; then the player's affordances.
5. **Falling, lodging and re-assembly.**

## Step 1: the frame solver (`src/frame.js`)

- `create(n)`: node arrays (rest position, parent) and, stored on each child node, its element to the parent (radius,
  E, G, density, foundation modulus), plus 6 support springs per node (`Infinity` = clamped).
- `assemble`: 12×12 beam stiffness per element in local axes, rotated to world axes, stored as one diagonal 6×6 block
  per node and one coupling block to its parent. Soil along an element is lumped to its two ends.
- `factor`: block elimination from the tips (highest index) to the roots, with a 6×6 Cholesky per node. Clamped
  degrees of freedom are removed exactly (no penalty spring). A node that nothing holds is reported (`ok: false`):
  the structure is a mechanism, which is the "rolls, slides or tips" case.
- `solve`: forward and back substitution, linear in nodes.
- `memberForces`: axial force, torsion and end moments per element, and its largest bending-plus-axial stress and
  torsional shear stress, for the strength checks of step 3.
- `gravity`: element weights as loads.
- `fromSegments`: builds a frame from a segment graph (the game's plant graphs). Each segment is split into elements
  of at most `maxEl` (0.25 m here); a child joins its parent at a node placed where the child's base projects onto the
  parent's axis.

**Checks** (`node tools/frame-test.mjs`; reproducible, no randomness beyond fixed seeds):

| check | relative error | tolerance |
|---|---|---|
| cantilever tip deflection PL³/3EI (arbitrary 3D direction) | 3.5e-12 | 1e-6 |
| cantilever root moment PL | 3.9e-12 | 1e-6 |
| axial PL/EA | 0 | 1e-6 |
| torsion TL/GJ | 3.4e-14 | 1e-6 |
| self-weight sag wL⁴/8EI, 40 elements (weight lumped to nodes) | 2.1e-4 | 2e-3 |
| L-frame (welded corner), load in its plane | 1.8e-11 | 1e-6 |
| L-frame, load out of plane (post twists under the arm's moment) | 7.1e-12 | 1e-6 |
| pinned span PL³/48EI (a root arching out of the soil) | 2.3e-14 | 1e-6 |
| beam on soil, Hetényi's infinite beam Pβ/2k | 4.2e-5 | 2e-3 |
| unsupported structure flagged as a mechanism | exact | — |
| tree factorization vs dense Gaussian elimination, random 80-node frame | 8.5e-11 | 1e-8 |
| grown fir 4 cm and maple 12 cm under self-weight vs dense | 1.1e-6, 1.2e-7 | 1e-5 |

On the grown trees both solvers leave the same residual |Kx − b|/|b| (4e-8 and 6e-8 for the fir; 4e-9 and 1e-8 for the
maple), so the remaining difference is the matrix's conditioning (millimetre twigs are very stiff along their length
compared with across), not the factorization.

**Timing** (development container, Node; assemble + factor averaged over 20 runs, solve over 50):

| tree | segments | frame nodes | assemble + factor | solve | largest self-weight sag | peak stress (MOR) |
|---|---|---|---|---|---|---|
| fir, 4 cm dbh | 162 | 310 | 1.0 ms | 0.06 ms | 0.9 cm | 1.9 MPa (38) |
| maple, 12 cm | 160 | 366 | 1.1 ms | 0.07 ms | 2.1 cm | 2.3 MPa (65) |
| fir, 30 cm | 690 | 1,844 | 5.5 ms | 0.33 ms | 4.1 cm | 2.9 MPa (38) |

dbh: diameter at breast height. MOR: modulus of rupture, the bending strength.

So a contact query on a large tree is about a third of a millisecond once the tree is factorized. Factorizing every
tree in the 32 m ring at once would be too slow for one frame, but done as trees enter the ring, in a worker, it is
small. Peak self-weight stresses at 5–8 % of MOR are plausible for trees (they carry wind, snow and fruit well above
their own weight); that is a sanity check, not a validation. Materials here are the generator's green-wood values with
G = E/15 (wood's shear modulus along the grain is roughly 1/12–1/20 of E), and green wood's density taken as twice its
specific gravity × 1000 for the water it holds. Both are rough and set at the generation boundary.

## Step 2: modes and the response to a force

Added to `src/frame.js`:
- `massBlocks`: lumped mass, one 6×6 block per node. Each element's mass is split between its ends, with each half's
  rotary inertia and its polar inertia in twist. Extra mass per node (foliage) is added.
- Geometric stiffness (`assemble(F, { N })`): each element's axial force (tension positive; from `memberForces` under
  gravity) stiffens or softens its bending.
- `modes`: block Lanczos on K⁻¹M (blocks of 4, so both bending planes of a round stem are found), full
  M-orthogonalization, Rayleigh–Ritz on (K, M) over the whole basis (48 vectors by default). (Corrected in step 4:
  see "A bug found by stresses" there.) It reports how many of the returned
  pairs are converged modes (residual |Kφ − ω²Mφ| / |ω²Mφ| < 1e-4).
- `residual`: the static response the modes leave out, K⁻¹f − Σ φφᵀf / ω².
- `modalStep`, `modalForces`: the exact damped-oscillator update per mode for a force held over the step.

`src/plant-frame.js` is the generation boundary: a grown plant becomes a frame of numbers, and it is the only place
species and segment state are read. The material rules are in its header, all rough; foliage is 0.1·s² kg per leaf
card of size s.

**Checks** (`node tools/modes-test.mjs`):

| check | relative error | tolerance |
|---|---|---|
| cantilever bending modes 1–6 (each plane), Euler–Bernoulli βL = 1.8751, 4.6941, 7.8548 (60 elements) | 2.5e-4, 1.3e-3, 2.8e-3 | 3e-3 |
| cantilever first twist, (π/2L)√(G/ρ) | 2.9e-5 | 3e-3 |
| modes M-orthonormal | 7e-16 | 1e-8 |
| column buckling load π²EI/4L² (from the geometric stiffness) | 3.3e-9 | 1e-3 |

The bending error grows with mode number as expected for lumped mass at fixed element length. A column at 60 % of its
buckling load sways at 0.647 of its unloaded frequency (√0.4 = 0.632 would be exact for a pinned column).

**A finding: a tree's low spectrum is dense.** A 4 cm fir has 12 modes between 1.29 and 3.31 Hz, roughly one cluster
per limb. The first few converge in a 48-vector basis; the rest need hundreds. Converged modes turn out not to matter
for the motion. Any Rayleigh–Ritz basis decouples the equations exactly within itself, and Krylov vectors are known to
carry a forced response well (Wilson's load-dependent Ritz vectors, 1982). So the game uses the lowest Ritz pairs of
the basis whether or not each is a converged mode, and the test below judges them by the response.

**The response to a push against a full solve.** A 4 cm fir with foliage; 20 N across a twig end high in the crown,
ramped on over 0.1 s, held to 0.8 s, let go over 0.05 s, free to 1.6 s. Undamped. Reference: implicit time stepping of
every degree of freedom (Newmark average acceleration, dt = 0.2 ms). Error: root-mean-square difference over the run,
divided by the reference's peak.

| Ritz pairs | model | contact point | stem top | cost per tree per frame |
|---|---|---|---|---|
| 6 | modes only | 19.8 % | 8.5 % | under 1 µs |
| 6 | modes + residual | 1.8 % | 2.3 % | under 1 µs |
| 12 | modes only | 19.6 % | 8.2 % | under 1 µs |
| 12 | modes + residual | 1.8 % | 2.4 % | under 1 µs |
| 24 | modes only | 18.3 % | 6.4 % | under 1 µs |
| 24 | modes + residual | 1.5 % | 2.0 % | under 1 µs |
| full solve | all DOF | peak 81.8 cm | peak 69.3 cm | 83 µs per 0.2 ms step |

The static deflection under the same 20 N is 52.9 cm at the twig and 39.0 cm at the stem top, so the push overshoots
by about half when it comes on. Without the residual a few modes miss a fifth of the motion at the contact. With it,
even 6 pairs are within 2 % everywhere. The per-frame cost is the modal update alone; drawing the pose (p × 6 numbers
per node) is not yet measured.

**Grown trees** (with foliage; modes from a 48-vector basis):

| tree | nodes | mass | foliage | first 4 modes | with gravity's stiffness | 12th pair | modes |
|---|---|---|---|---|---|---|---|
| fir, 4 cm dbh | 310 | 5.1 kg | 2.5 kg | 1.29, 1.30, 2.09, 2.62 Hz | 1.25, 1.25, 2.08, 2.59 Hz | 3.3 Hz | 53 ms |
| maple, 12 cm | 366 | 64.6 kg | 2.1 kg | 1.45, 1.49, 2.34, 2.44 Hz | 1.42, 1.46, 2.31, 2.42 Hz | 5.2 Hz | 61 ms |
| fir, 30 cm | 1,844 | 567 kg | 22 kg | 0.88, 0.88, 2.07, 2.16 Hz | 0.86, 0.86, 2.05, 2.16 Hz | 2.4 Hz | 193 ms |

- Gravity's geometric stiffness lowers these frequencies by 1–3 %: small for trees this shape, but cheap, so it stays.
- Conjecture: the foliage mass is low (22 kg on a 30 cm fir), and sway frequencies would come down with more. To be
  checked against published crown masses and field sway frequencies before any tuning.
- 50–200 ms per tree is fine in a worker as trees come within range, not on the main thread.

**Open for step 4:** on a large tree, a touched twig's own motion is almost all in the residual, which is
quasi-static: the twig follows the push and springs back with no ringing of its own. If that looks dead, the remedy
within this design is a few load-dependent Ritz vectors started from the contact force itself (K⁻¹f, then K⁻¹MK⁻¹f,
...; about one solve each) added to that tree's basis while the contact lasts.

## Step 3: the outcome query, across the forest

**The query** (`FR.prepare`, `FR.respond` in `src/frame.js`). `prepare` runs once per structure as it comes near:
assembly, factorization, gravity's load and the stresses it already carries (and, optionally, modes). `respond` takes
a node, a direction, the most force the body part would use, and optionally a clearance distance. It runs one static
solve and returns one of these:
- `free`: nothing holds the structure (a mechanism);
- `still`: under 1 cm of movement;
- `bends`, with how far;
- `breaks`, with the element that fails and the force it fails at. The failing element is the one whose
  bending-plus-axial stress (against bending strength) or twist (against shear strength) reaches 1 first. Gravity's
  stresses are added as vectors, and each element's failing force is found by bisection (the ratio is convex in the
  force). The result also says whether the element is brittle (it `snaps`; otherwise it `dangles`), whether it sits at
  a weak fork, and whether it is just past a branch collar (a stub).

**Two kinds of load.** Passing by is limited by displacement: the body moves a point only as far as it needs to clear
it, so the force is min(F_max, clearance / compliance). Grabbing or pulling is limited by force. Without that
distinction, linear statics would have every thin twig break at a few newtons as the body walks past.

**Rules added at the generation boundary** (`src/plant-frame.js`, all rough, listed in its header):
- **Roots in the same frame.** A root's first segment joins the stem's base. An element whose midpoint is below the
  ground surface rests on soil: 3·10⁶ N/m³ times its width. Nothing else marks it as a root.
- **Bending strength of thin green stems** rises from 1× green MOR at 2.5 cm radius to 5× at 5 mm and under. The
  handbook's green MOR comes from 5 cm specimens; thin green stems bend into far tighter curves before they fail.
- **Dead wood**: 0.8× green MOR (decayed on a standing tree), brittle.
- **Strength spread**: × a lognormal factor with an 18 % spread, per segment.
- **Forks**: near-equal partners (smaller over 0.7 of the larger's radius) may have bark in the crotch, so the smaller
  one's first element is × 0.5–0.9. Any other branch has a collar (× 1.3 on its first element), so it fails just
  beyond the collar and leaves a stub.
- **Grown to carry itself** (Mattheck's axiom of uniform stress): an element whose self-weight stress is over 0.4 of
  its strength is thickened until it is not. This changes only the physics radius, not the drawn one.

What forced the last three. The first census had plants already failing under their own weight: a willow's thin
twisting shoot, and a 1 cm fir with a weakened crotch. It also had 53 % of thin twigs at foot height "failing" because
of that, and most twig breaks at forks.

**The census** (`node tools/outcome-census.mjs seed x z radius`). Every standing plant within 18 m of a point is
grown at its own size, with crown and roots. Up to 40 reachable points per plant are touched in each of three ways,
level and across the element:
- **foot passing:** up to 40 N, clearing 0.15 m, points under 0.5 m up;
- **body passing:** up to 250 N, clearing 0.3 m, points 0.3–1.8 m up;
- **hand pulling:** 150 N, points 0.5–2.0 m up.

The rows below are by the radius of the element touched. "Crown" and "roots" label where the generator made the
point, for this report only.

Seed 1, patch at (0, 0): 57 plants (dbh 1.0–48.7 cm), 74,833 frame nodes, 24 elements in 1 plant thickened. Patch at
(120, −80): 59 plants, 89,832 nodes, 7 elements in 4 plants thickened. Prepare took 5.5–6.5 ms per plant; a query
1.0–1.2 ms on average (most of it in the large trees).

Patch (0, 0); the other patch's figures are in brackets where they differ by more than 5 points.

| | from | thickness | n | still | bends | snaps | dangles |
|---|---|---|---|---|---|---|---|
| foot passing | crown | under 1 cm | 57 | 9 % | 91 % | 0 % | 0 % |
| | crown | 1–4 cm | 77 | 83 % (74) | 16 % (26) | 1 % | 0 % |
| | crown | 4 cm and over | 391 | 100 % | 0 % | 0 % | 0 % |
| | roots | 1 cm and over | 1,102 | 100 % | 0 % | 0 % | 0 % |
| body passing | crown | under 1 cm | 702 | 0 % | 80 % (72) | 10 % (13) | 10 % (15) |
| | crown | 1–4 cm | 228 | 3 % | 83 % (93) | 4 % | 10 % (3) |
| | crown | 4–10 cm | 87 | 47 % | 53 % | 0 % | 0 % |
| | crown | over 10 cm | 239 | 100 % | 0 % | 0 % | 0 % |
| hand pulling | crown | under 1 cm | 759 | 0 % | 1 % | 11 % | 88 % (82) |
| | crown | 1–4 cm | 243 | 6 % | 69 % (82) | 1 % | 25 % (11) |
| | crown | 4–10 cm | 73 | 53 % (63) | 47 % (37) | 0 % | 0 % |
| | crown | over 10 cm | 229 | 100 % | 0 % | 0 % | 0 % |

Where breaks happen (patch (0, 0); the other patch's figures in brackets):

| | breaks | at the touched element | within 0.5 m | farther | weak fork | stub | median force |
|---|---|---|---|---|---|---|---|
| body passing | 174 (214) | 90 % (88) | 9 % (12) | 1 % (0) | 14 % (10) | 9 % (5) | 24 N (18) |
| hand pulling | 810 (791) | 55 % (62) | 35 % | 11 % (3) | 26 % | 15 % (14) | 17 N (22) |

What this says, as far as it goes:
- **Roots don't move underfoot**, at any size measured: the soil holds them and the stem base is clamped. That is the
  behaviour asked for (step on, over or round them), and it falls out of the numbers, not a rule. Only 5 root points
  under 1 cm were reachable.
- **Thin twigs mostly bend out of the way when walked through**, about 1 in 5 breaking (half of those dead and
  snapping). Anything over 10 cm thick doesn't move.
- **A hard pull breaks almost any twig**: green ones mostly dangle, dead ones snap. Often the break is not where it
  was grabbed: 35–46 % are elsewhere, a quarter at a weak fork, and about 15 % just past a collar, as stubs.

Not yet, and where it would go:
- **Big deflections are linear.** Up to 30 cm on a thin twig, the twig would really turn toward the push and carry
  less moment. Breaks of long thin members are likely overstated (conjecture).
- **The failure geometry is reported, not made.** The tear-out at a fork, the stub, and the hinge a dangling piece
  hangs from are for step 4.
- **A dry twig crumbling in the hand** (breaking again while still loaded) is not modelled.
- **The query visits every element.** In a tree only the elements between the load and the support carry a point
  load, so it could walk that path instead: tens of elements, not thousands.

## Step 4: live structures (`src/structures.js`), first part

**What it does.** It has no three.js and no labels. An owner hands over its segment graph in world coordinates
(parents, segments, end radii, a wood function per segment, foliage mass, whether graph roots are welded, the ground
height, what is gone). It gets back a turn and a drawn base per segment, in the layout the game's per-segment turn
texture already uses, and what the body feels. The game wiring is the second part, not yet done.
- **`build`**: the frame via `fromSegments`, the generation-boundary rules (`finishFrame`: forks, soil wherever an
  element's underside is at the ground, growing to carry itself), and `prepare`. A structure nothing holds is marked
  rigid for now (rolling and sliding come with step 5).
- **Modes**: `modeJob` and `runModeJob` are what a worker runs. Until they arrive, the structure answers
  quasi-statically.
- **`findContacts`**: body capsules against the drawn segments. A contact still held from the last frame but now
  apart is kept with a negative depth, so its force lets go through the solve instead of vanishing.
- **`step`**, each frame:
  1. **Contact forces.** Projected Gauss–Seidel finds the forces that move each touched point out of the body by the
     end of the frame. It uses the one-step compliance between contacts: static compliance minus the modes' static
     share, plus each mode's (1 − cos ωΔt)/ω². The body part's own give is in series: the per-part stiffnesses the
     body feedback already uses, 650–2600 N/m. Each force is capped by what that part would push with.
  2. **Motion.** The modes advance exactly with the forces held; the displacement is modes plus residual.
  3. **Breaks.** Stresses with gravity's are checked along each contact's path to the support.
  4. **Pose.** Each segment is drawn as a rigid piece from its first node's displaced position, turned toward its last
     node's. Contacts are found against the same pose, so drawing, contact and solve agree.

**Two corrections the walk-through test forced:**
- **The pose** first chained rotations from the root outward, while the solve used translations. At large bends the
  two disagreed by up to 3 m. Now the pose comes from the translations.
- **Without the body's give**, the first frame of a contact demanded whatever force cleared the overlap against a
  rigid body. Stems then snapped at the base on first touch.

**A bug found by stresses.** Step 2's Rayleigh–Ritz used Qᵀ M K⁻¹ M Q, the projection for the operator K⁻¹M. Its
unconverged pairs can carry a large stiff component (here, stretching of the stem) behind a falsely low frequency.
The displacement checks of step 2 barely see such components; the stresses they carry are enormous. A 2 cm birch
"broke" at the stem under 17 N, with 26 kN of axial force in one element. Now the projection is Qᵀ K Q with Qᵀ M Q = I.
Its Ritz values are true Rayleigh quotients, so contamination pushes a vector's frequency up and out of the lowest set.
Step 2's checks still pass, with the same response errors, and more pairs converge (fir 4 cm: 3 of 12; maple: 7 of
12; 24 pairs on the fir: 14).

**Walk-through test** (`node tools/structures-test.mjs`). A capsule 0.2 m in radius and 0.3–1.6 m up walks at
1.3 m/s, at 60 frames per second, 0.15–0.3 m off the stem of each plant. It is kinematic: it does not give way, so
any overlap the plant does not clear is "left". Whatever breaks is removed and the structure rebuilt. A dangling piece
is not yet hung; it is removed too.

| plant | nodes | modes | model | max force | overlap left: max / mean | step | breaks |
|---|---|---|---|---|---|---|---|
| fir 1 cm | 82 | — | quasi-static | 38 N | 9.5 / 0.22 cm | 0.21 ms | 7, twigs 1.5–1.6 mm radius |
| birch 2 cm | 147 | — | quasi-static | 17 N | 61 / 0.83 cm | 0.08 ms | 5, twigs 2.4–3.2 mm |
| fir 4 cm | 311 | — | quasi-static | 127 N | 32 / 0.38 cm | 0.26 ms | 19, twigs 2.4–3.5 mm |
| fir 1 cm | 78 | 36 ms | modes + residual | 66 N | 15 / 0.47 cm | 0.22 ms | 10, twigs 1.5–1.8 mm |
| birch 2 cm | 182 | 11 ms | modes + residual | 24 N | 18 / 0.29 cm | 0.12 ms | 1, at a fork, 2.4 mm |
| fir 4 cm | 315 | 24 ms | modes + residual | 250 N (cap) | 16 / 0.27 cm | 0.41 ms | 18, twigs 2.4–3.0 mm |
| fir 30 cm, walked into the trunk | 1,574 | 99 ms | modes + residual | 250 N (cap) | 25 / 15 cm | 0.53 ms | none |

Stems no longer break. Twigs do, as they would if you pushed straight through a small fir rather than round it. The
large maxima of "left" are brief: a stem wedged against the capsule, or the cap reached. In the game the body would
give way or be stopped there. Into the trunk, the body takes everything (it is the body that must stop).

## Step 4, second part: in the game

- **One spec for every owner** (`structSpec` in `src/game.js`, the generation boundary on the game side). Trees,
  saplings, fallen trees' crowns, roots and small plants (shrubs, ferns, herbs, seedlings) hand over the same thing:
  - the graph and world segments they already have;
  - end radii (a segment ends as thick as its thickest child);
  - wood per segment (`PF.woodProps` from the species row, or the small-plant rows with specific gravity 0.5);
  - foliage mass;
  - what is gone;
  - graph roots welded, except for a fallen tree's, which lies on the ground and is held by the soil rule.

  The trunk of a standing tree is no longer fixed by rule. It is a beam like the rest and simply too stiff to move.
- **Per body part** (`PART_F`, `PART_C`, rough):
  - legs push with at most 40 N and give at 1400 N/m;
  - torso: 250 N, 2600 N/m;
  - head and arms: 120 N; the arms give at 650 N/m.

  What the legs meet is moved only if it is soft. Otherwise it stops them, and the planner treats it as something to
  step on, over or round.
- **The planner** (`planScan`) asks each structure's static compliance at the point (`ST.compliance`), in series with
  the body part's give. Below 0.6 m it judges by what the legs push with.
- **Push** (button or B) is a load at the held point, through the same step.
- **Breaks** (when `PHYS.breaks` is on; it is off by default, as before) go to the existing handlers. The structure
  is then built again without what came away. Both kinds come away for now: a green break does not yet hang from its
  hinge.
- **The mode worker** is built from `frame.js`'s own text in the bundle (`FR_SOURCE`), or from `src/mode-worker.js`
  in development. It is pinged until it answers, because its own hello at start-up was lost in the browser. Until a
  structure's modes arrive it answers quasi-statically.

**Measured in the browser** (headless, software rendering, seed 1, walking from the spot captured earlier):
- no page errors;
- 10–22 structures live at once (trees, plants, a log), 321–9,885 frame nodes in all;
- every structure had its modes 2–4 s after the walk;
- the structures' share of a frame: 0.15–2.4 ms on average, with single frames up to 40 ms in a stand of plants and
  259 ms when trees came within reach.

The worst frames are not yet broken down. Candidates: building a large tree's structure on the main thread (18 ms
for a 1,574-node fir in Node), the tree's own mesh being made (as before), and software rendering.

**Not yet in step 4:**
- a dangling piece hanging from its hinge;
- twist drawn on segments;
- the planner choosing to push a branch up or down by its slant (the affordances of the design, section 5);
- building structures in the worker too;
- the gym stations re-run against v2.

## Step 4, third part: from play (release, lag, the planner)

**Release looked like a whack** (a twig let go snapped back in one frame). The static residual of step 2 follows the
force instantly, so when the force drops to zero the touched twig, which is nearly all residual, jumps back in one
frame and kicks the bush. Now each touched point gets an **attachment vector**:
- what it is: its static shape under a unit push there, made M-orthogonal to the modes (and so K-orthogonal to them);
- how attachments combine: they are re-diagonalised among themselves, their state carried over;
- the effect: the twig has its own mass and stiffness, and all motion is inertial.

Damping per vector is 0.04 + 0.45 × its foliage share of mass [rough].

`tools/release-test.mjs` holds a 2 mm birch twig with 0.5 N, then lets go at once. It compares three models,
undamped, all at 60 frames per second. The reference steps every degree of freedom implicitly, 80 substeps a frame.

| frame after release | 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| reference (cm) | 29.5 | 24.5 | 17.4 | 12.9 | 7.3 |
| modes + attachment | 26.9 | 25.8 | 21.4 | 14.7 | 6.9 |
| modes + static residual (before) | 30.4 | 12.0 | 11.6 | 10.9 | 9.9 |

The phase drifts later in the swing: 30 % RMS over 0.5 s, undamped, for both models.

**Lag.**
- Building now runs entirely in workers (`src/structure-core.js`). There are up to two, with a few jobs in flight
  each, and the nearest part goes first.
- Owners come live 3 m ahead of the body.
- Removing a solid now touches only the cells it was added to. It used to search every cell, which caused a 240 ms
  spike when a crown's soft branches left the planner.
- A point the body part could hardly move (under 5 mm at its full push) is rigid to it: no solve, no attachment.
- Attachments within 0.25 m of each other are shared.
- A frame time could be negative at start-up. It left plant activation dead for the first 4 s; fixed.

**Parts.** A welded joint passes nothing on, so an owner is split at its welds into parts that are mechanically
independent, each its own structure:
- a fallen crown splits into the branch systems welded to its trunk;
- a root system into its laterals.

A part is built when the body comes within 3 m of it and stepped only while touched or moving.

**The planner.** Plant matter is a solid for the planner only where its structure says it is stiff: where a leg's
40 N moves it less than 6 cm (`SOFT_D`). Softer matter leaves the planner's solids and is walked through and bent.
The same rule applies to stems the planner steers round (saplings, tall shrubs, seedlings).

The compliance comes from the factor in one pass: every node's 6×6 block of K⁻¹, by selected inversion on the tree
(`FR.diagInverse`). Given its parent, a node is Gaussian with precision D_i and mean −Lm_i x_p, so
Z_ii = D_i⁻¹ + Lm_i Z_pp Lm_iᵀ. Against direct solves on a fir with roots in soil it agrees to 4e-16. All 411 nodes take
0.9 ms.

**Measured: a walk through the densest fallen crown near the start** (seed 1, (−4.1, 58.2), 261 branch solids; plant
collisions on; headless, software GL):

| | plants' share of frame CPU | plants, median per frame | body, median per frame |
|---|---|---|---|
| before this part | 26–28 % | 0.5–3.4 ms | 3.1–6.1 ms |
| now | 8.6 % | 0.5–1.0 ms | 2.4–4.5 ms |

What remains of body time is the planner's foothold and obstacle searches against the stiff branch solids:
`movePlayer` 34 % of frame CPU, of it `supportAt` 15 % and `topOf` 11 %. In this crown 79 of the 261 branch solids
are soft by the rule above; the rest are 2 cm and thicker, welded to the trunk, and are genuine obstacles.
