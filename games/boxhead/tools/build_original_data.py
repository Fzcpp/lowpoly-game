"""Build machine-readable original-mechanics data from resolved AS2 sources."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
AS = ROOT / "decompiled" / "as_resolved"
OUT = ROOT / "decompiled" / "extracted"
OUT.mkdir(parents=True, exist_ok=True)

# --- upgrade table -----------------------------------------------------------
text = (AS / "__Packages" / "World" / "CUpgrades.as").read_text(encoding="utf-8", errors="ignore")
pat = re.compile(
    r'AddToMultipliers\((\d+),\s*\{mClassID:"([^"]+)",mProp:"([^"]+)",mValue:([^,}]+),mName:"([^"]+)"\}\)'
)
upgrades = []
for m in pat.finditer(text):
    raw = m.group(4).strip()
    if raw == "true":
        value = True
    elif raw.startswith('"'):
        value = raw.strip('"')
    else:
        try:
            value = float(raw)
        except ValueError:
            value = raw
    upgrades.append({
        "kills": int(m.group(1)),
        "classId": m.group(2),
        "prop": m.group(3),
        "value": value,
        "name": m.group(5),
    })
(OUT / "upgrades.json").write_text(json.dumps(upgrades, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

# --- stats (hand-verified from resolved sources) -----------------------------
stats = {
    "$source": "decompiled/as_resolved/** (JPEXS 26.6.0)",
    "player": {
        "life": 200, "speed": 0.16, "mass": 2, "height": 1.5,
        "invincibleFrames": 200, "respawnInvincibleFrames": 25,
        "source": "CThing_Creature_Player.as / CThing_Creature.as",
    },
    "zombie": {
        "life": 100, "speed": 0.02, "damage": 50, "score": 100, "height": 1.5,
        "source": "CThing_Creature_Zombie.as + CThing_Creature.as",
    },
    "devil": {
        "life": 1000, "speed": 0.04, "score": 1000, "height": 1.5,
        "source": "CThing_Creature_Devil.as",
    },
    "weapons": {
        "pistol": {"damage": 26, "fireRateFrames": 8, "ammo": 999999, "infinite": True, "range": 8},
        "shotgun": {"damage": 51, "fireRateFrames": 12, "ammo": 20, "range": 7, "wideShot": 0},
        "uzi": {"damage": None, "fireRateFrames": 10, "ammo": 100, "range": None},
        "railgun": {"damage": 100, "fireRateFrames": 5, "ammo": 15, "range": 10, "pierce": True},
        "grenade": {"damage": 150, "fireRateFrames": 12, "ammo": 20, "range": 6},
        "rocket": {"damage": 250, "fireRateFrames": 12, "ammo": 20},
        "mine": {"damage": None, "fireRateFrames": 10, "ammo": 10},
        "barrelWeapon": {"damage": 150, "fireRateFrames": 1, "ammo": 10},
        "fakeWall": {"damage": 100, "fireRateFrames": 1, "ammo": 5},
    },
    "weaponBase": {"fireRateFrames": 10, "infiniteAmmoValue": 999999},
    "world": {"spawnDistMin": 4},
    "fps": 50,
    "difficulty": {
        "beginner": {"startLevel": 1, "startMultiplier": 1},
        "intermediate": {"startLevel": 10, "startMultiplier": 10},
        "expert": {"startLevel": 20, "startMultiplier": 30},
        "nightmare": {"startLevel": 35, "startMultiplier": 50},
        "deathmatch": {"startLevel": 1, "startMultiplier": 200},
    },
}
(OUT / "original_stats.json").write_text(json.dumps(stats, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

print(f"upgrades: {len(upgrades)} -> {OUT / 'upgrades.json'}")
print(f"stats -> {OUT / 'original_stats.json'}")
