# LLM society in a 3D world
Eight AI agents share one 3D world. They get hungry and thirsty, and can gather, build, take from stashes, fight and talk, while everything they do and privately think is recorded. This folder holds the model-arena study, version 2: eight models from two companies, one mission to gain influence and power. Start with `study/README.md`.

## Where things are
| Folder | What it is |
|---|---|
| `study/` | **The study:** plan, settings, the one command, maps, the stand-in model server, run 1's logs (`study/data/run-01`) |
| `server/` | The world server: agents, needs, navigation, building, rounds, logging, recording |
| `src/` | The 3D viewer and map editor. **`src/manifest.json` is the map** |
| `shared/` | Code used by both the server and the viewer |
| `world/` | What agents are told: the world text, the roster, the goal |
| `public/` | Files the viewer loads. The city models and characters are not in the public repo (see `../THIRD_PARTY.md`) |
| `tools/` | `simulate.mjs`, `export-replay.mjs`, `metrics.mjs`, `numbers.mjs`, and older tools sorted by job (see `tools/README.md`) |
| `test/` | Automated tests: `npm test` |

## Pages (`npm run dev`, then http://127.0.0.1:5190)
| | |
|---|---|
| `/editor.html` | Map editor |
| `/` | Watch the world and replays (`?map=concentrated` or `?map=scattered` for an experiment map) |
| `/transcript.html` | Everything said and thought, as it happens |
| `/ops.html` | Operator page |

The brain code is in `../core`, linked through `package.json`. From the top of the repo, `npm start` installs both with `npm ci`.

## Rebuilding the cities (needs the city source files, which are not in the public repo)
```
node tools/city-assets/bake-web.mjs meridian meshcity neon frontline   # exports to sources/
node tools/city-assets/compress.mjs <id>                               # writes public/zones/
node tools/navigation/bake-nav.mjs all                                 # walking paths
```
