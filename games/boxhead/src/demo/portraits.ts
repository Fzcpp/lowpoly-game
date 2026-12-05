import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * Character portraits rendered on demand from the same GLBs the menu stage
 * loads. Replaces assets/portraits/*.png so the lobby, fallback art and HUD
 * faces need no image downloads at all.
 */

const W = 180;
const H = 420;
const BUST = '?v=9'; // keep in sync with Game.CACHE_BUST

const pending = new Map<string, Promise<string>>();

/** Flip bottom-up readPixels into a top-down canvas and trim the transparent border. */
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

async function render(id: string, renderer: THREE.WebGLRenderer): Promise<string> {
  const gltf = await new GLTFLoader().loadAsync(`assets/models/generated/char_${id}.glb${BUST}`);
  const scene = new THREE.Scene();
  scene.add(gltf.scene);

  // The source portraits are lit forma renders: bright top faces and dark blue
  // sides. A soft ambient plus a high key light reproduces that flat look.
  scene.add(new THREE.AmbientLight(0xffffff, 1.2));
  const key = new THREE.DirectionalLight(0xffffff, 2.0);
  key.position.set(2.2, 5, 3.6);
  scene.add(key);
  const rim = new THREE.DirectionalLight(0x8fa8ff, 0.45);
  rim.position.set(-3, 1.5, -2);
  scene.add(rim);

  const camera = new THREE.PerspectiveCamera(26, W / H, 0.1, 100);
  camera.position.set(0.1, 1.32, 4.6);
  camera.lookAt(0, 0.92, 0);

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
  }
}

/** Cached Promise for a character portrait data URL ('swat', 'gijoe', ...). */
export function portrait(id: string, renderer: THREE.WebGLRenderer): Promise<string> {
  let p = pending.get(id);
  if (!p) {
    p = render(id, renderer).catch(e => {
      pending.delete(id);
      throw e;
    });
    pending.set(id, p);
  }
  return p;
}
