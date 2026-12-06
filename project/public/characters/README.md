# Character files for the agents

Each agent can have a real, rigged human model. Until a file exists, that agent
keeps a simple built-in placeholder body, so nothing breaks if a file is missing.

## Names

Put one GLB per agent in this folder, named exactly:

- Marcus.glb, Elena.glb, Daniel.glb, Priya.glb
- Tom.glb, Aisha.glb, Carlos.glb, Hannah.glb

Optionally add `<Name>.hq.glb` (for example `Tom.hq.glb`) for cinema renders.
The live viewer uses the normal file.

## What each file needs

- glTF binary format (`.glb`).
- Y-up, feet at y = 0, about 1.75 m tall. The loader rescales if it is off.
- Facing -Z, or add `extras: { "facing": "+z" }` to the glTF asset if it faces +Z.
- One skeleton per character.
- Animation clips named exactly:
  idle walk run gather build destroy rest eat drink talk record
  A missing clip falls back to `idle`.
- Under 5 MB for the live file.

## How to make one

Export the character from MakeHuman (for example through Blender's MPFB add-on),
add the clips in any 3D tool, and export one GLB per agent.

## Where it goes

Save the file in `public/characters/`, next to this README, with the exact name.
No code change is needed.

## How to check

Open the viewer and look at the agent. A real character replaces the placeholder
within a few seconds. If the placeholder stays, the file name or location is wrong.
