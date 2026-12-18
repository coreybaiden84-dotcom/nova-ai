"""Nova 1.0 test runner: runs one generated Blender script, then makes a preview.

The server copies this file into a fresh job folder and runs it as a locked-down user
with no secrets in its environment (see blender.js). Two ways to run it:
    python3 blender_runner.py SCRIPT OUT_DIR              (Python with the bpy module)
    blender -b --factory-startup --python blender_runner.py -- SCRIPT OUT_DIR

It prints one line starting with NOVA_RESULT: followed by JSON:
    {"ok": true, "blender": "5.3.1", "stats": {...}, "warnings": [...], "png": "preview.png",
     "glb": "model.glb", "views": ["view_front.png", "view_side.png", "view_top.png"]}
    {"ok": false, "stage": "script", "error": "<traceback>"}
"""
import json
import math
import os
import sys
import traceback

argv = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else sys.argv[1:]
SCRIPT, OUT = os.path.abspath(argv[0]), os.path.abspath(argv[1])

import bpy  # noqa: E402
from mathutils import Vector  # noqa: E402


def emit(**data):
    sys.stdout.write("\nNOVA_RESULT:" + json.dumps(data) + "\n")
    sys.stdout.flush()


# Start from Blender's normal startup scene (cube, camera, light), like a person would.
bpy.ops.wm.read_factory_settings(use_empty=False)


# ---------------------------------------------------------------- guard rails
# Extra protection on top of the separate user account: the script may not open
# network connections, start programs, load native code, or touch files outside
# Blender's own folders and the job folder.
ALLOWED_READ = [os.path.realpath(p) for p in {sys.prefix, sys.base_prefix, os.path.dirname(bpy.__file__),
                                               os.path.dirname(os.__file__), "/usr/share", "/usr/lib", "/usr/lib64",
                                               "/lib", "/lib64", "/etc/fonts", "/dev/null", "/dev/urandom", OUT}]
ALLOWED_WRITE = [os.path.realpath(OUT), "/dev/null"]
BLOCKED_EVENTS = ("socket.", "subprocess.", "os.system", "os.exec", "os.posix_spawn", "os.spawn", "os.fork",
                  "os.kill", "os.chmod", "os.chown", "ctypes.", "pty.", "shutil.rmtree", "webbrowser.")


def _inside(path, roots):
    try:
        real = os.path.realpath(os.fsdecode(path))
    except Exception:
        return False
    return any(real == r or real.startswith(r.rstrip("/") + "/") for r in roots)


def _guard(event, args):
    if event.startswith(BLOCKED_EVENTS):
        raise PermissionError(f"Nova test runner: '{event}' isn't allowed in model scripts")
    if event == "open" and args and isinstance(args[0], (str, bytes, os.PathLike)):
        mode = args[1] if len(args) > 1 and isinstance(args[1], str) else "r"
        writing = any(c in mode for c in "wax+")
        if not _inside(args[0], ALLOWED_WRITE if writing else ALLOWED_READ + ALLOWED_WRITE):
            raise PermissionError(f"Nova test runner: scripts can't open {args[0]!r}")
    if event in ("os.remove", "os.rename", "os.rmdir", "os.mkdir") and args:
        if not _inside(args[0], ALLOWED_WRITE):
            raise PermissionError(f"Nova test runner: scripts can't change {args[0]!r}")


code = open(SCRIPT, encoding="utf-8").read()
sys.addaudithook(_guard)

# ---------------------------------------------------------------- run the script
try:
    exec(compile(code, "nova_script.py", "exec"), {"__name__": "__main__", "__file__": "nova_script.py"})
except BaseException:  # noqa: BLE001  (also catches SystemExit from the script)
    lines = traceback.format_exc().splitlines()
    # Keep the part that points into the script, which is what the model needs to fix it
    start = next((i for i, l in enumerate(lines) if "nova_script.py" in l), 1)
    emit(ok=False, stage="script", error="\n".join(lines[:1] + lines[start:])[-3500:])
    sys.exit(0)


# ---------------------------------------------------------------- check the result
PARTS = []  # (name, lo, hi) per visible mesh object: framing the preview and spotting loose parts


def scene_stats():
    depsgraph = bpy.context.evaluated_depsgraph_get()
    meshes, verts, faces = 0, 0, 0
    lo, hi = Vector((1e9, 1e9, 1e9)), Vector((-1e9, -1e9, -1e9))
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH" or obj.hide_render:
            continue
        ev = obj.evaluated_get(depsgraph)
        mesh = ev.to_mesh()
        meshes += 1
        verts += len(mesh.vertices)
        faces += len(mesh.polygons)
        olo, ohi = Vector((1e9, 1e9, 1e9)), Vector((-1e9, -1e9, -1e9))
        for v in mesh.vertices:
            w = ev.matrix_world @ v.co
            olo, ohi = Vector(map(min, olo, w)), Vector(map(max, ohi, w))
        if len(mesh.vertices):
            PARTS.append((obj.name, olo, ohi))
            lo, hi = Vector(map(min, lo, olo)), Vector(map(max, hi, ohi))
        ev.to_mesh_clear()
    objs = bpy.context.scene.objects
    return {
        "objects": len(objs),
        "meshes": meshes,
        "vertices": verts,
        "faces": faces,
        "materials": len([m for m in bpy.data.materials if m.users]),
        "lights": len([o for o in objs if o.type == "LIGHT"]),
        "has_camera": bpy.context.scene.camera is not None,
        "size_m": [round(hi[i] - lo[i], 3) for i in range(3)] if meshes else [0, 0, 0],
        "center": [round((hi[i] + lo[i]) / 2, 3) for i in range(3)] if meshes else [0, 0, 0],
        "lowest_z": round(lo.z, 3) if meshes else 0,
        "engine": bpy.app.version_string,
    }


def is_ground(lo_, hi_):
    """A big, flat part (a ground plane or floor slab)."""
    d = hi_ - lo_
    return d.z < 0.02 * max(d.x, d.y, 1e-6) and max(d.x, d.y) > 2.0


def r3(v):
    return [round(x, 3) for x in v]


def checks(stats):
    """Simple automatic checks the review step looks at."""
    warn = []
    sx, sy, sz = stats["size_m"]
    biggest = max(sx, sy, sz)
    if biggest > 500:
        warn.append(f"The model is {biggest:.0f} m across. Check the scale (1 unit = 1 meter).")
    if 0 < biggest < 0.02:
        warn.append(f"The model is only {biggest * 100:.1f} cm across. Check the scale (1 unit = 1 meter).")
    sunk = [(name, lo.z) for name, lo, hi in PARTS if not is_ground(lo, hi) and lo.z < -0.01]
    if sunk:
        names = ", ".join(n for n, _ in sorted(sunk, key=lambda x: x[1])[:5])
        warn.append(f"Parts reach below the ground (z=0) by up to {-min(z for _, z in sunk):.2f} m: {names}")
    # Parts that touch nothing at all and aren't on the ground may be floating by mistake
    tol = max(biggest * 0.01, 0.005)
    loose = []
    for name, lo, hi in PARTS:
        if lo.z <= tol:
            continue
        touching = any(
            other != name and all(lo[i] - tol <= ohi[i] and olo[i] <= hi[i] + tol for i in range(3))
            for other, olo, ohi in PARTS
        )
        if not touching:
            loose.append(name)
    if loose:
        more = f" and {len(loose) - 8} more" if len(loose) > 8 else ""
        warn.append("These parts touch nothing and aren't on the ground (floating?): " + ", ".join(loose[:8]) + more)
    return warn


try:
    stats = scene_stats()
except Exception:
    emit(ok=False, stage="inspect", error=traceback.format_exc()[-3500:])
    sys.exit(0)

if stats["meshes"] == 0:
    emit(ok=False, stage="empty", error="The script ran, but the scene has no visible mesh objects.", stats=stats)
    sys.exit(0)

sys.stderr.flush()
# The biggest parts, with their sizes, so the review can check proportions
parts_sorted = sorted(PARTS, key=lambda p: -(p[2] - p[1]).length)[:60]
stats["parts"] = [{"name": n, "size": r3(hi - lo), "min": r3(lo), "max": r3(hi)} for n, lo, hi in parts_sorted]
result = {"ok": True, "blender": bpy.app.version_string, "stats": stats, "warnings": checks(stats)}

# ---------------------------------------------------------------- export the model (.glb)
try:
    bpy.ops.export_scene.gltf(filepath=os.path.join(OUT, "model.glb"), export_format="GLB",
                              export_apply=True, export_cameras=False, export_lights=False)
    result["glb"] = "model.glb"
except Exception as exc:  # the preview still works without it
    result["glb_error"] = str(exc)[:300]

# ---------------------------------------------------------------- render previews
# Cycles on the CPU (works on servers with no graphics card). One "hero" picture from the
# front-right for the user, plus small front / side / top views for Nova's visual review.
def render(path, width, height, samples):
    scene.render.resolution_x, scene.render.resolution_y = width, height
    scene.cycles.samples = samples
    scene.render.filepath = os.path.join(OUT, path)
    bpy.ops.render.render(write_still=True)


try:
    scene = bpy.context.scene
    parts = [(lo, hi) for _, lo, hi in PARTS if not is_ground(lo, hi)] or [(lo, hi) for _, lo, hi in PARTS]
    flo = Vector(map(min, *[p[0] for p in parts])) if len(parts) > 1 else parts[0][0]
    fhi = Vector(map(max, *[p[1] for p in parts])) if len(parts) > 1 else parts[0][1]
    dims = fhi - flo
    size = max(dims.length * 0.75, 0.05)
    center = (flo + fhi) / 2
    cam_data = bpy.data.cameras.new("NovaPreviewCam")
    cam_data.lens = 50
    cam_data.clip_end = size * 50
    cam = bpy.data.objects.new("NovaPreviewCam", cam_data)
    scene.collection.objects.link(cam)
    scene.camera = cam

    def aim(direction, ortho=False):
        d = Vector(direction).normalized()
        cam.location = center + d * size * 2.4
        up = "Y" if abs(d.z) < 0.99 else "X"
        cam.rotation_euler = (center - cam.location).to_track_quat("-Z", up).to_euler()
        cam_data.type = "ORTHO" if ortho else "PERSP"
        if ortho:
            # Fit the model's outline as seen from this side, with a margin
            if abs(d.z) > 0.99:
                w_, h_ = dims.x, dims.y
            elif abs(d.y) > 0.99:
                w_, h_ = dims.x, dims.z
            else:
                w_, h_ = dims.y, dims.z
            cam_data.ortho_scale = max(w_, h_ * 4 / 3, 0.05) * 1.15

    if stats["lights"] == 0:
        sun = bpy.data.objects.new("NovaPreviewSun", bpy.data.lights.new("NovaPreviewSun", "SUN"))
        sun.data.energy = 3
        sun.rotation_euler = (math.radians(50), 0, math.radians(35))
        scene.collection.objects.link(sun)

    world = scene.world or bpy.data.worlds.new("NovaWorld")
    scene.world = world
    if bpy.app.version < (5, 0, 0):
        world.use_nodes = True
    bg = world.node_tree.nodes.get("Background") if world.node_tree else None
    col = bg.inputs[0].default_value if bg else (1, 1, 1, 1)
    if bg and (0.3 * col[0] + 0.6 * col[1] + 0.1 * col[2]) * bg.inputs[1].default_value < 0.2:
        bg.inputs[0].default_value = (0.62, 0.72, 0.78, 1)
        bg.inputs[1].default_value = 0.6

    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.use_denoising = False
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"

    aim((1.0, -1.25, 0.8))
    render("preview.png", 640, 480, 24)
    result["png"] = "preview.png"

    views = []
    for name, direction in (("front", (0, -1, 0)), ("side", (1, 0, 0)), ("top", (0, 0, 1))):
        try:
            aim(direction, ortho=True)
            render(f"view_{name}.png", 400, 300, 12)
            views.append(f"view_{name}.png")
        except Exception:
            pass
    result["views"] = views
except Exception as exc:
    result["render_error"] = str(exc)[:300]

emit(**result)
