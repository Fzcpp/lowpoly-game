import * as THREE from 'three';
import { getBlobTexture, getGlowTexture } from './textures';

export type CharState = 'idle' | 'move' | 'fire' | 'throw' | 'hit' | 'attack' | 'die';
export type RigStyle = 'humanoid' | 'zombie';

export interface JointDef {
  pos: [number, number, number];
  parent: string | null;
}

export interface JointsConfig {
  joints: Record<string, JointDef>;
  partSuffixToJoint: Record<string, string>;
}

type V3 = [number, number, number];

const ANIMATED: string[] = [
  'torso', 'head', 'shoulder_l', 'shoulder_r', 'hip_l', 'hip_r', 'foot_l', 'foot_r',
];

const ONE_SHOT: Partial<Record<CharState, number>> = {
  fire: 0.26,
  throw: 0.32,
  hit: 0.34,
  attack: 0.56,
};

// Hit flinch amplitude. Knockback distance is handled by Game; this only
// scales the visual recoil pose so bullet hits do not throw the body around.
const HIT_AMP = 0.4;

const easeOutCubic = (t: number) => 1 - Math.pow(1 - Math.min(1, Math.max(0, t)), 3);
const easeInOut = (t: number) => {
  const x = Math.min(1, Math.max(0, t));
  return x * x * (3 - 2 * x);
};
const bump = (t: number) => Math.sin(Math.min(1, Math.max(0, t)) * Math.PI);

interface Pose {
  bodyY: number; bodyZ: number;
  bodyRX: number; bodyRY: number; bodyRZ: number;
  j: Record<string, V3>;
}

function emptyPose(): Pose {
  const j: Record<string, V3> = {};
  for (const n of ANIMATED) j[n] = [0, 0, 0];
  return { bodyY: 0, bodyZ: 0, bodyRX: 0, bodyRY: 0, bodyRZ: 0, j };
}

/**
 * Procedural rig for the blocky characters exported by forma.
 *
 * No skinning and no sprite sheets: every joint is a THREE.Group pivot and all
 * motion is computed in code, matching how the original Flash game drove its
 * four-directional body parts. Poses are blended with exponential smoothing so
 * state changes never pop.
 */
export class CharacterRig {
  readonly root = new THREE.Group();
  readonly body = new THREE.Group();

  private joints = new Map<string, THREE.Group>();
  private originalEmissive = new Map<THREE.Material, THREE.Color>();
  private flash: THREE.Mesh;
  private readonly muzzleGlow: THREE.Sprite;
  /** Controlled by Game.setGlow; updateFlash must not re-enable it. */
  glowEnabled = true;

  private state: CharState = 'idle';
  private baseState: CharState = 'idle';
  private shotT = 0;
  private time = 0;
  private phase = 0;
  private hitFlash = 0;
  private speed = 0;
  private lastDt = 0;
  private seed: number;
  private style: RigStyle;

  private cur = emptyPose();
  private tgt = emptyPose();

  constructor(model: THREE.Object3D, prefix: string, cfg: JointsConfig, seed = 0, style: RigStyle = 'humanoid') {
    this.seed = seed;
    this.style = style;
    this.root.add(this.body);

    // 1. Create every joint group, then wire up the hierarchy.
    for (const name of Object.keys(cfg.joints)) {
      const g = new THREE.Group();
      g.name = 'joint_' + name;
      this.joints.set(name, g);
    }
    for (const [name, def] of Object.entries(cfg.joints)) {
      const g = this.joints.get(name)!;
      if (def.parent && this.joints.has(def.parent)) {
        const p = this.joints.get(def.parent)!;
        const pp = cfg.joints[def.parent].pos;
        g.position.set(def.pos[0] - pp[0], def.pos[1] - pp[1], def.pos[2] - pp[2]);
        p.add(g);
      } else {
        g.position.set(...def.pos);
        this.body.add(g);
      }
    }

    // 2. Re-centre and re-parent each mesh (clone first: forma shares geometry).
    model.updateMatrixWorld(true);
    const found: THREE.Mesh[] = [];
    model.traverse(obj => { if ((obj as THREE.Mesh).isMesh) found.push(obj as THREE.Mesh); });

    for (const mesh of found) {
      const suffix = mesh.name.startsWith(prefix) ? mesh.name.slice(prefix.length) : mesh.name;
      const jointName = cfg.partSuffixToJoint[suffix] ?? 'torso';
      const joint = this.joints.get(jointName) ?? this.joints.get('torso')!;
      const jp = cfg.joints[jointName]?.pos ?? [0, 0, 0];

      mesh.geometry = mesh.geometry.clone();
      mesh.updateWorldMatrix(true, false);
      mesh.geometry.applyMatrix4(mesh.matrixWorld);
      mesh.position.set(0, 0, 0);
      mesh.rotation.set(0, 0, 0);
      mesh.scale.set(1, 1, 1);

      mesh.geometry.computeBoundingBox();
      const c = new THREE.Vector3();
      mesh.geometry.boundingBox!.getCenter(c);
      mesh.geometry.translate(-c.x, -c.y, -c.z);
      mesh.position.set(c.x - jp[0], c.y - jp[1], c.z - jp[2]);
      // Characters use blob contact shadows; the baked map is level-only.
      mesh.castShadow = false;
      mesh.receiveShadow = true;

      // Materials come from a shared GLB template when the same character is
      // instanced repeatedly (zombies), so clone them for per-instance flashes.
      mesh.material = Array.isArray(mesh.material)
        ? mesh.material.map(m => m.clone())
        : mesh.material.clone();

      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (std.emissive && !this.originalEmissive.has(m)) {
          this.originalEmissive.set(m, std.emissive.clone());
        }
      }
      joint.add(mesh);
    }

    // 3. Muzzle flash placeholder on the right hand.
    this.flash = new THREE.Mesh(
      new THREE.BoxGeometry(0.09, 0.09, 0.3),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(2.4, 2.0, 1.1), transparent: true, opacity: 0 })
    );
    // The gun mesh attached by Game is 0.36 long and centred at z=0.22 on the
    // hand, so its muzzle sits at z=0.40. Put the flash there too and use this
    // same point as the bullet origin.
    this.flash.position.set(0, 0.04, 0.4);
    this.flash.visible = false;
    this.joints.get('hand_r')?.add(this.flash);

    // Additive glow sprite replaces a full-screen bloom pass.
    this.muzzleGlow = new THREE.Sprite(new THREE.SpriteMaterial({
      map: getGlowTexture(), color: 0xffd27a, transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0,
    }));
    this.muzzleGlow.userData.glow = true;
    this.muzzleGlow.scale.setScalar(0.7);
    this.muzzleGlow.position.copy(this.flash.position);
    this.joints.get('hand_r')?.add(this.muzzleGlow);

    // Cheap contact shadow; the one-time static map only covers the level.
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(2.2, 2.2),
      new THREE.MeshBasicMaterial({
        map: getBlobTexture(), transparent: true, depthWrite: false,
        opacity: 0.6, color: 0x000000,
      }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = 0.012;
    shadow.renderOrder = 1;
    this.root.add(shadow);
  }

  get current(): CharState { return this.state; }

  /** Access a joint group, e.g. to attach a weapon to `hand_r`. */
  getJoint(name: string): THREE.Group | undefined {
    return this.joints.get(name);
  }

  /** World-space point at the tip of the gun barrel. */
  getMuzzleWorldPosition(out: THREE.Vector3): THREE.Vector3 {
    return this.flash.getWorldPosition(out);
  }

  /** Persistent states (idle / move / die). */
  setState(s: CharState): void {
    if (this.state === 'die' && s !== 'die') this.dieStart = 0;
    this.state = s;
    if (s === 'idle' || s === 'move' || s === 'die') this.baseState = s;
    if (s === 'die') this.dieStart = 0;
    this.shotT = 0;
  }

  /** One-shot actions that fall back to the previous base state. */
  trigger(s: 'fire' | 'throw' | 'hit' | 'attack'): void {
    if (this.state === 'die') return;
    this.state = s;
    this.shotT = 0;
    if (s === 'hit') this.hitFlash = 1;
  }

  update(dt: number, speed = 0): void {
    dt = Math.min(dt, 0.05);
    this.lastDt = dt;
    this.time += dt;
    this.speed += (speed - this.speed) * (1 - Math.exp(-dt * 8));
    this.hitFlash = Math.max(0, this.hitFlash - dt * 3.2);

    if (ONE_SHOT[this.state] !== undefined) {
      this.shotT += dt;
      if (this.shotT >= ONE_SHOT[this.state]!) {
        this.state = this.baseState;
        this.shotT = 0;
      }
    }

    this.computeTarget();
    this.blend(dt);
    this.apply();
    if (this.state === 'die') this.clampToFloor();
    this.updateFlash();
  }

  /** Keep a fallen character resting on the floor instead of sinking into it. */
  private clampToFloor(): void {
    this.root.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.body);
    if (box.isEmpty()) return;
    const floorY = this.root.getWorldPosition(new THREE.Vector3()).y;
    this.body.position.y -= box.min.y - floorY;
  }

  // ---------------------------------------------------------------- poses

  private computeTarget(): void {
    const t = this.tgt;
    for (const n of ANIMATED) t.j[n][0] = t.j[n][1] = t.j[n][2] = 0;
    t.bodyY = t.bodyZ = t.bodyRX = t.bodyRY = t.bodyRZ = 0;

    const tt = this.time + this.seed * 1.7;
    const s = this.shotT;

    switch (this.state) {
      case 'idle': {
        if (this.style === 'zombie') {
          // Arms stay reaching straight ahead; only the torso/head loll.
          t.bodyY = Math.sin(tt * 1.15) * 0.006;
          t.bodyRZ = Math.sin(tt * 0.75) * 0.03;
          t.j.torso[0] = 0.16;
          t.j.torso[1] = Math.sin(tt * 0.55) * 0.03;
          t.j.head[0] = 0.12 + Math.sin(tt * 0.9) * 0.03;
          t.j.head[1] = Math.sin(tt * 0.45) * 0.24;
          t.j.head[2] = Math.sin(tt * 0.7) * 0.06;
          t.j.shoulder_l[0] = -1.38;
          t.j.shoulder_r[0] = -1.34;
          t.j.shoulder_l[2] = -0.1;
          t.j.shoulder_r[2] = 0.1;
          t.j.hip_l[0] = 0.02;
          t.j.hip_r[0] = -0.02;
          break;
        }
        t.bodyY = Math.sin(tt * 1.8) * 0.006;
        t.bodyRZ = Math.sin(tt * 0.9) * 0.018;
        t.j.torso[0] = Math.sin(tt * 1.8) * 0.014;
        t.j.head[1] = Math.sin(tt * 0.55) * 0.3;
        t.j.head[0] = Math.sin(tt * 1.1) * 0.03;
        t.j.shoulder_l[0] = 0.05 + Math.sin(tt * 1.7) * 0.03;
        t.j.shoulder_r[0] = 0.05 - Math.sin(tt * 1.7) * 0.03;
        t.j.shoulder_l[2] = -0.04;
        t.j.shoulder_r[2] = 0.04;
        break;
      }

      case 'move': {
        if (this.style === 'zombie') {
          // Shambling walk: hunched torso, uneven dragging legs, both arms
          // held out in front without the human arm swing.
          const amp = Math.min(1, this.speed / 0.9);
          this.phase += this.lastDt * (2.2 + this.speed * 1.4);
          const p = this.phase + this.seed;
          const sw = Math.sin(p);
          const sw2 = Math.sin(p * 2);

          t.j.hip_l[0] = sw * 0.2 * amp;
          t.j.hip_r[0] = -sw * 0.13 * amp;
          t.j.foot_l[0] = Math.max(0, -sw) * 0.12 * amp;
          t.j.foot_r[0] = Math.max(0, sw) * 0.22 * amp;
          t.j.torso[0] = 0.2;
          t.j.torso[1] = sw * 0.05 * amp;
          t.j.head[0] = 0.16 + sw2 * 0.02;
          t.j.head[1] = Math.sin(this.time * 0.7 + this.seed) * 0.2;
          t.j.head[2] = Math.sin(this.time * 0.9 + this.seed) * 0.07;
          t.j.shoulder_l[0] = -1.36;
          t.j.shoulder_r[0] = -1.32;
          t.j.shoulder_l[2] = -0.1;
          t.j.shoulder_r[2] = 0.1;
          t.bodyY = Math.abs(Math.sin(p)) * 0.018 * amp - 0.006;
          t.bodyRZ = sw * 0.055 * amp;
          t.bodyZ = sw2 * 0.004 * amp;
          t.bodyRX = 0.02;
          break;
        }
        const amp = Math.min(1, this.speed / 1.4);
        this.phase += this.lastDt * (5.5 + this.speed * 3.2);
        const p = this.phase + this.seed;
        const sw = Math.sin(p);
        const sw2 = Math.sin(p * 2);

        t.j.hip_l[0] = sw * 0.62 * amp;
        t.j.hip_r[0] = -sw * 0.62 * amp;
        t.j.foot_l[0] = Math.max(0, -sw) * 0.45 * amp;
        t.j.foot_r[0] = Math.max(0, sw) * 0.45 * amp;
        t.j.shoulder_l[0] = -sw * 0.55 * amp;
        t.j.shoulder_r[0] = sw * 0.55 * amp;
        t.j.shoulder_l[2] = -0.05;
        t.j.shoulder_r[2] = 0.05;
        t.j.torso[0] = 0.1 * amp;                 // lean into the run
        t.j.torso[1] = sw * 0.09 * amp;           // counter-rotation
        t.j.head[0] = -0.06 * amp;
        t.j.head[1] = -sw * 0.05 * amp;
        t.bodyY = Math.abs(Math.sin(p)) * 0.028 * amp - 0.008 * amp;
        t.bodyRZ = sw * 0.045 * amp;
        t.bodyZ = sw2 * 0.006 * amp;
        break;
      }

      case 'fire': {
        const k = Math.exp(-s * 16);               // recoil envelope
        const aim = easeOutCubic(s / 0.05);        // raise the gun fast
        t.j.shoulder_r[0] = -1.32 * aim - 0.3 * k;
        t.j.shoulder_r[2] = 0.1 * aim;
        t.j.shoulder_l[0] = -1.05 * aim - 0.15 * k;
        t.j.shoulder_l[2] = -0.35 * aim;
        t.j.torso[0] = 0.07 * aim - 0.14 * k;
        t.j.torso[1] = -0.12 * aim + 0.1 * k;
        t.j.head[0] = -0.05 * aim + 0.08 * k;
        t.bodyZ = -0.07 * k;
        t.bodyRX = -0.03 * k;
        break;
      }

      case 'throw': {
        const u = Math.min(1, s / ONE_SHOT.throw!);
        const wind = easeInOut(u / 0.45);                 // arm goes back
        const release = easeOutCubic((u - 0.45) / 0.25);
        const settle = easeInOut((u - 0.7) / 0.3);
        const swing = wind * (1 - release) + release * (1 - settle);
        t.j.shoulder_r[0] = -2.4 * swing + 1.6 * release * (1 - settle);
        t.j.shoulder_r[2] = 0.28 * swing;
        t.j.shoulder_l[0] = -0.85 * swing;
        t.j.shoulder_l[2] = -0.3 * swing;
        t.j.torso[0] = -0.16 * wind + 0.3 * release * (1 - settle);
        t.j.torso[1] = 0.26 * swing;
        t.j.head[0] = -0.08 * swing;
        t.bodyZ = 0.12 * release * (1 - settle) - 0.04 * wind;
        t.bodyRX = -0.06 * wind;
        break;
      }

      case 'hit': {
        const d = ONE_SHOT.hit!;
        const u = s / d;
        const k = bump(u);
        t.bodyZ = -0.2 * k * HIT_AMP;
        t.bodyRX = -0.12 * k * HIT_AMP;
        t.bodyRZ = Math.sin(u * Math.PI * 3) * 0.1 * (1 - u) * HIT_AMP;
        t.j.torso[0] = -0.28 * k * HIT_AMP;
        t.j.head[0] = -0.3 * k * HIT_AMP;
        t.j.shoulder_l[0] = -0.5 * k * HIT_AMP;
        t.j.shoulder_r[0] = -0.35 * k * HIT_AMP;
        t.j.shoulder_l[2] = -0.5 * k * HIT_AMP;
        t.j.shoulder_r[2] = 0.5 * k * HIT_AMP;
        t.j.hip_l[0] = 0.25 * k * HIT_AMP;
        t.j.hip_r[0] = -0.2 * k * HIT_AMP;
        break;
      }

      case 'attack': {
        const d = ONE_SHOT.attack!;
        const u = s / d;
        const wind = easeInOut(u / 0.35);          // pull back
        const strike = easeOutCubic((u - 0.35) / 0.3);
        const settle = easeInOut((u - 0.65) / 0.35);
        const reach = wind * (1 - strike) + strike * (1 - settle);
        const lunge = strike * (1 - settle);

        t.j.shoulder_r[0] = -2.1 * wind + 1.5 * strike - 0.2 * settle;
        t.j.shoulder_l[0] = -1.5 * wind + 1.0 * strike - 0.1 * settle;
        t.j.torso[0] = -0.2 * wind + 0.35 * strike - 0.1 * settle;
        t.j.torso[1] = 0.3 * wind - 0.35 * strike + 0.05 * settle;
        t.j.head[0] = 0.15 * reach;
        t.bodyZ = 0.22 * lunge - 0.05 * wind;
        t.bodyY = -0.03 * lunge;
        break;
      }

      case 'die': {
        const u = this.dieTime();
        const fall = easeOutCubic(u / 0.55);
        const flail = bump(u / 0.6);
        t.bodyRX = -fall * Math.PI * 0.5;
        t.bodyRZ = Math.sin(u * 6) * 0.05 * (1 - fall);
        t.j.shoulder_l[2] = -1.1 * fall - 0.3 * flail;
        t.j.shoulder_r[2] = 1.1 * fall + 0.3 * flail;
        t.j.shoulder_l[0] = -0.5 * flail;
        t.j.shoulder_r[0] = -0.5 * flail;
        t.j.hip_l[0] = 0.25 * flail;
        t.j.hip_r[0] = -0.2 * flail;
        t.j.head[0] = 0.35 * fall;
        break;
      }
    }
  }

  private dieStart = 0;
  private dieTime(): number {
    if (this.dieStart === 0) this.dieStart = this.time;
    return this.time - this.dieStart;
  }

  private blend(dt: number): void {
    const rate = this.state === 'fire' || this.state === 'throw' || this.state === 'hit' ? 26 : 13;
    const k = 1 - Math.exp(-rate * dt);
    const c = this.cur, t = this.tgt;
    c.bodyY += (t.bodyY - c.bodyY) * k;
    c.bodyZ += (t.bodyZ - c.bodyZ) * k;
    c.bodyRX += (t.bodyRX - c.bodyRX) * k;
    c.bodyRY += (t.bodyRY - c.bodyRY) * k;
    c.bodyRZ += (t.bodyRZ - c.bodyRZ) * k;
    for (const n of ANIMATED) {
      const a = c.j[n], b = t.j[n];
      a[0] += (b[0] - a[0]) * k;
      a[1] += (b[1] - a[1]) * k;
      a[2] += (b[2] - a[2]) * k;
    }
  }

  private apply(): void {
    const c = this.cur;
    this.body.position.set(0, c.bodyY, c.bodyZ);
    this.body.rotation.set(c.bodyRX, c.bodyRY, c.bodyRZ);
    for (const n of ANIMATED) {
      const g = this.joints.get(n);
      if (g) g.rotation.set(c.j[n][0], c.j[n][1], c.j[n][2]);
    }
  }

  private updateFlash(): void {
    const firing = this.state === 'fire';
    const s = this.shotT;
    const k = firing ? Math.max(0, 1 - s / 0.09) : 0;
    this.flash.visible = k > 0.02;
    this.flash.scale.setScalar(0.6 + k * 0.9);
    (this.flash.material as THREE.MeshBasicMaterial).opacity = k;
    this.muzzleGlow.visible = this.flash.visible && this.glowEnabled;
    this.muzzleGlow.scale.setScalar(0.45 + k * 0.9);
    (this.muzzleGlow.material as THREE.SpriteMaterial).opacity = k * 0.85;

    for (const [m, base] of this.originalEmissive) {
      const std = m as THREE.MeshStandardMaterial;
      std.emissive.copy(base).lerp(new THREE.Color(0xffffff), this.hitFlash * 0.85);
    }
  }
}
