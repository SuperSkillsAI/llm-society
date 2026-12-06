# Export Fortnite City from its .blend to sources/fortnite-city.glb, headless and CPU-only.
# The .blend is opened read-only in memory and never saved.
# usage: Blender -b ~/llm-society-sim/3D Worlds/5 - Source projects/fortnite_city/fortnite_city.blend --python tools/city-assets/bake-blender.py -- <out.glb>
import sys
import bpy

out = sys.argv[sys.argv.index("--") + 1]

# The 500k-card grass particle system would explode into millions of triangles: turn it off.
# The host's terrain provides the lawn instead.
hidden = 0
for ob in bpy.data.objects:
    for mod in ob.modifiers:
        if mod.type == "PARTICLE_SYSTEM":
            mod.show_render = False
            mod.show_viewport = False
            hidden += 1
    if ob.type in {"CAMERA", "LIGHT"}:
        ob.hide_render = True
print(f"[bake-blender] disabled {hidden} particle systems")

bpy.ops.export_scene.gltf(
    filepath=out,
    export_format="GLB",
    use_visible=True,
    export_apply=True,
    export_cameras=False,
    export_lights=False,
    export_image_format="AUTO",
    export_yup=True,
)
print(f"[bake-blender] wrote {out}")
