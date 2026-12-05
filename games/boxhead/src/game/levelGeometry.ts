import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

/**
 * The level GLBs are just boxes generated from the level JSON by
 * tools/gen_level_models.py: a floor slab, one box per wall and a white cap on
 * top. Building them here directly removes 18 GLB downloads and the Z-mirror /
 * winding repair that loading them needed.
 */

export interface LevelShape {
  size: { w: number; h: number };
  walls: Array<{ x: number; y: number; w: number; h: number }>;
}

// Linear-space values from the exported GLB baseColorFactor.
const FLOOR = [0.7105666399, 0.6038274169, 0.4623613954] as const;
const WALL = [0.0592535213, 0.0592535213, 0.5225216150] as const;
const CAP = [0.8900054693, 0.8900054693, 0.8900054693] as const;

const rgba = (c: readonly [number, number, number]) => new THREE.Color().setRGB(c[0], c[1], c[2]);

/** `mirrorZ` reproduces the raw forma coordinates used by the thumbnail renderer. */
export function buildLevelGeometry(level: LevelShape, mirrorZ: boolean): THREE.Group {
  const w = level.size.w / 100;
  const h = level.size.h / 100;

  const matFloor = new THREE.MeshStandardMaterial({ color: rgba(FLOOR), roughness: 0.95 });
  matFloor.name = 'floor';
  const matWall = new THREE.MeshStandardMaterial({ color: rgba(WALL), roughness: 0.7 });
  matWall.name = 'wall_blue';
  const matCap = new THREE.MeshStandardMaterial({ color: rgba(CAP), roughness: 0.6 });
  matCap.name = 'cap_white';

  const group = new THREE.Group();
  group.name = 'level_geometry';

  const floorGeo = new THREE.BoxGeometry(w, 0.10, h);
  floorGeo.translate(0, -0.05, 0);
  const floor = new THREE.Mesh(floorGeo, matFloor);
  floor.name = 'floor';
  group.add(floor);

  // The generator capped walls at 250; keep the same silhouette as the GLBs.
  const wallGeos: THREE.BufferGeometry[] = [];
  const capGeos: THREE.BufferGeometry[] = [];
  for (const wl of level.walls.slice(0, 250)) {
    const cx = (wl.x + wl.w / 2) / 100 - w / 2;
    const cy = (wl.y + wl.h / 2) / 100 - h / 2;
    const ww = Math.max(wl.w / 100, 0.08);
    const hh = Math.max(wl.h / 100, 0.08);
    const z = mirrorZ ? -cy : cy;

    const wg = new THREE.BoxGeometry(ww, 1.20, hh);
    wg.translate(cx, 0.60, z);
    wallGeos.push(wg);

    const cg = new THREE.BoxGeometry(ww, 0.04, hh);
    cg.translate(cx, 1.22, z);
    capGeos.push(cg);
  }

  const add = (parts: THREE.BufferGeometry[], material: THREE.Material, name: string) => {
    if (!parts.length) return;
    const geo = parts.length > 1 ? mergeGeometries(parts, false) : parts[0];
    if (parts.length > 1) parts.forEach(p => p.dispose());
    if (!geo) return;
    const mesh = new THREE.Mesh(geo, material);
    mesh.name = name;
    group.add(mesh);
  };
  add(wallGeos, matWall, 'wall_merged');
  add(capGeos, matCap, 'cap_merged');

  group.traverse(o => {
    const mesh = o as THREE.Mesh;
    if (mesh.isMesh) { mesh.castShadow = true; mesh.receiveShadow = true; }
  });
  return group;
}
