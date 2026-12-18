
# ---- Cozy log cabin ----
clear_scene()
col = new_collection("Cabin")

W, D, H = 4.0, 3.0, 2.4           # walls: width (x), depth (y), height (z)
OVERHANG = 0.35                   # roof overhang on every side
PITCH = math.radians(38)          # roof slope
ROOF_T = 0.12                     # roof thickness

wood = make_material("Log Wood", hex_color("#8a5a35"), roughness=0.75)
roof_mat = make_material("Roof Shingles", hex_color("#5b3a3a"), roughness=0.85)
stone = make_material("Stone", hex_color("#8d8a84"), roughness=0.9)
trim = make_material("Window Trim", hex_color("#efe6d2"), roughness=0.6)
glass = make_material("Window Glass", hex_color("#ffd89a"), roughness=0.1, emission=hex_color("#ffcf80"), emission_strength=1.5)
door_mat = make_material("Door", hex_color("#4d2f1c"), roughness=0.6)
grass = make_material("Grass", hex_color("#5f7f3a"), roughness=1.0)
leaf = make_material("Pine Needles", hex_color("#2f5a3a"), roughness=0.9)
bark = make_material("Bark", hex_color("#4a3322"), roughness=0.95)

add_box("Ground", (18, 18, 0.1), (0, 0, -0.05), col, grass)
add_box("Stone Base", (W + 0.1, D + 0.1, 0.3), (0, 0, 0.15), col, stone, bevel=0.02)
add_box("Walls", (W, D, H - 0.3), (0, 0, 0.3 + (H - 0.3) / 2), col, wood, bevel=0.015)

# Gable roof: two sloped slabs meeting at a ridge along X
half_span = D / 2 + OVERHANG
rise = (D / 2) * math.tan(PITCH)
ridge_z = H + rise
eave_drop = OVERHANG * math.tan(PITCH)
eave_z = H - eave_drop
slab_len = W + 2 * OVERHANG
t_v = ROOF_T / math.cos(PITCH)    # vertical thickness of a sloped slab
roof_profile = [(-half_span, eave_z), (0, ridge_z), (half_span, eave_z),
                (half_span, eave_z + t_v), (0, ridge_z + t_v), (-half_span, eave_z + t_v)]
add_prism("Roof", roof_profile, slab_len, col, roof_mat, axis="X")
# Triangle gables close the walls up to the roof
gable_profile = [(-D / 2, H), (D / 2, H), (0, ridge_z)]
add_prism("Gables", gable_profile, W, col, wood, axis="X")

# Chimney through the back slope
cx, cy = W * 0.28, D * 0.22
chim_top = ridge_z + 0.5
add_box("Chimney", (0.5, 0.5, chim_top - 1.0), (cx, cy, 1.0 + (chim_top - 1.0) / 2), col, stone, bevel=0.02)

# Door on the front (-Y) wall
door_w, door_h = 0.9, 2.0
door_x = -W * 0.18
add_box("Door", (door_w, 0.06, door_h), (door_x, -D / 2 - 0.03, 0.3 + door_h / 2), col, door_mat, bevel=0.01)
add_sphere("Door Knob", 0.04, (door_x + door_w * 0.35, -D / 2 - 0.09, 1.3), col, trim, segments=16, rings=8)

# Windows: glass pane with a trim frame, front and sides
def window(name, center, facing):
    w, h, depth = 0.9, 0.8, 0.06
    if facing == "front":
        pane = add_box(name + " Glass", (w, 0.02, h), center, col, glass)
        frame = add_box(name + " Frame", (w + 0.16, depth, h + 0.16), (center[0], center[1] + 0.02, center[2]), col, trim, bevel=0.01)
    else:
        pane = add_box(name + " Glass", (0.02, w, h), center, col, glass)
        frame = add_box(name + " Frame", (depth, w + 0.16, h + 0.16), (center[0] - 0.02 * (1 if center[0] > 0 else -1), center[1], center[2]), col, trim, bevel=0.01)
    return pane, frame

window("Front Window", (W * 0.22, -D / 2 - 0.02, 1.55), "front")
window("Side Window", (W / 2 + 0.02, 0, 1.55), "side")

# Porch step
add_box("Porch Step", (1.4, 0.6, 0.3), (door_x, -D / 2 - 0.35, 0.15), col, stone, bevel=0.02)

# Pine trees
def pine(name, x, y, height):
    trunk_h = height * 0.22
    add_cylinder(name + " Trunk", height * 0.05, trunk_h, (x, y, trunk_h / 2), col, bark, segments=12)
    tiers = 3
    for i in range(tiers):
        r = height * (0.28 - i * 0.07)
        h = height * 0.38
        z = trunk_h * 0.8 + i * height * 0.22 + h / 2
        add_cylinder(f"{name} Foliage {i + 1}", r, h, (x, y, z), col, leaf, segments=16, radius_top=0.0, smooth=False)

pine("Pine A", 4.6, 1.6, 4.2)
pine("Pine B", -4.4, 2.6, 3.4)
pine("Pine C", 3.6, 4.4, 3.0)

add_camera_and_lights(col, (0, 0, 1.6), 6.0)
