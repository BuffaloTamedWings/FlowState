# Test-grid presets

Copies of what `data/presets/` held while the test grid was the app's map:
the demand curves S10 tuned against it, which `engine/test/tuning.test.ts`,
`engine/test/control.test.ts` and the A/B trap tests all assert on.

They live here because the shipped presets in `data/presets/` now target
**downtown Dallas**, which is 12.7x the area and carries ~500 vehicles at
once. Pointing those curves at the test grid's 12 junctions would gridlock it
instantly and every tuning assertion with it.

`readPreset` in `engine/test/fixtures.ts` reads this directory. Nothing else
does — the app, `npm run sim` and the A/B harnesses all read `data/presets/`.
