"""Rebuild level walls by reading the original ROOM_Single_* design images.

The design sprites contain blue wall bodies with white caps and gray posts.
We detect those pixels, rasterise them onto the level grid, and merge runs into
rectangles. This replaces the earlier per-sprite-size guesswork.
"""
import json
import re
from pathlib import Path

from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
LEVELS_DIR = ROOT / 'assets' / 'levels'
SPRITES = ROOT / 'decompiled' / 'sprites'

LEVEL_SPRITES = {
    1: 99, 2: 104, 3: 113, 4: 143, 5: 145, 6: 150, 7: 151, 8: 152,
    9: 114, 10: 115, 11: 120, 12: 125, 13: 126, 14: 127, 15: 128,
    16: 133, 17: 134, 18: 139,
}
GRID = 32


def design_image(sid):
    for d in SPRITES.iterdir():
        if d.is_dir() and d.name.startswith(f'DefineSprite_{sid}_ROOM_Single_'):
            f = d / '1.png'
            if f.exists():
                return Image.open(f).convert('RGB')
    return None


def red_bbox(im):
    px = im.load()
    w, h = im.size
    xs, ys = [], []
    for y in range(h):
        for x in range(w):
            r, g, b = px[x, y]
            if r > 200 and g < 90 and b < 90:
                xs.append(x); ys.append(y)
    if not xs:
        return (0, 0, w - 1, h - 1)
    return (min(xs), min(ys), max(xs), max(ys))


def is_wall(r, g, b):
    # blue/purple wall body (and its darker shading)
    if b > 110 and b > r + 45 and g < 150:
        return True
    # white cap
    if r > 235 and g > 235 and b > 235:
        return True
    return False


def build_mask(im, box, cols, rows):
    x0, y0, x1, y1 = box
    iw, ih = x1 - x0 + 1, y1 - y0 + 1
    px = im.load()
    mask = [[False] * cols for _ in range(rows)]
    cw, ch = iw / cols, ih / rows
    for ry in range(rows):
        sy0 = y0 + int(ry * ch)
        sy1 = min(y1 + 1, y0 + int((ry + 1) * ch))
        for rx in range(cols):
            sx0 = x0 + int(rx * cw)
            sx1 = min(x1 + 1, x0 + int((rx + 1) * cw))
            hits = 0
            total = 0
            for y in range(sy0, sy1, 2):
                for x in range(sx0, sx1, 2):
                    total += 1
                    if is_wall(*px[x, y]):
                        hits += 1
            mask[ry][rx] = total > 0 and hits / total > 0.35
    return mask


def rects_from_mask(mask, cols, rows):
    rects = []
    used = [[False] * cols for _ in range(rows)]
    for y in range(rows):
        x = 0
        while x < cols:
            if not mask[y][x] or used[y][x]:
                x += 1
                continue
            x2 = x
            while x2 < cols and mask[y][x2] and not used[y][x2]:
                x2 += 1
            # extend downward while the same run stays solid
            y2 = y + 1
            while y2 < rows and all(mask[y2][xx] and not used[y2][xx] for xx in range(x, x2)):
                y2 += 1
            for yy in range(y, y2):
                for xx in range(x, x2):
                    used[yy][xx] = True
            rects.append({'x': x * GRID, 'y': y * GRID, 'w': (x2 - x) * GRID, 'h': (y2 - y) * GRID})
            x = x2
    return rects


for n, sid in LEVEL_SPRITES.items():
    if n == 1:
        continue  # BOXY is hand-tuned; do not overwrite it.
    path = LEVELS_DIR / f'single_{n:02d}_*.json'
    files = list(LEVELS_DIR.glob(f'single_{n:02d}_*.json'))
    if not files:
        continue
    p = files[0]
    d = json.loads(p.read_text(encoding='utf-8'))
    im = design_image(sid)
    if im is None:
        print('missing image', n, sid)
        continue
    box = red_bbox(im)
    iw, ih = box[2] - box[0] + 1, box[3] - box[1] + 1
    cols = max(1, round(iw / GRID))
    rows = max(1, round(ih / GRID))
    size_w, size_h = cols * GRID, rows * GRID
    mask = build_mask(im, box, cols, rows)
    rects = rects_from_mask(mask, cols, rows)
    d['size'] = {'w': size_w, 'h': size_h}
    d['walls'] = rects
    d['wallSource'] = 'design-image grid extraction'
    p.write_text(json.dumps(d, indent=2, ensure_ascii=False) + '\n', encoding='utf-8')
    print(f'{n:02} {d["name"]:12} size={size_w}x{size_h} rects={len(rects)}')
