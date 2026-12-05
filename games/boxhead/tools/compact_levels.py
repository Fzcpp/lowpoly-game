"""Strip unused metadata from level JSON to shrink the deploy payload.

Only id/name/size/walls/spawns/barrels/pickups are read at runtime; the
extraction metadata and decorative fields stay in git history and in the
generator scripts, not in the files shipped to the browser.
"""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEVELS = ROOT / "assets" / "levels"
SPAWN_KEYS = ("x", "y", "facing")


def point(p):
    return {k: (v if k == "facing" else round(float(v), 2)) for k, v in p.items() if k in SPAWN_KEYS}


def wall(w):
    return {k: round(float(w[k]), 2) for k in ("x", "y", "w", "h")}


total_before = total_after = 0
for path in sorted(LEVELS.glob("single_*.json")):
    before = path.stat().st_size
    d = json.loads(path.read_text(encoding="utf-8"))
    out = {
        "id": d["id"],
        "name": d["name"],
        "size": {k: round(float(v), 2) for k, v in d["size"].items()},
        "walls": [wall(w) for w in d["walls"]],
        "spawns": {k: [point(p) for p in v] for k, v in d["spawns"].items()},
        "barrels": [point(p) for p in d.get("barrels", [])],
        "pickups": [point(p) for p in d.get("pickups", [])],
    }
    text = json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n"
    path.write_text(text, encoding="utf-8")
    total_before += before
    total_after += len(text.encode("utf-8"))

print(f"levels: {total_before // 1024} KB -> {total_after // 1024} KB")
