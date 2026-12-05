import * as THREE from 'three';
import { buildLevelGeometry, type LevelShape } from '../game/levelGeometry';

/**
 * Lobby map thumbnails, rendered on demand from the same level JSON the game
 * uses. No GLB and no pre-baked PNG: an iso camera and flat materials give the
 * original look, and the JSON is cached for the real run as well.
 */

const W = 420;
const H = 320;
const BUST = '?v=9'; // keep in sync with Game.CACHE_BUST

interface LevelEntry { n: number; file: string }

let index: Promise<LevelEntry[]> | null = null;
const levels = new Map<number, Promise<LevelShape>>();
const pending = new Map<number, Promise<string>>();

function loadLevel(n: number): Promise<LevelShape> {
  let p = levels.get(n);
  if (!p) {
    if (!index) {
      index = fetch('assets/levels/index.json' + BUST)
        .then(r => r.json())
        .then(j => (j.levels ?? j) as LevelEntry[]);
    }
    p = index.then(list => {
      const entry = list.find(e => e.n === n) ?? list[n - 1];
      return fetch('assets/levels/' + entry.file + BUST).then(r => r.json()) as Promise<LevelShape>;
    });
    levels.set(n, p);
  }
  return p;
}

/** Move the bottom-up readPixels buffer into a top-down canvas, then trim the transparent border. */
function toDataUrl(buf: Uint8Array): string {
  const raw = document.createElement('canvas');
  raw.width = W;
  raw.height = H;
  const ctx = raw.getContext('2d')!;
  const img = ctx.createImageData(W, H);
  for (let y = 0; y < H; y++) {
    img.data.set(buf.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
  }
  ctx.putImageData(img, 0, 0);

  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (img.data[(y * W + x) * 4 + 3] > 8) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) return raw.toDataURL('image/png');

  const out = document.createElement('canvas');
  out.width = x1 - x0 + 1;
  out.height = y1 - y0 + 1;
  out.getContext('2d')!.drawImage(raw, x0, y0, out.width, out.height, 0, 0, out.width, out.height);
  return out.toDataURL('image/png');
}

async function render(n: number, renderer: THREE.WebGLRenderer): Promise<string> {
  const level = await loadLevel(n);
  const scene = new THREE.Scene();
  const model = buildLevelGeometry(level, true);
  const flat: THREE.Material[] = [];
  model.traverse(o => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    const original = mesh.material as THREE.MeshStandardMaterial;
    const material = new THREE.MeshBasicMaterial({ color: original.color.clone() });
    flat.push(material);
    mesh.material = material;
  });
  scene.add(model);

  const box = new THREE.Box3().setFromObject(model);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const span = Math.max(size.x, size.z) * 0.78;
  const camera = new THREE.OrthographicCamera(-span, span, span * H / W, -span * H / W, 0.1, 200);
  camera.position.copy(center).add(new THREE.Vector3(1, 1.15, 1).normalize().multiplyScalar(60));
  camera.lookAt(center);

  const target = new THREE.WebGLRenderTarget(W, H, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    depthBuffer: true,
    stencilBuffer: false,
  });
  target.texture.colorSpace = THREE.SRGBColorSpace;
  target.texture.generateMipmaps = false;

  const prevTarget = renderer.getRenderTarget();
  const prevTone = renderer.toneMapping;
  const prevColor = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  try {
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.setRenderTarget(target);
    renderer.setClearColor(0x000000, 0);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);
    const buf = new Uint8Array(W * H * 4);
    renderer.readRenderTargetPixels(target, 0, 0, W, H, buf);
    return toDataUrl(buf);
  } finally {
    renderer.setRenderTarget(prevTarget);
    renderer.toneMapping = prevTone;
    renderer.setClearColor(prevColor, prevAlpha);
    target.dispose();
    flat.forEach(m => m.dispose());
  }
}

/** Cached Promise for a level thumbnail data URL (1..18). */
export function thumb(n: number, renderer: THREE.WebGLRenderer): Promise<string> {
  let p = pending.get(n);
  if (!p) {
    p = render(n, renderer).catch(e => {
      pending.delete(n);
      throw e;
    });
    pending.set(n, p);
  }
  return p;
}
