"""Generate one forma scene script per extracted level.

Note: the forma -> glTF export maps authoring +Y to glTF -Z. `Game.build()`
compensates with `scene.scale.z = -1` when loading these GLBs; do not also
negate `cy` here or the walls will be mirrored back out of alignment.
"""
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
LEVELS = ROOT / 'assets' / 'levels'
SRC = ROOT / 'assets' / 'models' / 'src'
SRC.mkdir(parents=True, exist_ok=True)
OVR = ROOT / 'assets' / 'overrides.json'

overrides = json.loads(OVR.read_text(encoding='utf-8'))
custom = overrides.setdefault('_custom', [])
existing = {e['id'] for e in custom}

for p in sorted(LEVELS.glob('single_*.json')):
    d = json.loads(p.read_text(encoding='utf-8'))
    n = d['id'].split('_')[1]
    w = d['size']['w'] / 100
    h = d['size']['h'] / 100
    lines = [f"floor = box({w:.2f}, {h:.2f}, 0.10) | move(0, 0, -0.05) | mat(\"floor\", color=(0.86, 0.80, 0.71), roughness=0.95)"]
    for i, wall in enumerate(d['walls'][:250]):
        cx = (wall['x'] + wall['w'] / 2) / 100 - w / 2
        cy = (wall['y'] + wall['h'] / 2) / 100 - h / 2
        ww = max(wall['w'] / 100, 0.08)
        hh = max(wall['h'] / 100, 0.08)
        lines.append(
            f"wall_{i} = box({ww:.2f}, {hh:.2f}, 1.20) | move({cx:.3f}, {cy:.3f}, 0.60) "
            f"| mat(\"wall_blue\", color=(0.27, 0.27, 0.75), roughness=0.7)"
        )
        lines.append(
            f"cap_{i} = box({ww:.2f}, {hh:.2f}, 0.04) | move({cx:.3f}, {cy:.3f}, 1.22) "
            f"| mat(\"cap_white\", color=(0.95, 0.95, 0.95), roughness=0.6)"
        )
    sid = f"level_{n}_scene"
    (SRC / f'{sid}.forma').write_text('\n'.join(lines) + '\n', encoding='utf-8')
    if sid not in existing:
        custom.append({
            'id': sid,
            'displayName': f'Level {int(n)} {d["name"]} 3D 场景',
            'category': 'level_scene',
            'source': {'type': 'original', 'assetId': None, 'file': ''},
            'model': {
                'script': f'models/src/{sid}.forma',
                'output': f'models/generated/{sid}.glb',
                'status': 'built', 'view': 'iso', 'size': 512,
            },
            'priority': 'P1',
            'notes': '按关卡 JSON 墙体生成的 3D 场景。',
        })
        existing.add(sid)

OVR.write_text(json.dumps(overrides, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
print(f'generated {len(list(LEVELS.glob("single_*.json")))} level forma scripts')
