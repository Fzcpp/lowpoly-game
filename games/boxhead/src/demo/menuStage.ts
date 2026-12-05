import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CharacterRig, type JointsConfig } from '../game/CharacterRig';

/**
 * Live 3D backdrop for the menus: the selected character(s) on a lit stage with
 * a shambling horde fading into the fog behind them. The DOM menu sits on top
 * of this canvas, so the camera keeps the cast inside a screen region that the
 * current screen leaves free (`focus` = horizontal fraction of the window).
 */

export type StageView = 'title' | 'lobby';

const CAST = ['swat', 'gijoe', 'bond', 'bambo'];
const BUST = '?v=9'; // keep in sync with Game.CACHE_BUST

interface ViewSpec {
  pos: THREE.Vector3;
  look: THREE.Vector3;
  /** Window fraction (0..1) the cast is centred on, horizontally and vertically. */
  focusX: number;
  focusY: number;
}

type ViewKey = StageView | 'lobbyNarrow';

const VIEWS: Record<ViewKey, ViewSpec> = {
  // Low and close, pushed right so the logo and menu column stay readable.
  title: { pos: new THREE.Vector3(0, 0.92, 3.0), look: new THREE.Vector3(0, 0.86, 0), focusX: 0.7, focusY: 0.5 },
  // Further back and straight on: one or two characters in the lobby's centre column.
  lobby: { pos: new THREE.Vector3(0, 1.25, 5.3), look: new THREE.Vector3(0, 0.8, 0), focusX: 0.418, focusY: 0.5 },
  // Tall windows stack the lobby panels under a short preview strip.
  lobbyNarrow: { pos: new THREE.Vector3(0, 1.6, 9), look: new THREE.Vector3(0, 0.8, 0), focusX: 0.5, focusY: 0.2 },
};

/** Horde start positions [x, z]; they drift towards the camera and wrap around. */
const HORDE: Array<[number, number]> = [
  [-3.6, -8.5], [2.9, -9.4], [-1.4, -10.6], [4.8, -11.4], [-5.4, -12.2], [1.1, -13.2], [-2.7, -14.2], [3.5, -14.8],
];
const HORDE_SPEED = 0.1;
const HORDE_WRAP = -8;
const HORDE_SPAWN = -15;
const PAIR_TURN = 0.22;

const smooth = (t: number) => t * t * (3 - 2 * t);

export class MenuStage {
  private readonly rigs = new Map<string, CharacterRig>();
  private readonly horde: Array<{ rig: CharacterRig; speed: number }> = [];
  private readonly group = new THREE.Group();
  private readonly look = new THREE.Vector3();
  private readonly cam = { pos: VIEWS.title.pos.clone(), look: VIEWS.title.look.clone(), focusX: VIEWS.title.focusX, focusY: VIEWS.title.focusY };
  private slot1: CharacterRig | null = null;
  private slot2: CharacterRig | null = null;
  private pair = false;
  private view: StageView = 'title';
  private blend = 0;
  private time = 0;

  private constructor(private readonly scene: THREE.Scene, private readonly camera: THREE.PerspectiveCamera) {}

  static async create(scene: THREE.Scene, camera: THREE.PerspectiveCamera, sun: THREE.DirectionalLight): Promise<MenuStage> {
    const stage = new MenuStage(scene, camera);
    await stage.build(sun);
    return stage;
  }

  private async build(sun: THREE.DirectionalLight) {
    const loader = new GLTFLoader();
    const [cfg, castGltfs, zombieGltf] = await Promise.all([
      fetch('assets/models/joints.json' + BUST).then(r => r.json()) as Promise<JointsConfig>,
      Promise.all(CAST.map(id => loader.loadAsync(`assets/models/generated/char_${id}.glb${BUST}`))),
      loader.loadAsync(`assets/models/generated/char_zombie.glb${BUST}`),
    ]);

    // Tighten the shadow frustum: the stage is small, so the default ±8 m box
    // would waste most of the shadow map.
    const sc = sun.shadow.camera;
    sc.left = -4; sc.right = 4; sc.top = 4; sc.bottom = -4;
    sc.near = 1; sc.far = 30;
    sc.updateProjectionMatrix();
    sun.shadow.bias = -0.0005;

    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(80, 80),
      new THREE.MeshStandardMaterial({ color: 0x1a1e25, roughness: 0.94, metalness: 0 }),
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    this.group.add(floor);

    const grid = new THREE.GridHelper(80, 160, 0x39414d, 0x242a33);
    grid.position.y = 0.002;
    this.group.add(grid);

    // Key light from the front-right, red rim from behind, cool fill from the left.
    const key = new THREE.SpotLight(0xfff0d6, 70, 16, 0.5, 0.85, 1.5);
    key.position.set(1.6, 5.2, 3.4);
    key.target.position.set(0, 0.7, 0);
    const rim = new THREE.DirectionalLight(0xff3b30, 2.6);
    rim.position.set(-2.6, 2.4, -4);
    const fill = new THREE.DirectionalLight(0x5b8cff, 0.7);
    fill.position.set(-4, 1.6, 3);
    this.group.add(key, key.target, rim, fill);

    CAST.forEach((id, i) => {
      const rig = this.makeRig(castGltfs[i].scene, id + '_', cfg, i * 0.8, 'humanoid');
      rig.root.visible = false;
      this.rigs.set(id, rig);
      this.group.add(rig.root);
    });

    HORDE.forEach(([x, z], i) => {
      const rig = this.makeRig(zombieGltf.scene.clone(true), 'zombie_', cfg, i * 1.37, 'zombie');
      rig.root.position.set(x, 0, z);
      rig.root.rotation.y = (Math.sin(i * 7.3) * 0.5);
      rig.setState('move');
      this.horde.push({ rig, speed: HORDE_SPEED * (0.75 + ((i * 37) % 10) / 20) });
      this.group.add(rig.root);
    });

    this.scene.add(this.group);
  }

  private makeRig(model: THREE.Object3D, prefix: string, cfg: JointsConfig, seed: number, style: 'humanoid' | 'zombie'): CharacterRig {
    const rig = new CharacterRig(model, prefix, cfg, seed, style);
    const gun = new THREE.Mesh(
      new THREE.BoxGeometry(0.09, 0.11, 0.36),
      new THREE.MeshStandardMaterial({ color: 0x1b1b1f, roughness: 0.5 }),
    );
    gun.position.set(0, 0.03, 0.22);
    gun.castShadow = true;
    rig.getJoint('hand_r')?.add(gun);
    return rig;
  }

  /** Show `p1` (and `p2` beside them, or alone when null). */
  setCast(p1: string, p2: string | null) {
    if (!this.rigs.has(p1)) p1 = 'swat';
    if (p2 && !this.rigs.has(p2)) p2 = null;
    if (this.slot1) this.slot1.root.visible = false;
    if (this.slot2) this.slot2.root.visible = false;
    this.slot1 = this.rigs.get(p1)!;
    this.slot2 = p2 ? this.rigs.get(p2)! : null;
    this.pair = !!this.slot2;
    // A quick "raise the gun" flourish whenever the selection changes.
    this.slot1.trigger('fire');
    this.slot2?.trigger('fire');
    this.place();
  }

  setView(view: StageView) {
    this.view = view;
  }

  private place() {
    if (!this.slot1) return;
    const spread = this.pair ? 0.56 : 0;
    this.slot1.root.position.x = -spread;
    if (this.slot2) this.slot2.root.position.x = spread;
  }

  update(dt: number) {
    this.time += dt;
    const lobby = this.view === 'lobby';
    this.blend += ((lobby ? 1 : 0) - this.blend) * (1 - Math.exp(-dt * 4.5));
    const k = smooth(this.blend);

    // Camera eases towards whichever framing the current screen and aspect need.
    const t = VIEWS[lobby ? (innerWidth / innerHeight < 4 / 3 ? 'lobbyNarrow' : 'lobby') : 'title'];
    const e = 1 - Math.exp(-dt * 4.5);
    const c = this.cam;
    c.pos.lerp(t.pos, e);
    c.look.lerp(t.look, e);
    c.focusX += (t.focusX - c.focusX) * e;
    c.focusY += (t.focusY - c.focusY) * e;

    this.camera.position.copy(c.pos);
    this.camera.position.x += Math.sin(this.time * 0.33) * 0.07;
    this.camera.position.y += Math.sin(this.time * 0.21) * 0.03;
    this.look.copy(c.look);
    this.camera.lookAt(this.look);
    this.camera.setViewOffset(
      innerWidth, innerHeight,
      (0.5 - c.focusX) * innerWidth, (0.5 - c.focusY) * innerHeight,
      innerWidth, innerHeight,
    );

    if (this.slot1) {
      // Title: a three-quarter pose turned towards the menu. Lobby: face the
      // camera, the pair angled slightly inwards.
      const pairTurn = this.pair ? PAIR_TURN : 0;
      this.slot1.root.visible = true;
      this.slot1.root.rotation.y = -0.5 * (1 - k) + pairTurn * k + Math.sin(this.time * 0.6) * 0.04;
      this.slot1.update(dt, 0);
    }
    if (this.slot2) {
      // The second player only joins once the camera has left the title framing.
      this.slot2.root.visible = k > 0.35;
      this.slot2.root.rotation.y = -PAIR_TURN * k + Math.sin(this.time * 0.6 + 1.3) * 0.04;
      this.slot2.update(dt, 0);
    }

    for (const z of this.horde) {
      z.rig.root.position.z += z.speed * dt;
      // They only ever appear as fogged silhouettes, and respawn fully hidden.
      if (z.rig.root.position.z > HORDE_WRAP) z.rig.root.position.z = HORDE_SPAWN;
      z.rig.update(dt, 0.35);
    }
  }
}
