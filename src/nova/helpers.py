import bpy, bmesh, math, random
from mathutils import Vector

# ---- Nova helpers (work in Blender 4.2 LTS through 5.x) ----

def clear_scene():
    """Remove everything so the script can be run again and again."""
    if bpy.context.object and bpy.context.object.mode != "OBJECT":
        bpy.ops.object.mode_set(mode="OBJECT")
    for obj in list(bpy.data.objects):
        bpy.data.objects.remove(obj, do_unlink=True)
    for coll in list(bpy.data.collections):
        bpy.data.collections.remove(coll)
    for data in (bpy.data.meshes, bpy.data.curves, bpy.data.materials, bpy.data.lights,
                 bpy.data.cameras, bpy.data.node_groups, bpy.data.images):
        for block in list(data):
            if block.users == 0:
                data.remove(block)

def new_collection(name):
    coll = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(coll)
    return coll

def hex_color(h):
    """'#c0392b' -> linear RGB (what Blender uses), so colors look like the hex code."""
    h = h.lstrip("#")
    srgb = [int(h[i:i + 2], 16) / 255 for i in (0, 2, 4)]
    return tuple(c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4 for c in srgb)

def set_input(node, names, value):
    """Set the first input that exists (input names differ between Blender versions)."""
    for name in ([names] if isinstance(names, str) else names):
        sock = node.inputs.get(name)
        if sock is not None:
            sock.default_value = value
            return sock
    return None

def make_material(name, color, roughness=0.5, metallic=0.0, emission=None, emission_strength=0.0,
                  alpha=1.0, transmission=0.0, ior=1.45):
    """Principled BSDF material. color: linear RGB tuple, e.g. hex_color('#8b5a2b')."""
    mat = bpy.data.materials.new(name)
    if bpy.app.version < (5, 0, 0):
        mat.use_nodes = True
    bsdf = mat.node_tree.nodes.get("Principled BSDF")
    set_input(bsdf, "Base Color", (*color, 1.0))
    set_input(bsdf, "Roughness", roughness)
    set_input(bsdf, "Metallic", metallic)
    set_input(bsdf, "IOR", ior)
    if transmission:
        set_input(bsdf, ["Transmission Weight", "Transmission"], transmission)
    if emission is not None:
        set_input(bsdf, ["Emission Color", "Emission"], (*emission, 1.0))
        set_input(bsdf, "Emission Strength", emission_strength)
    if alpha < 1.0:
        set_input(bsdf, "Alpha", alpha)
        if hasattr(mat, "surface_render_method"):
            mat.surface_render_method = "BLENDED"
    mat.diffuse_color = (*color, alpha)  # color in the solid viewport
    return mat

def link_object(name, data, collection, location=(0, 0, 0), rotation=(0, 0, 0), material=None):
    obj = bpy.data.objects.new(name, data)
    obj.location = location
    obj.rotation_euler = rotation
    collection.objects.link(obj)
    if material is not None and hasattr(data, "materials"):
        data.materials.append(material)
    return obj

def mesh_from_bmesh(name, bm):
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    return mesh

def add_box(name, size, location, collection, material=None, bevel=0.0, rotation=(0, 0, 0)):
    """Box with full dimensions size=(x, y, z), centered on location."""
    bm = bmesh.new()
    bmesh.ops.create_cube(bm, size=1.0)
    bmesh.ops.scale(bm, vec=Vector(size), verts=bm.verts)
    obj = link_object(name, mesh_from_bmesh(name, bm), collection, location, rotation, material)
    if bevel > 0:
        add_bevel(obj, bevel)
    return obj

def add_cylinder(name, radius, depth, location, collection, material=None, segments=32,
                 radius_top=None, rotation=(0, 0, 0), smooth=True):
    """Cylinder (or cone/frustum with radius_top) along Z, centered on location."""
    bm = bmesh.new()
    bmesh.ops.create_cone(bm, cap_ends=True, segments=segments, radius1=radius,
                          radius2=radius if radius_top is None else radius_top, depth=depth)
    obj = link_object(name, mesh_from_bmesh(name, bm), collection, location, rotation, material)
    if smooth:
        shade_smooth(obj)
    return obj

def add_sphere(name, radius, location, collection, material=None, segments=32, rings=16, scale=(1, 1, 1)):
    bm = bmesh.new()
    bmesh.ops.create_uvsphere(bm, u_segments=segments, v_segments=rings, radius=radius)
    obj = link_object(name, mesh_from_bmesh(name, bm), collection, location, material=material)
    obj.scale = scale
    shade_smooth(obj, angle=80)
    return obj

def add_mesh(name, verts, faces, collection, material=None, location=(0, 0, 0)):
    """Custom shape from explicit vertices and faces (faces list vertex indices, counter-clockwise
    seen from outside so normals point out)."""
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata([tuple(v) for v in verts], [], [tuple(f) for f in faces])
    mesh.validate()
    mesh.update()
    return link_object(name, mesh, collection, location, material=material)

def add_prism(name, profile, length, collection, material=None, axis="X", location=(0, 0, 0)):
    """Extrude a 2D profile [(u, v), ...] (counter-clockwise) along an axis, centered on location.
    axis="X": profile is in the Y-Z plane (u=y, v=z) — e.g. a gable roof whose ridge runs along X.
    axis="Y": profile is in the X-Z plane (u=x, v=z). axis="Z": profile is in the X-Y plane."""
    n, h = len(profile), length / 2
    if axis == "X":
        ring = lambda s: [(s * h, u, v) for u, v in profile]
    elif axis == "Y":
        ring = lambda s: [(u, -s * h, v) for u, v in profile]
    else:
        ring = lambda s: [(u, v, s * h) for u, v in profile]
    verts = ring(-1) + ring(1)
    faces = [tuple(reversed(range(n))), tuple(range(n, 2 * n))]
    faces += [(i, (i + 1) % n, n + (i + 1) % n, n + i) for i in range(n)]
    obj = add_mesh(name, verts, faces, collection, material, location)
    recalc_normals(obj)
    return obj

def recalc_normals(obj):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    bm.to_mesh(obj.data)
    bm.free()

def shade_smooth(obj, angle=30):
    """Smooth shading that keeps edges sharper than `angle` degrees crisp."""
    mesh = obj.data
    if hasattr(mesh, "set_sharp_from_angle"):        # Blender 4.1+
        mesh.shade_smooth()
        mesh.set_sharp_from_angle(angle=math.radians(angle))
    else:                                            # Blender 4.0 and older
        for poly in mesh.polygons:
            poly.use_smooth = True
        mesh.use_auto_smooth = True
        mesh.auto_smooth_angle = math.radians(angle)

def add_bevel(obj, width, segments=3, angle=30):
    mod = obj.modifiers.new("Bevel", "BEVEL")
    mod.width = width
    mod.segments = segments
    mod.limit_method = "ANGLE"
    mod.angle_limit = math.radians(angle)
    return mod

def add_array(obj, count, offset):
    """Repeat obj `count` times, each copy moved by offset=(x, y, z) meters."""
    mod = obj.modifiers.new("Array", "ARRAY")
    mod.count = count
    mod.use_relative_offset = False
    mod.use_constant_offset = True
    mod.constant_offset_displace = offset
    return mod

def cut_hole(target, cutter):
    """Boolean difference: cut `cutter`'s shape out of `target`, then hide the cutter."""
    mod = target.modifiers.new("Cut " + cutter.name, "BOOLEAN")
    mod.operation = "DIFFERENCE"
    mod.solver = "EXACT"
    mod.object = cutter
    cutter.hide_render = True
    cutter.hide_viewport = True
    cutter.display_type = "WIRE"
    return mod

def parent_to(children, parent):
    for child in children:
        child.parent = parent
        child.matrix_parent_inverse = parent.matrix_world.inverted()

def add_camera_and_lights(collection, center, size):
    """Camera looking at `center` from the front-right, a key light and a soft fill.
    size: the model's largest dimension in meters."""
    target = bpy.data.objects.new("Camera Target", None)
    target.location = center
    collection.objects.link(target)
    cam = link_object("Camera", bpy.data.cameras.new("Camera"), collection,
                      location=Vector(center) + Vector((1.6, -2.2, 1.1)) * size * 1.1)
    cam.data.lens = 50
    cam.data.clip_end = max(100, size * 50)
    track = cam.constraints.new("TRACK_TO")
    track.target = target
    track.track_axis = "TRACK_NEGATIVE_Z"
    track.up_axis = "UP_Y"
    bpy.context.scene.camera = cam
    key = link_object("Key Light", bpy.data.lights.new("Key Light", "SUN"), collection,
                      rotation=(math.radians(50), math.radians(10), math.radians(30)))
    key.data.energy = 3.5
    key.data.angle = math.radians(5)
    fill = link_object("Fill Light", bpy.data.lights.new("Fill Light", "AREA"), collection,
                       location=Vector(center) + Vector((-2.0, -1.5, 1.5)) * size)
    fill.data.size = size * 1.5
    fill.data.energy = 150 * size * size
    fill_track = fill.constraints.new("TRACK_TO")
    fill_track.target = target
    fill_track.track_axis = "TRACK_NEGATIVE_Z"
    fill_track.up_axis = "UP_Y"
    return cam

# ---- end of helpers ----
