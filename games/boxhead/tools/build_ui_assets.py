"""Build transparent character portraits and map thumbnails for the lobby UI."""
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parents[1]
GEN = ROOT / 'assets' / 'models' / 'generated'
OUT_CHAR = ROOT / 'assets' / 'portraits'
OUT_MAP = ROOT / 'assets' / 'level-thumbs'
OUT_CHAR.mkdir(parents=True, exist_ok=True)
OUT_MAP.mkdir(parents=True, exist_ok=True)


def clean(im: Image.Image, crop_top=0):
    im = im.convert('RGBA')
    if crop_top:
        im = im.crop((0, crop_top, im.width, im.height))
    px = im.load()
    w, h = im.size
    for y in range(h):
        for x in range(w):
            r, g, b, a = px[x, y]
            if min(r, g, b) > 224 and (max(r, g, b) - min(r, g, b)) < 26:
                px[x, y] = (r, g, b, 0)
    bbox = im.getbbox()
    return im.crop(bbox) if bbox else im


for p in GEN.glob('char_*.png'):
    im = clean(Image.open(p), crop_top=28)
    im.thumbnail((360, 360))
    im.save(OUT_CHAR / p.name)
    print('portrait', p.name, im.size)

for p in GEN.glob('level_*_scene.png'):
    im = clean(Image.open(p), crop_top=28)
    im.thumbnail((420, 320))
    im.save(OUT_MAP / p.name.replace('_scene', ''))
    print('map', p.name, im.size)
