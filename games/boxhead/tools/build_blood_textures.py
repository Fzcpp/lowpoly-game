"""Generate original blood-splat decal textures for the 3D remake.

The look is deliberately close to the original game's flat red splat:
one large, slightly lobed blob with a handful of small satellite drops,
rendered supersampled and then downscaled for clean edges.
"""
import math
import random
from pathlib import Path

from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "assets" / "blood"
OUT.mkdir(parents=True, exist_ok=True)

SIZE = 256
SS = 4
CANVAS = SIZE * SS


def make_splat(rng, index, pool=False):
    img = Image.new("RGBA", (CANVAS, CANVAS), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    cx = cy = CANVAS / 2

    base = (
        rng.randint(198, 226),
        rng.randint(30, 50),
        rng.randint(28, 48),
        255,
    )
    radius = CANVAS * (0.365 if pool else 0.335)

    # One continuous lobed silhouette, not a pile of separate circles.
    lobes = rng.randint(3, 6)
    phase = rng.random() * math.tau
    points = []
    for i in range(96):
        a = i / 96 * math.tau
        wobble = 0.07 * math.sin(a * (lobes * 2) + phase)
        wobble += 0.045 * math.sin(a * 7 - phase * 1.7)
        r = radius * (0.82 + 0.13 * math.sin(a * lobes + phase) + wobble + rng.uniform(-0.025, 0.025))
        points.append((cx + math.cos(a) * r, cy + math.sin(a) * r))
    d.polygon(points, fill=base)

    # Side lobes keep the outline irregular.
    for _ in range(rng.randint(3, 6) if pool else rng.randint(2, 4)):
        a = rng.random() * math.tau
        dist = radius * rng.uniform(0.55, 0.9)
        rr = radius * rng.uniform(0.12, 0.24)
        x = cx + math.cos(a) * dist
        y = cy + math.sin(a) * dist
        d.ellipse([x - rr, y - rr * rng.uniform(0.8, 1.15), x + rr, y + rr * rng.uniform(0.8, 1.15)], fill=base)

    # Small drops close to the main splat.
    for _ in range(20 if pool else 14):
        a = rng.random() * math.tau
        dist = radius * rng.uniform(1.02, 1.38)
        r = CANVAS * rng.uniform(0.003, 0.014) if rng.random() < 0.8 else CANVAS * rng.uniform(0.012, 0.022)
        x = cx + math.cos(a) * dist
        y = cy + math.sin(a) * dist
        if rng.random() < 0.18:
            # Short directional drop, never a long thin line.
            ex = x + math.cos(a) * r * 1.7
            ey = y + math.sin(a) * r * 1.7
            d.ellipse([min(x, ex) - r, min(y, ey) - r, max(x, ex) + r, max(y, ey) + r], fill=base)
        else:
            d.ellipse([x - r, y - r, x + r, y + r], fill=base)

    img = img.resize((SIZE, SIZE), Image.LANCZOS)
    if pool:
        img.save(OUT / "blood_pool.png")
    else:
        img.save(OUT / f"blood_{index:02d}.png")


for i in range(1, 7):
    make_splat(random.Random(4400 + i), i, pool=False)
make_splat(random.Random(5500), 0, pool=True)
print("wrote", len(list(OUT.glob("*.png"))), "blood textures")
