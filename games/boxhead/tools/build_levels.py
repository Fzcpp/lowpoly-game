"""Extract all 18 ROOM_Single_* layouts from the SWF into level JSON files."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
XML = (ROOT / "decompiled" / "swf.xml").read_text(encoding="utf-8", errors="ignore")
ASSETS = ROOT / "assets"

LEVELS = [
    (99, "single_01", "BOXY"),
    (104, "single_02", "MAZEY"),
    (113, "single_03", "GLADIATOR"),
    (143, "single_04", "STRIP"),
    (145, "single_05", "TIGHT"),
    (150, "single_06", "COLUMNS"),
    (151, "single_07", "CASTLE"),
    (152, "single_08", "BIG BOXY"),
    (114, "single_09", "RECTY"),
    (115, "single_10", "PATCHY"),
    (120, "single_11", "FOREST BOX"),
    (125, "single_12", "TIGHT 2"),
    (126, "single_13", "MASSIVE"),
    (127, "single_14", "THIN LINE"),
    (128, "single_15", "4 CASTLES"),
    (133, "single_16", "THE STRIPS"),
    (134, "single_17", "BIG ONE"),
    (139, "single_18", "SERIES"),
]

# exported asset id -> name
asset_names = {}
for line in (ROOT / "decompiled" / "export_assets.txt").read_text(encoding="utf-8", errors="ignore").splitlines():
    m = re.match(r"\s*(\d+)\s{2,}(.+)$", line)
    if m:
        asset_names[int(m.group(1))] = m.group(2).strip()

# piece id -> (width, height) from exported sprite PNGs
piece_sizes = {}
for p in (ASSETS / "reference" / "sprites").glob("*.png"):
    m = re.match(r"(\d+)_piece_", p.name)
    if not m:
        continue
    from PIL import Image
    with Image.open(p) as im:
        piece_sizes[int(m.group(1))] = im.size

TYPE = {
    75: "wall_post", 79: "wall_segment", 109: "wall_segment",
    103: "piece", 119: "piece", 124: "piece", 132: "piece",
    138: "piece", 149: "piece",
    82: "player1", 96: "player2", 85: "zombie", 88: "devil",
    91: "barrel", 94: "pickup", 98: "size", 67: "bg", 69: "bg",
}


def sprite_block(sid):
    m = re.search(r'<item type="DefineSpriteTag"[^>]*spriteId="' + str(sid) + r'"[^>]*>', XML)
    if not m:
        return ""
    start = m.start()
    nxt = re.search(r'<item type="DefineSpriteTag"', XML[start + 10:])
    return XML[start:start + 10 + nxt.start()] if nxt else XML[start:start + 300000]


def placements(sid):
    block = sprite_block(sid)
    rows = []
    for tag in re.finditer(r'<item type="PlaceObject[23]Tag"[^>]*>.*?</item>', block, re.S):
        s = tag.group(0)
        cid = re.search(r'characterId="(\d+)"', s)
        matrix = re.search(r'<matrix[^>]*/>', s)
        if not (cid and matrix):
            continue
        attr = matrix.group(0)
        def g(k, d=0.0):
            mm = re.search(k + r'="([-\d.]+)"', attr)
            return float(mm.group(1)) if mm else d
        rows.append({
            "id": int(cid.group(1)),
            "name": asset_names.get(int(cid.group(1)), ""),
            "x": g("translateX") / 20,
            "y": g("translateY") / 20,
            "scaleX": g("scaleX", 1.0),
            "facing": "left" if g("scaleX", 1.0) < 0 else ("hidden" if g("scaleX", 1.0) == 0 else "right"),
        })
    return rows


out_dir = ASSETS / "levels"
out_dir.mkdir(parents=True, exist_ok=True)

for sid, lid, name in LEVELS:
    rows = [r for r in placements(sid) if r["id"] in TYPE]
    walls = []
    for r in rows:
        if r["id"] in (75, 79, 109, 103, 119, 124, 132, 138, 149):
            w, h = piece_sizes.get(r["id"], (64, 64))
            walls.append({
                "id": r["name"] or f"piece_{r['id']}",
                "x": round(r["x"] - w / 2, 2),
                "y": round(r["y"] - h / 2, 2),
                "w": w,
                "h": h,
            })

    def picks(kind):
        return [{"x": round(r["x"], 2), "y": round(r["y"], 2), "facing": r["facing"]}
                for r in rows if TYPE[r["id"]] == kind]

    data = {
        "id": lid,
        "name": name,
        "mode": "single",
        "sourceAsset": f"ROOM_Single_{sid:04d}",
        "sourceId": sid,
        "size": {"w": 704, "h": 576},
        "grid": 32,
        "walls": walls,
        "spawns": {
            "player1": picks("player1"),
            "player2": picks("player2"),
            "zombie": picks("zombie"),
            "devil": picks("devil"),
        },
        "barrels": picks("barrel"),
        "pickups": picks("pickup"),
        "wall_posts": picks("wall_post"),
        "wall_segments": picks("wall_segment"),
    }
    slug = name.lower().replace(" ", "_")
    path = out_dir / f"{lid}_{slug}.json"
    path.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    print(f"{lid:10} {name:12} placements={len(rows):3} walls={len(walls):3} barrels={len(data['barrels']):3} -> {path.name}")

print(f"generated {len(LEVELS)} levels")
