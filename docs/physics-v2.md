# Physics v2: one structural model, queried per contact

This replaces the per-branch modal model (`src/modal.js`, docs/physics.md "Modal plants"), the label-specific
break rules and the rigid-body worker, step by step. Status: **step 1 done** (the frame solver, tested in Node; not yet
used by the game).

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
2. **Modes and residual flexibility**, with gravity's geometric stiffness, checked against full dynamic solves.
3. **The outcome query across a whole forest** under a standard push: a histogram of outcomes and break locations,
   before anything touches the game.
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
