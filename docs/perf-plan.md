# Render performance: diagnosis and plan

Written 2026-11-30, after downtown Dallas (step 8) turned out to load slowly and
run slowly. Dev also wants **many more cars** than the test grid carries, which
changes which of these fixes matters most.

## The data pipeline is innocent

Measured in Node (`npx tsx` against the real scenarios), whole CPU-side load:

| | test grid | downtown |
|---|---|---|
| JSON parse | 0.1 ms | 3.4 ms |
| `compileScenario` | 3.4 ms | 37 ms |
| `drawableLanes` + `laneBoundaries` | 1.0 ms | 7.2 ms |
| `buildPathLookup` (arc tables) | 0.1 ms | 1.5 ms |
| `createCongestionField` | 5.1 ms | 26 ms |
| **total** | **~10 ms** | **~75 ms** |

75 ms is not a load time anyone notices. Both real costs are in the renderer,
and the bigger one has nothing to do with Dallas -- it has been there since the
car meshes landed in step 11.

---

## 1. Cars draw the full 2048-slot capacity every frame — **done**

> **Fixed.** `cars.ts` now hands out dense per-model instance indices every
> frame and sets each mesh's `count` to that model's live car total;
> `headlights.ts` takes the live count in `commit()`. Each model's material
> groups are merged into one vertex-coloured body mesh (`bakeVertexColors`),
> with the `lightBack` group held out so brake lights can still be tinted per
> instance. Measured against the real GLBs:
>
> | | before | after |
> |---|---|---|
> | car `InstancedMesh`es | 55 | **14** |
> | drawn instances, 40 cars | 112,640 | **80** |
> | vertex invocations / frame, 40 cars | **85.1 M** | **237 k** |
> | vertex invocations / frame, 1000 cars | 85.1 M | **5.9 M** |
>
> A thousand cars now cost a fourteenth of what forty used to. `SlotAllocator`
> and `ModelSlotTracker` are deleted — stable per-car slots bought nothing,
> since every live car's matrix is rewritten every frame anyway, and density is
> what lets `count` track live cars. Instance buffers also upload only their
> live prefix (`addUpdateRange`) instead of re-sending the whole 8.3 MB matrix
> buffer every frame. Culling is unchanged and still off, deliberately: one
> mesh per model spans the whole network, so a correct bounding sphere would
> be on screen essentially always.
>
> The original diagnosis follows.

### Diagnosis

`web/src/render/cars.ts` builds **63 `InstancedMesh`es** (8 models x ~8 glTF
material groups each; counted from the GLBs) and sets `count = capacity` at
build time, never lowering it. `noCull()` also opts every one of them out of
frustum culling, deliberately. So every frame submits 63 x 2048 = 129,024
instances, nearly all of them zero-scaled.

A zero-scaled instance still runs the **vertex shader** -- it is only discarded
at rasterisation. Total verts across the 8 models is 73,144, so:

| capacity | vertex invocations / frame | instance-matrix bytes |
|---|---|---|
| 2048 (today) | **150 M** | 8.3 MB |
| 4096 | 300 M | 16.5 MB |
| 8192 | 599 M | 33 MB |

150 M verts/frame is 75-150 ms on integrated graphics. **That alone is the
frame rate**, and it is the same with 40 cars as with 2000. It also costs at
load: 129,024 `setMatrixAt` calls and 8.3 MB of matrix upload before the first
frame.

This is the item that blocks "more cars": today more cars are free and more
*capacity* is ruinous, which is exactly backwards.

**Plan**

1. Make the per-frame cost scale with live cars, not capacity. Keep live cars in
   contiguous slots (compact on release, or track a high-water mark) and set
   `mesh.count = liveCount` on every mesh each frame. `SlotAllocator` in
   `carsCore.ts` is where slot policy lives; it currently hands out free slots
   LIFO, which fragments.
2. Merge each model's ~8 material groups into **one** vertex-coloured geometry,
   the trick `scenery.ts` already uses (`MeshLambertMaterial({ vertexColors: true })`).
   63 meshes -> 8, and the `count` update becomes a one-liner per model. The
   per-material tinting that `cars.ts` does for brake lights needs re-checking
   against this -- see `ModelMeshGroup` and `brakingBySlot`.
3. Same `count = cap` problem in `headlights.ts` (2 instances per slot).
4. Re-enable culling, or keep `noCull` but set a manual bounding sphere large
   enough for the map -- the comment in `cars.ts` explains why it was disabled
   (Three computes the sphere from the *base* geometry, not the instances).

Expect **10-20x on frame rate** and most of the model-related load stall gone.

Tests: `web/test/render/` has the cars-view tests; the invariant worth asserting
is "`count` equals live cars after N spawns and M releases", which is exactly
the thing that regressed here. Mutation-check it by reverting `count` to
capacity.

---

## 2. The network view is ~7,000 objects holding 106 k triangles — **done**

> **Fixed.** `networkView.ts` now builds geometry as flat **pieces** (plain
> typed arrays) and merges them into one object per **(400 m tile, material)**
> bucket. Measured:
>
> | | test grid | downtown |
> |---|---|---|
> | drawn objects (~draw calls) | 243 -> **19** | 7,040 -> **140** |
> | `buildNetworkView` CPU | 6 ms | 118 ms -> **45 ms** |
> | re-merge after a one-edge edit | 0.8 ms | **6.5 ms** |
>
> Tiles rather than one global merge per material, so frustum culling still
> works (a 400 m bucket has a real bounding sphere) and a one-edge edit
> re-merges only the buckets its pieces touch. Tile size was measured: 200 m
> gives 420 objects, 300 m 208, 400 m 140, 600 m 90 -- 400 m is the knee.
>
> Two things the merge broke, and what replaced them:
>
> - **Picking.** There is no longer one object per lane to hang `userData.pick`
>   on, so each merged surface mesh carries `userData.pickRanges`: a triangle
>   range -> `PickTag` table that `picking.ts` resolves off `hit.faceIndex`.
>   Exact, elevation included, and it raycasts 140 objects instead of 7,040 --
>   which is also the laggy-click fix. (A 2D hit test, as originally planned,
>   would have needed a ground-plane projection and gone wrong on the ramps.)
> - **Highlighting.** `ui/highlight.ts` is deleted; a merged tile cannot be
>   re-tinted per element. `networkView.setSelection(tag)` builds one throwaway
>   mesh from the selected element's pieces instead, and rebuilds it after an
>   edit so it never shows stale geometry.
>
> Boundary lines are merged too (2,121 `LineSegments` -> ~100), and are now
> unpickable -- a line piece has no triangles to attribute a pick to, and the
> lane ribbon directly under it answers for the same edge.
>
> Most of the 73 ms CPU saving was not the merge at all: `nodeFootprint` built
> a `Map` of all 4,609 paths **per node** (295 x 4,609 insertions), and
> `nodePieces` re-filtered every path per node. Both now share one
> `FootprintIndex` built once per repopulate (`hull.ts`).
>
> The original diagnosis follows.

### Diagnosis

| | test grid | downtown |
|---|---|---|
| scene objects (~draw calls) | 243 | **7,040** |
| `BufferGeometry` objects | 226 | 6,319 |
| GL buffers (pos+norm+index) | ~680 | **~19,000** |
| triangles | 3,088 | 106,384 |

106 k triangles is nothing. It is split into 6,319 pieces, which is the worst
shape for WebGL: `networkView.ts` builds one `Mesh` per lane (1,564), one
`LineSegments` per lane boundary (2,121), one `Mesh` per connector (3,058) and
one fill per node (295). ~19,000 buffer creations on first draw is the load
stall; 7,000 draw calls plus per-object culling is the frame cost.

`scenery.ts` already merges 471 buildings/parks/freeways into ~5 meshes. The
network never got the same treatment because each mesh carries a pick tag
(`tagPick`) for click-to-edit, and highlighting works by walking the per-edge
`Group` (`ui/highlight.ts`, `findSubgroup`).

**Plan**

1. Merge per material into **spatial tiles** (~200 m): draw calls drop to a few
   dozen *and* frustum culling still works. Tiles also keep a rebuild after an
   edit cheap -- only the touched tiles need regenerating.
2. Replace raycast picking with a **2D hit test** in local metres against lane
   and connector polylines. `pick()` in `ui/picking.ts` currently raycasts the
   whole network group on every click (7,000 objects), which is also why clicks
   feel laggy. The arc tables from `buildPathLookup` already hold the geometry.
3. Highlighting then builds one throwaway mesh for the selected element instead
   of re-tinting a group. Keep the current behaviour visible in
   `web/test/` coverage for `highlight.ts`.
4. Lane boundary lines (2,121 `LineSegments`) are the easiest single win: merge
   them per material, or drop them entirely once the **lane-marking shader**
   (plan step 11, still open) draws markings in the lane surface.

Expect draw calls **7,040 -> ~50** and the load stall to roughly vanish.

---

## 3. Smaller items, worth doing while in there

- **Shadow frustum centred on the bounds** -- **done, and smaller than
  advertised.** `configureShadowCamera` sized the frustum from
  `max(hypot(corner))`: distance from the **origin**, not the extent of the
  bounds. It now centres on the bounds centre and sizes to half the bounds
  diagonal (the diagonal, not the larger side: the frustum is axis-aligned to
  the *light*, so a tighter box clips shadows off the corners as the azimuth
  changes between times of day). The sun's target moves with it, and is now
  added to the scene graph -- Three only updates `matrixWorld` for objects the
  renderer walks, which did not matter while the target sat at the origin and
  does now.

  The "4x sharper" claim above was wrong, because downtown's bounds turn out
  to be almost exactly origin-centred (-721..721 x -902..902), so the old
  corner-reach and the new half-diagonal agree to the metre:

  | | before | after |
  |---|---|---|
  | downtown half-extent | 1275 m | 1275 m (1.24 m/texel, unchanged) |
  | test grid half-extent | 636 m | **457 m** (0.62 -> 0.45 m/texel) |

  So this is a correctness fix that pays off on off-centre bounds, not the
  downtown look fix it was filed as. **Downtown shadows still read as mush**,
  and the only thing that would really fix them is fitting the frustum to the
  camera's view instead of the whole map -- the player is looking at a few
  blocks, not at 1.4 km. That is the real item, and it is still open.
- **Congestion grid is 40,500 cells** vs the test grid's 3,195, because
  `DEFAULT_CELL_SIZE = 8` is fixed and downtown is 12.7x the area
  (1442 x 1803 m). Scale the cell size with map area, or bound the grid to the
  populated area. Only costs while the heatmap is on.
- `data/compiled/downtown-dallas.compiled.json` is 5.4 MB but gitignored and
  never fetched by the app (the browser compiles in-memory). Not a factor.

---

## Order

1 and 2 are done, and so is the shadow-frustum part of 3 -- though it turned
out not to be the downtown look fix it was filed as (see above). What remains
in 3: **fitting the shadow frustum to the camera view**, which is what would
actually sharpen downtown, and the **congestion grid cell size**. Neither
affects frame rate much, and the grid one only costs while the heatmap is on.
