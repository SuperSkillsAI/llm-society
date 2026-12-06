# Tools
Run them from the project folder, e.g. `node tools/map/map-overview.mjs`. Reports and screenshots they generate go to `test-runs/reports/`.

| Folder | What for |
|---|---|
| `map/` | Picture of the whole map from above; measuring a sunk city's rim |
| `video/` | Finding highlights, serving a recording, exporting clips and flythroughs, exporting to Unreal |
| `navigation/` | Baking the agents' walking paths and checking what they can reach |
| `city-assets/` | Turning source city models into `public/zones/`, and preparing characters |
| `checks/` | Browser and offline checks: collisions, frame rate, replays, screenshots |
| `sim-runs/` | Test runs of the sim, scripted stand-in brains, and the run storyline report |
| `deploy/` | Fly and Vercel deployment |
| `one-time/` | **Already done; don't re-run.** `layout.mjs`, `svg-to-layout.mjs` and `patch-manifest.mjs` would overwrite your edited map |
