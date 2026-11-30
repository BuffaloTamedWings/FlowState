# Third-party 3D assets

## Kenney Car Kit — `vehicles/*.glb`

- **Author:** Kenney (<https://kenney.nl>)
- **Source:** <https://kenney.nl/assets/car-kit>
- **License:** CC0 1.0 Universal (public domain) — no attribution required, given anyway.

Files are unmodified Kenney originals. They were fetched from the Git-LFS copy in
`kvark/raycraft` (`data/car-kit/`) because kenney.nl serves the kit only as a
browser-gated zip; the bytes are Kenney's, not that repo's, and CC0 covers the
redistribution here either way.

Why this kit, recorded so a future look pass doesn't undo it on purpose:

- **No textures at all** (`images=0`) — every surface is a flat `baseColorFactor`.
  That *is* the Smashy Road / low-poly look, and it keeps all eight models under
  570 KB total with no texture atlas to load or sample.
- **Named materials** (`paintRed`, `lightBack`, `window`, `carTire`, ...) let the
  renderer recolour a car's body per instance and light *only* its taillights
  when braking, instead of flushing the whole body red the way the box did.
- **Wheels are separate nodes** on a shared mesh, already positioned, so they can
  be spun later without re-authoring anything.
- Models are **-Z forward, +Y up** (the usual glTF/OpenGL "forward is -Z"
  convention). `normalizeGroups` rotates them 180° about Y so the canonical
  model space handed to `cars.ts` is +Z forward, matching the yaw formula
  there. This was got wrong at first and the cars drove backwards in the
  browser: a bounding box's long axis tells you which axis is the length, not
  which end is the nose, so every size assertion passed regardless.
  `web/test/render/vehicleAssets.test.ts` pins it against the real files by
  checking each model's `lightFront` material sits ahead of its `lightBack`.

`vehicles/` holds more models than the three `shared/vehicles.ts` types need
(`suv`, `hatchbackSports`, `van`, `taxi`) so a car can be given a deterministic
per-vehicle body shape for visual variety. See `web/src/render/vehicleModels.ts`.
