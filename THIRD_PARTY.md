# Third-party material and attribution

## What this repo contains
Everything in this repo was written for this project, except for the items below. No code was copied from another project into the source folders. A search of `project/`, `core/`, `agent_infrastructure/` and `demo/` for copyright headers, licence headers and "adapted from" notes found none outside installed packages.

### Packages (installed by `npm ci`, not stored in the repo)
| Package | Version | Licence | Used for |
|---|---|---|---|
| three | 0.169.0 | MIT | 3D maths, scene and physics geometry |
| three-mesh-bvh | 0.8.3 | MIT | Fast collision queries |
| recast-navigation | 0.43.1 | MIT (wraps Recast/Detour, zlib licence) | Walking paths (navigation mesh) |
| ws | 8.22.0 | MIT | WebSocket between the world server and the viewer |
| mediabunny | 1.61.4 | MPL-2.0 | Writing video files from the 3D viewer (unmodified package) |
| @anthropic-ai/sdk | 0.133.0 | MIT | Calling Anthropic models directly (optional) |
| vite (dev) | 5.4.21 | MIT | 3D viewer dev server |
| @gltf-transform/* (dev) | 4.5.1 | MIT | Reading and compressing 3D model files |
| meshoptimizer (dev) | 1.3.0 | MIT | Mesh compression |
| three-bvh-csg (dev) | 0.0.17 | MIT | Building wall geometry in tools |
| sharp (dev) | 0.35.5 | Apache-2.0 (libvips: LGPL-3.0) | Image tools |
| playwright-core (dev) | 1.63.0 | Apache-2.0 | Browser checks in tools and tests |

Exact versions are pinned in `project/package.json`, `core/package.json` and their lock files.

### Model outputs (`project/study/data/run-01/`)
Run 1's logs hold the text that eight language models wrote during the run: Claude Haiku 5.5, Claude Sonnet 5.5, Claude Opus 5.5 and Claude Fable 5.1 (Anthropic), and GPT-6 Luna, GPT-6.1 Sol, GPT-5.6 Sol and GPT-6 Astra (OpenAI). All were called through OpenRouter on the owner's account. They are published as research data. The only changes are two scrubs, both recorded in `MANIFEST.json`: absolute file paths, and the account's workspace name.

### Place names
Run 1's world had six areas with these names: Meridian City, Frontline Zero Hour, Elderbloom Hollow, Neon Hollow, Mesh City and Fortnite City. They appear in the logs and in the demo map as labelled rectangles only. "Fortnite" is a trademark of Epic Games. This project is not affiliated with or endorsed by Epic Games, and contains no Epic Games content.

## What was left out, and why
The owner's working copy has the files below. **They are not in this repo, and must not be added,** because their licences could not be confirmed:

| Left out | Where it came from | Why it is left out |
|---|---|---|
| `public/zones/fortnite-og.*` | A downloaded model of the Fortnite Chapter 1 map | Epic Games content. Not redistributable. |
| `public/zones/elderbloom.*` | A downloaded 3D model (Elderbloom Hollow) | Source and licence not recorded |
| `public/zones/fortnite-city.*` | Built from an AI-generated city (Higgsfield) with AI-generated textures and three owner-supplied texture photos | The generator's terms and the photos' sources were not recorded |
| `public/zones/meridian.*`, `meshcity.*` | Built from downloaded building and prop models | Source and licence of each model not recorded |
| `public/zones/neon.*`, `frontline.*`, `octree.*` | Built from earlier projects made with AI coding tools | Their bundled textures and models were not audited |
| `public/characters/*.glb` and `anims/` | Rigged human characters and animation clips | Origin of the meshes and clips not recorded |
| `public/cinema/`, `sources/`, `unreal/` | High-quality versions of the cities above, and exports from them | Same as above |
| `recordings/` | Earlier runs, filmed in the 3D viewer with the models above | Contain renders of the models above |

What this means in practice:
- **The world server runs without them.** `npm start` and the tests use the study's closed arena map (`project/study/maps/arena-closed.json`), which is made only from this project's own map data: terrain, a pond, food plants and walls. Tests that need the city models are skipped with that reason (`project/test/helpers/assets.js`).
- **The demo draws the map from data.** It is drawn from the run's map files (rectangles, polygons and points), not from the 3D models.
- **Run 1 itself was played with the cities present.** Its logs say so, and its map files are kept as they were.
