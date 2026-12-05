import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { CharacterRig, type JointsConfig } from './CharacterRig';
import { getBlobTexture, getGlowTexture, getScorchTexture, getWallMarkTexture } from './textures';
import { buildLevelGeometry } from './levelGeometry';

export type GameMode = 'single' | 'coop' | 'dm';

export interface LevelWall { id?: string; x: number; y: number; w: number; h: number; }
export interface SpawnPoint { x: number; y: number; facing?: string; }
export interface LevelData {
  id: string; name: string;
  size: { w: number; h: number };
  walls: LevelWall[];
  spawns: { player1: SpawnPoint[]; player2: SpawnPoint[]; zombie: SpawnPoint[]; devil: SpawnPoint[] };
  barrels: SpawnPoint[];
  pickups: SpawnPoint[];
}

interface WallBox { minX: number; maxX: number; minZ: number; maxZ: number; }

interface WeaponSpec {
  id: string; name: string;
  damage: number; cooldown: number; speed: number;
  pellets: number; spread: number; ammoMax: number;
  unlockKills: number; pierce?: boolean; auto?: boolean; rangeCells?: number;
  /** Original `mOnRelease`: charge while held, fire on button release. */
  onRelease?: boolean;
  kind?: 'bullet' | 'grenade' | 'rocket' | 'mine' | 'barrel' | 'wall' | 'chargepack' | 'smartbomb';
}

interface OriginalUpgrade {
  kills: number;
  classId: string;
  prop: string;
  value: boolean | string | number;
  name: string;
  nameZh?: string;
}

interface WeaponMod {
  cd: number;
  dmg: number;
  ammo: number;
  pellets: number;
  blast: number;
  bang: number;
  range: number;
  cluster: boolean;
  auto: boolean;
  ammoInfinity: boolean;
}

export interface GameOptions {
  level?: number;
  p1?: string;
  p2?: string;
  difficulty?: number;
  gameSpeed?: number;
  friendlyFire?: boolean;
  collisions?: boolean;
  devils?: boolean;
  fragTarget?: number;
  /** false turns the floor blood layer off entirely (accessibility option). */
  blood?: boolean;
}

// ------------------------------------------------------------------ UI bridge
// The game never touches the DOM. `ui/hud.js` polls `getHud()` every frame and
// reacts to the events below, so HUD markup can change without touching Game.

export type ToastKind = 'info' | 'warn' | 'pickup' | 'upgrade' | 'unlock';

export type UiEvent =
  | { type: 'toast'; kind: ToastKind; text: string }
  | { type: 'weapon'; player: number; weaponId: string }
  | { type: 'score'; points: number; x: number; y: number }
  | { type: 'hit'; kill: boolean }
  | { type: 'wave'; level: number }
  | { type: 'gameover'; win: boolean; winner: number | null }
  | { type: 'pause'; paused: boolean }
  /** 原作 CSound 的音效触发；ui/audio.js 订阅后播放对应采样。 */
  | { type: 'sound'; id: string; volume?: number; delay?: number; rate?: number };

export interface HudWeapon {
  id: string; name: string; short: string;
  /** Number-row key that selects it (1-9, 0), or null when it is cycle-only. */
  key: number | null;
  owned: boolean; active: boolean;
  ammo: number; ammoMax: number;
}

export interface HudPlayer {
  index: number; charId: string;
  health: number; maxHealth: number;
  alive: boolean; respawn: number;
  frags: number;
  weaponId: string; weaponName: string;
  ammo: number; ammoMax: number;
  /** 0..1 charge of an on-release weapon (grenade); 0 when not charging. */
  chargeRatio: number;
  weapons: HudWeapon[];
}

export interface HudState {
  mode: GameMode; difficulty: number;
  mapNumber: number; mapName: string; mapCode: string;
  wave: number;
  score: number; kills: number;
  multiplier: number; multiplierRatio: number; bestMultiplier: number;
  nextUnlock: { at: number; name: string } | null;
  zombies: number; devils: number;
  elapsed: number;
  fragTarget: number;
  paused: boolean; gameOver: boolean;
  /** 0..1 red flash after taking damage. */
  hurt: number;
  players: HudPlayer[];
}

export interface GameResult {
  win: boolean; winner: number | null;
  mode: GameMode; difficulty: number;
  mapNumber: number; mapName: string;
  score: number; kills: number;
  elapsed: number; bestMultiplier: number; wave: number;
  frags: number[];
  chars: string[];
}

const KEY_WEAPONS: Array<string | null> = ['pistol', 'uzi', 'shotgun', 'barrel', 'grenade', 'fakewall', 'mine', 'rocket', 'chargepack', 'railgun'];
const WEAPON_SHORT: Record<string, string> = {
  pistol: '手枪', uzi: '乌兹', shotgun: '霰弹', barrel: '油桶', grenade: '手雷',
  fakewall: '假墙', mine: '地雷', rocket: '火箭', chargepack: '充能', railgun: '轨道',
  devastator: '毁灭', smartbomb: '炸弹',
};

// Procedural surface detail injected into the standard material shader. The
// generated GLBs have no UVs, so the pattern is derived from world position.
const FLOOR_DETAIL = `
  float grain = fract(sin(dot(floor(vWorldPos.xz * 9.0), vec2(12.9898, 78.233))) * 43758.5453);
  float gx = fract(vWorldPos.x * 3.125);
  float gz = fract(vWorldPos.z * 3.125);
  float seam = smoothstep(0.0, 0.035, min(gx, gz));
  diffuseColor.rgb *= 0.88 + grain * 0.18;
  diffuseColor.rgb *= 0.94 + seam * 0.06;
`;
const WALL_DETAIL = `
  float grain = fract(sin(dot(floor(vWorldPos.xy * 6.0 + vWorldPos.z * 4.0), vec2(39.3468, 11.135))) * 24634.6345);
  diffuseColor.rgb *= 0.91 + grain * 0.15;
`;

const LEVEL_ZH: Record<string, string> = {
  BOXY: '方块房', MAZEY: '迷宫', GLADIATOR: '角斗场', STRIP: '长条房',
  TIGHT: '窄室', COLUMNS: '柱厅', CASTLE: '城堡', 'BIG BOXY': '大方块房',
  RECTY: '矩形房', PATCHY: '拼贴房', 'FOREST BOX': '森林方块', 'TIGHT 2': '窄室 2',
  MASSIVE: '巨型房', 'THIN LINE': '细线房', '4 CASTLES': '四城堡',
  'THE STRIPS': '长条阵', 'BIG ONE': '巨室', SERIES: '系列房',
};

const SCALE = 100;
const CACHE_BUST = '?v=9';
const LOGIC_FPS = 25;
const CELL_METERS = 0.32;
const CELL_PX = 32; // original CMap_Cell.mSize, used by the knockback formula
// The original formula is tuned for the flat 2D camera. At the closer 3D
// camera angle the full displacement reads as a huge lurch, so the movement
// distance is scaled while the original hit-stun frame count is preserved.
const KNOCKBACK_SCALE = 0.5;
const CHARACTER_SCALE = 0.28;
const PLAYER_SPEED = 0.16 * CELL_METERS * LOGIC_FPS;
const PLAYER_RADIUS = 0.45 * CELL_METERS;
const PLAYER_HEALTH = 200;

const ZOMBIE_SPEED = 0.02 * CELL_METERS * LOGIC_FPS, ZOMBIE_HEALTH = 100, ZOMBIE_RADIUS = 0.45 * CELL_METERS;
const ZOMBIE_DAMAGE = 50, ZOMBIE_ATTACK_RANGE = 0.5, ZOMBIE_ATTACK_CD = 10 / LOGIC_FPS, MAX_ZOMBIES = 8;
const DEVIL_SPEED = 0.04 * CELL_METERS * LOGIC_FPS, DEVIL_HEALTH = 1000, DEVIL_RADIUS = 0.42 * CELL_METERS;
const DEVIL_RANGE = 5 * CELL_METERS, DEVIL_ATTACK_CD = 0.6, DEVIL_DAMAGE = 50, MAX_DEVILS = 2;

const BARREL_HP = 20, BARREL_RADIUS = 0.42 * CELL_METERS;
const BARREL_DAMAGE = 150, BARREL_PLAYER_DAMAGE = 28;

// Original grenade: 60 logic frames of flight, launched from z=40/32 cells with
// dz=0.5 cells/frame and gravity 0.06 cells/frame². Converted to metres/seconds.
const GRENADE_LIFE = 60 / LOGIC_FPS;
const GRENADE_START_Z = (40 / 32) * CELL_METERS;
const CELLS_PER_SECOND = CELL_METERS * LOGIC_FPS;
const GRENADE_GRAVITY = 0.06 * CELL_METERS * LOGIC_FPS * LOGIC_FPS;
const BOUNCE_MIN_SPEED = 0.06 * CELLS_PER_SECOND;
const GRENADE_POWER_MIN = 0.25, GRENADE_POWER_MAX = 0.75;

const WEAPONS: WeaponSpec[] = [
  { id: 'pistol', name: '手枪', damage: 26, cooldown: 8 / LOGIC_FPS, speed: 16, pellets: 1, spread: 0, ammoMax: Infinity, unlockKills: 0, rangeCells: 8 },
  { id: 'shotgun', name: '霰弹枪', damage: 51, cooldown: 12 / LOGIC_FPS, speed: 14, pellets: 1, spread: 0, ammoMax: 20, unlockKills: 10, rangeCells: 7 },
  { id: 'uzi', name: '乌兹冲锋枪', damage: 20, cooldown: 10 / LOGIC_FPS, speed: 17, pellets: 1, spread: 0, ammoMax: 100, unlockKills: 5, auto: true, rangeCells: 7 },
  { id: 'railgun', name: '轨道枪', damage: 250, cooldown: 12 / LOGIC_FPS, speed: 30, pellets: 1, spread: 0, ammoMax: 20, unlockKills: 70, pierce: true, rangeCells: 10 },
  { id: 'grenade', name: '手雷', damage: 150, cooldown: 12 / LOGIC_FPS, speed: 7, pellets: 1, spread: 0, ammoMax: 20, unlockKills: 20, kind: 'grenade', rangeCells: 6, onRelease: true },
  { id: 'rocket', name: '火箭筒', damage: 250, cooldown: 12 / LOGIC_FPS, speed: 11, pellets: 1, spread: 0, ammoMax: 20, unlockKills: 50, kind: 'rocket' },
  { id: 'mine', name: '地雷', damage: 150, cooldown: 10 / LOGIC_FPS, speed: 0, pellets: 1, spread: 0, ammoMax: 10, unlockKills: 40, kind: 'mine' },
  { id: 'barrel', name: '油桶', damage: 150, cooldown: 1 / LOGIC_FPS, speed: 0, pellets: 1, spread: 0, ammoMax: 10, unlockKills: 15, kind: 'barrel' },
  { id: 'fakewall', name: '假墙', damage: 100, cooldown: 1 / LOGIC_FPS, speed: 0, pellets: 1, spread: 0, ammoMax: 5, unlockKills: 30, kind: 'wall' },
  { id: 'chargepack', name: '充能包', damage: 150, cooldown: 1 / LOGIC_FPS, speed: 0, pellets: 1, spread: 0, ammoMax: 10, unlockKills: 55, kind: 'chargepack' },
  { id: 'devastator', name: '毁灭者', damage: 100, cooldown: 4 / LOGIC_FPS, speed: 11, pellets: 1, spread: 0, ammoMax: 30, unlockKills: 0, kind: 'rocket', auto: true },
  { id: 'smartbomb', name: '智能炸弹', damage: 100, cooldown: 12 / LOGIC_FPS, speed: 0, pellets: 1, spread: 0, ammoMax: 20, unlockKills: 0, kind: 'smartbomb' },
];


interface PlayerState {
  index: number;
  rig: CharacterRig;
  pos: THREE.Vector3;
  vel: THREE.Vector3;
  spawn: THREE.Vector3;
  health: number;
  maxHealth: number;
  cooldown: number;
  invuln: number;
  alive: boolean;
  respawn: number;
  ammo: Record<string, number>;
  owned: Set<string>;
  current: number;
  frags: number;
  aim: THREE.Vector3;
  fireWasDown: boolean;
  /** Seconds the on-release fire button has been held (0 when not charging). */
  charge: number;
  chargeWeapon: string | null;
  /** Original 25 Hz knockback: cells per logic frame. */
  knock: THREE.Vector3;
  knockFrames: number;
  knockAccum: number;
}

interface Tracer {
  line: THREE.Line;
  glow: THREE.Sprite;
  life: number;
  maxLife: number;
}

interface Lob {
  mesh: THREE.Mesh; vel: THREE.Vector3; damage: number;
  life: number; fuse: number; kind: 'grenade' | 'rocket' | 'cluster';
  owner: PlayerState;
  /** Upgrade source for the explosion (cluster shells have none). */
  modId?: string;
}

interface Hazard { mesh: THREE.Mesh; vel: THREE.Vector3; life: number; radius: number; owner: Devil | null; }
interface Mine {
  mesh: THREE.Mesh; pos: THREE.Vector3; owner: PlayerState;
  arm: number; detonate: number;
}
interface Barrel { mesh: THREE.Group; pos: THREE.Vector3; hp: number; alive: boolean; }
interface Pickup {
  mesh: THREE.Mesh; pos: THREE.Vector3; type: 'health' | 'ammo'; cooldown: number;
  life?: number; temporary?: boolean;
}
interface Effect { mesh: THREE.Mesh; glow: THREE.Sprite; life: number; maxLife: number; grow: number; }

interface KnockBody {
  pos: THREE.Vector3;
  knock: THREE.Vector3;
  knockFrames: number;
  knockAccum: number;
  knockBleeds?: boolean;
  path?: Array<{ x: number; z: number }>;
  pathTimer?: number;
}

interface Zombie { rig: CharacterRig; pos: THREE.Vector3; vel: THREE.Vector3; health: number; attackCd: number; dead: boolean; deadTime: number; path: Array<{ x: number; z: number }>; pathTimer: number; knock: THREE.Vector3; knockFrames: number; knockAccum: number; }
interface Devil { rig: CharacterRig; pos: THREE.Vector3; vel: THREE.Vector3; health: number; attackCd: number; dead: boolean; deadTime: number; path: Array<{ x: number; z: number }>; pathTimer: number; knock: THREE.Vector3; knockFrames: number; knockAccum: number; }

export class Game {
  readonly mode: GameMode;
  private camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private level: LevelData;
  private cfg: JointsConfig;
  private walls: WallBox[] = [];
  private navWalk: boolean[][] = [];
  private navCols = 0;
  private navRows = 0;

  private player: CharacterRig | null = null;
  private playerPos = new THREE.Vector3();
  private playerHealth = PLAYER_HEALTH;
  private playerCooldown = 0;
  private playerInvuln = 0;
  private playerDead = false;

  private players: PlayerState[] = [];
  private zombies: Zombie[] = [];
  private devils: Devil[] = [];
  private tracers: Tracer[] = [];
  private lobs: Lob[] = [];
  private hazards: Hazard[] = [];
  private mines: Mine[] = [];
  private charges: Array<{ mesh: THREE.Mesh; pos: THREE.Vector3; owner: PlayerState }> = [];
  private placedWalls: Array<{ mesh: THREE.Mesh; hp: number; box: WallBox }> = [];
  private barrels: Barrel[] = [];
  private pickups: Pickup[] = [];
  private effects: Effect[] = [];
  private pendingExplosions: Array<{ pos: THREE.Vector3; damage: number; owner: PlayerState | null; delay: number }> = [];
  /** Persistent wall impact decals, one instanced draw call, round-robin. */
  private wallMarks: THREE.InstancedMesh | null = null;
  private wallMarkCursor = 0;
  private wallMarkCount = 0;
  private readonly WALL_MARK_MAX = 96;
  private wallMarkMatrix = new THREE.Matrix4();
  private wallMarkPos = new THREE.Vector3();
  private wallMarkQuat = new THREE.Quaternion();
  private wallMarkScale = new THREE.Vector3();
  private wallMarkNormal = new THREE.Vector3();
  private wallMarkAxis = new THREE.Vector3(0, 0, 1);
  private outerWalls: WallBox[] = [];

  private bloodTextures: THREE.Texture[] = [];
  private bloodMaterials: THREE.MeshBasicMaterial[] = [];
  private bloodPoolMaterial: THREE.MeshBasicMaterial | null = null;
  private bloodScorchMaterial: THREE.MeshBasicMaterial | null = null;

  // Blood is stamped into a single floor-sized render target, like the
  // original drawing decals into the floor bitmap. One overlay quad and one
  // texture handle an unlimited number of persistent splats.
  private bloodRT: THREE.WebGLRenderTarget | null = null;
  private bloodScene = new THREE.Scene();
  private bloodCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  private bloodStampGeometry = new THREE.PlaneGeometry(1, 1);
  private bloodQueue: Array<{ material: THREE.MeshBasicMaterial; x: number; z: number; size: number; rotation: number }> = [];
  private bloodInstances = new Map<THREE.MeshBasicMaterial, THREE.InstancedMesh>();
  private bloodMatrix = new THREE.Matrix4();
  private bloodPos = new THREE.Vector3();
  private bloodQuat = new THREE.Quaternion();
  private bloodScale = new THREE.Vector3();
  private bloodAxis = new THREE.Vector3(0, 0, 1);
  private bloodOverlay: THREE.Mesh | null = null;

  private keys = new Set<string>();
  private mouseNdc = new THREE.Vector2();
  private mouseDown = false;
  private raycaster = new THREE.Raycaster();
  // Aim at chest height, not the floor. With a tilted 3D camera, the mouse
  // ray through a character's body hits the floor well behind its feet, which
  // made shots pass beside enemies the player was visibly pointing at.
  private aimPlane = new THREE.Plane(new THREE.Vector3(0, 1, 0), -0.24);

  private score = 0;
  private kills = 0;
  private multiplier = 1;
  private multiplierTimer = 0;
  private multiplierTimerTotal = 1;
  private multipleKill = 0;
  private multipleKillTimer = 0;
  private upgradesList: OriginalUpgrade[] = [];
  private appliedUpgrades = new Set<number>();
  private mods: Record<string, WeaponMod> = {};
  private options: GameOptions = {};
  private levelIndex = 1;
  private elapsed = 0;
  private zombieRemaining = 0;
  private devilRemaining = 0;
  private zombieSpawnCounter = 0;
  private devilSpawnCounter = 0;
  private paused = false;
  private gameOver = false;
  private hurtFlash = 0;
  /** 0..1 explosion camera kick, consumed by the demo camera each frame. */
  private shake = 0;
  private bestMultiplier = 1;
  private fragTarget = 10;
  private listeners: Array<(e: UiEvent) => void> = [];
  private inputAbort = new AbortController();
  private glowEnabled = true;

  get playerPosition(): THREE.Vector3 { return this.playerPos.clone(); }
  /** Living player ground positions (P1 first), used to frame the gameplay camera. */
  get cameraPlayers(): ReadonlyArray<{ pos: THREE.Vector3; alive: boolean }> { return this.players; }
  /** Room dimensions in metres, used to fit the gameplay shadow frustum. */
  get levelSize(): { w: number; h: number } {
    return { w: this.level.size.w / SCALE, h: this.level.size.h / SCALE };
  }
  get isPaused(): boolean { return this.paused; }
  get isOver(): boolean { return this.gameOver; }
  /** Short-lived camera kick from the latest explosion (original `World.Shake`). */
  get cameraShake(): number { return this.shake; }

  setGlow(on: boolean) {
    this.glowEnabled = on;
    this.scene.traverse(o => { if (o.userData.glow) o.visible = on; });
    for (const p of this.players) p.rig.glowEnabled = on;
    for (const z of this.zombies) z.rig.glowEnabled = on;
    for (const d of this.devils) d.rig.glowEnabled = on;
  }

  /** Circular contact shadow for pickups / barrels; no shadow-map needed. */
  private addBlob(parent: THREE.Object3D, size: number, y: number, opacity = 0.5) {
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(size, size),
      new THREE.MeshBasicMaterial({ map: getBlobTexture(), transparent: true, depthWrite: false, opacity, color: 0x000000 }),
    );
    shadow.rotation.x = -Math.PI / 2;
    shadow.position.y = y;
    shadow.renderOrder = 1;
    parent.add(shadow);
  }

  private makeGlow(color: number, size: number): THREE.Sprite {
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
      map: getGlowTexture(), color, transparent: true,
      blending: THREE.AdditiveBlending, depthWrite: false, opacity: 0.9,
    }));
    sprite.scale.setScalar(size);
    sprite.userData.glow = true;
    sprite.userData.base = size;
    sprite.visible = this.glowEnabled;
    return sprite;
  }

  /**
   * Image-based lighting and subtle world-space grain for the flat GLB materials.
   * `detail` is only used for level meshes; character colours stay clean.
   */
  private enhanceMaterials(root: THREE.Object3D, envIntensity: number, detail: 'floor' | 'wall' | 'cap' | null = null) {
    const seen = new Set<THREE.Material>();
    root.traverse(o => {
      const mesh = o as THREE.Mesh;
      const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
      for (const m of mats) {
        const std = m as THREE.MeshStandardMaterial;
        if (!std.isMeshStandardMaterial || seen.has(std)) continue;
        seen.add(std);
        std.envMapIntensity = envIntensity;
        // The raw GLB colours are extremely saturated once ACES + strong sun
        // are applied; rebalance them into a muted, believable palette.
        if (detail === 'wall') std.color.setHex(0x38447c);
        else if (detail === 'floor') std.color.setHex(0xa2937b);
        else if (detail === 'cap') { std.color.setHex(0xbfc6d2); std.roughness = 0.7; }
        if (!detail || detail === 'cap') continue;
        const pattern = detail === 'floor' ? FLOOR_DETAIL : WALL_DETAIL;
        std.onBeforeCompile = shader => {
          shader.vertexShader = shader.vertexShader
            .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
            .replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;');
          shader.fragmentShader = shader.fragmentShader
            .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
            .replace('#include <color_fragment>', '#include <color_fragment>\n' + pattern);
        };
        std.needsUpdate = true;
      }
    });
  }

  private constructor(scene: THREE.Scene, camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, level: LevelData, cfg: JointsConfig, mode: GameMode, upgrades: OriginalUpgrade[], options: GameOptions) {
    this.scene = scene;
    this.camera = camera;
    this.renderer = renderer;
    this.level = level;
    this.cfg = cfg;
    this.mode = mode;
    this.upgradesList = upgrades;
    this.options = options;
    this.fragTarget = options.fragTarget ?? 10;
    const d = options.difficulty ?? 0;
    // Original SetDifficulty: [level, multiplier]. The multiplier is the
    // consecutive-kill streak that unlocks upgrades and scales score.
    const starts = mode === 'dm' ? [1, 200] : [[1, 1], [10, 10], [20, 30], [35, 50]][Math.min(3, Math.max(0, d))];
    this.levelIndex = starts[0];
    this.kills = 0;
    this.multiplier = starts[1];
    this.bestMultiplier = this.multiplier;
    this.multiplierTimerTotal = this.getMultiplierTicks(this.multiplier) / LOGIC_FPS;
    this.multiplierTimer = this.multiplierTimerTotal;
    this.initMods();
  }

  static async create(scene: THREE.Scene, camera: THREE.PerspectiveCamera, renderer: THREE.WebGLRenderer, mode: GameMode, options: GameOptions = {}): Promise<Game> {
    const n = Math.min(18, Math.max(1, options.level ?? 1));
    const [index, cfg, upgrades] = await Promise.all([
      fetch('assets/levels/index.json' + CACHE_BUST).then(r => r.json()) as Promise<{ levels: Array<{ n: number; file: string }> }>,
      fetch('assets/models/joints.json' + CACHE_BUST).then(r => r.json()) as Promise<JointsConfig>,
      fetch('assets/data/original/upgrades.json' + CACHE_BUST).then(r => r.json()) as Promise<OriginalUpgrade[]>,
    ]);
    const entry = index.levels.find(l => l.n === n) ?? index.levels[0];
    const level = await fetch('assets/levels/' + entry.file + CACHE_BUST).then(r => r.json()) as LevelData;
    const game = new Game(scene, camera, renderer, level, cfg, mode, upgrades, options);
    await game.build();
    game.bindInput();
    return game;
  }

  // ------------------------------------------------------------------ setup

  private async build() {
    const loader = new GLTFLoader();
    const char1 = this.options.p1 || 'swat';
    const char2 = this.options.p2 || 'gijoe';
    const gltfs = await Promise.all([
      loader.loadAsync(`assets/models/generated/char_${char1}.glb`),
      loader.loadAsync(`assets/models/generated/char_${char2}.glb`),
      loader.loadAsync('assets/models/generated/char_zombie.glb'),
      loader.loadAsync('assets/models/generated/char_devil.glb'),
    ]);
    const zombieTemplate = gltfs[2].scene;
    const devilTemplate = gltfs[3].scene;
    (this as any).zombieTemplate = zombieTemplate;
    (this as any).devilTemplate = devilTemplate;

    const w = this.level.size.w / SCALE, h = this.level.size.h / SCALE;
    for (const wl of this.level.walls) {
      this.walls.push({
        minX: wl.x / SCALE - w / 2, maxX: (wl.x + wl.w) / SCALE - w / 2,
        minZ: wl.y / SCALE - h / 2, maxZ: (wl.y + wl.h) / SCALE - h / 2,
      });
    }
    const b = 0.12;
    this.outerWalls = [
      { minX: -w / 2 - b, maxX: -w / 2, minZ: -h / 2, maxZ: h / 2 },
      { minX: w / 2, maxX: w / 2 + b, minZ: -h / 2, maxZ: h / 2 },
      { minX: -w / 2, maxX: w / 2, minZ: -h / 2 - b, maxZ: -h / 2 },
      { minX: -w / 2, maxX: w / 2, minZ: h / 2, maxZ: h / 2 + b },
    ];
    this.walls.push(...this.outerWalls);

    this.buildNavGrid();
    const levelNo = this.level.id.match(/_(\d+)$/)?.[1] ?? '01';
    // The room is built straight from the level JSON: the old GLBs were just
    // these boxes mirrored in Z, so generating them here removes 18 downloads
    // and the winding repair the mirror needed. Three merged draw calls.
    const levelGroup = buildLevelGeometry(this.level, false);
    levelGroup.traverse(o => {
      if (o.name === 'floor') this.enhanceMaterials(o, 0.35, 'floor');
      else if (o.name.startsWith('wall_')) this.enhanceMaterials(o, 0.35, 'wall');
      else if (o.name.startsWith('cap_')) this.enhanceMaterials(o, 0.3, 'cap');
    });
    this.enhanceMaterials(levelGroup, 0.35);
    this.scene.add(levelGroup);
    this.createWallMarks();

    // Baked vertex AO on a subdivided static floor. Zero per-frame cost and
    // more stable than screen-space AO, which shimmers as the camera moves.
    const floorMesh = levelGroup.getObjectByName('floor') as THREE.Mesh | undefined;
    if (floorMesh) {
      const segX = Math.max(16, Math.ceil(w * 2));
      const segZ = Math.max(16, Math.ceil(h * 2));
      const floorGeo = new THREE.PlaneGeometry(w, h, segX, segZ);
      floorGeo.rotateX(-Math.PI / 2);
      const position = floorGeo.attributes.position as THREE.BufferAttribute;
      const colors = new Float32Array(position.count * 3);
      for (let i = 0; i < position.count; i++) {
        const x = position.getX(i), z = position.getZ(i);
        let nearest = 99;
        for (const wall of this.walls) {
          const cx = Math.max(wall.minX, Math.min(x, wall.maxX));
          const cz = Math.max(wall.minZ, Math.min(z, wall.maxZ));
          const distance = Math.hypot(x - cx, z - cz);
          if (distance < nearest) nearest = distance;
        }
        // Smooth single-ramp falloff; the old extra "nearby wall count" term
        // produced blotchy dark corners.
        const t = Math.min(1, nearest / 1.0);
        colors[i * 3] = colors[i * 3 + 1] = colors[i * 3 + 2] = 0.4 + 0.6 * t * t * (3 - 2 * t);
      }
      floorGeo.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
      floorMesh.geometry.dispose();
      floorMesh.geometry = floorGeo;
      (floorMesh.material as THREE.MeshStandardMaterial).vertexColors = true;
      floorMesh.castShadow = false;
    }

    if (this.options.blood !== false) {
      await this.loadBloodTextures();
      this.createBloodLayer();
    }

    this.spawnBarrels();
    this.spawnPickups();

    const p1 = this.level.spawns.player1[0];
    this.players.push(this.makePlayer(0, gltfs[0].scene, (this.options.p1 || 'swat') + '_', this.toWorldX(p1.x), this.toWorldZ(p1.y)));

    if (this.mode !== 'single') {
      const p2 = this.level.spawns.player2.find(p => p.facing !== 'hidden') ?? this.level.spawns.player2[0];
      this.players.push(this.makePlayer(1, gltfs[1].scene, (this.options.p2 || 'gijoe') + '_', this.toWorldX(p2.x), this.toWorldZ(p2.y)));
    }

    this.applyUpgradesUpTo(this.multiplier, true);
    this.initLevelCounters();
  }

  private makePlayer(index: number, model: THREE.Object3D, prefix: string, x: number, z: number): PlayerState {
    const rig = new CharacterRig(model, prefix, this.cfg, index * 0.8);
    rig.root.scale.setScalar(CHARACTER_SCALE);
    rig.root.position.set(x, 0, z);
    this.enhanceMaterials(rig.root, 0.5);
    this.scene.add(rig.root);

    const gun = new THREE.Mesh(
      new THREE.BoxGeometry(0.09, 0.11, 0.36),
      new THREE.MeshStandardMaterial({ color: 0x1b1b1f, roughness: 0.5 })
    );
    gun.position.set(0, 0.03, 0.22);
    rig.getJoint('hand_r')?.add(gun);

    const ammo: Record<string, number> = { pistol: Infinity, shotgun: 0, uzi: 0, railgun: 0, grenade: 0, rocket: 0, mine: 0, barrel: 0, fakewall: 0, chargepack: 0, devastator: 0, smartbomb: 0 };
    return {
      index, rig, pos: new THREE.Vector3(x, 0, z), vel: new THREE.Vector3(), spawn: new THREE.Vector3(x, 0, z),
      health: PLAYER_HEALTH, maxHealth: PLAYER_HEALTH, cooldown: 0, invuln: 200 / LOGIC_FPS,
      alive: true, respawn: 0, ammo, owned: new Set(['pistol']), current: 0,
      frags: 0, aim: new THREE.Vector3(0, 0, 1), fireWasDown: false,
      charge: 0, chargeWeapon: null,
      knock: new THREE.Vector3(), knockFrames: 0, knockAccum: 0,
    };
  }

  private toWorldX(px: number) { return px / SCALE - this.level.size.w / SCALE / 2; }
  private toWorldZ(py: number) { return py / SCALE - this.level.size.h / SCALE / 2; }

  // ------------------------------------------------------------------ UI

  /** Subscribe to UI events. Returns an unsubscribe function. */
  on(fn: (e: UiEvent) => void): () => void {
    this.listeners.push(fn);
    return () => { this.listeners = this.listeners.filter(l => l !== fn); };
  }

  private emit(e: UiEvent) {
    for (const fn of this.listeners) fn(e);
  }

  private toast(kind: ToastKind, text: string) {
    this.emit({ type: 'toast', kind, text });
  }

  private sound(id: string, opts: { volume?: number; delay?: number; rate?: number } = {}) {
    this.emit({ type: 'sound', id, ...opts });
  }

  setPaused(paused: boolean) {
    if (this.gameOver || this.paused === paused) return;
    this.paused = paused;
    // Keys held while a menu was open must not leak into the next frame.
    if (!paused) { this.keys.clear(); this.mouseDown = false; }
    for (const p of this.players) { p.charge = 0; p.chargeWeapon = null; }
    this.emit({ type: 'pause', paused });
  }

  togglePause() { this.setPaused(!this.paused); }

  /** Release input listeners, UI subscribers and GPU targets before the scene is discarded. */
  dispose() {
    this.inputAbort.abort();
    this.listeners = [];
    this.bloodRT?.dispose();
    this.bloodRT = null;
    this.bloodTextures.forEach(t => t.dispose());
    this.bloodTextures = [];
    this.bloodMaterials.forEach(m => m.dispose());
    this.bloodMaterials = [];
    this.bloodPoolMaterial?.dispose();
    this.bloodScorchMaterial?.dispose();
    if (this.wallMarks) {
      this.wallMarks.geometry.dispose();
      (this.wallMarks.material as THREE.Material).dispose();
      this.wallMarks = null;
    }
  }

  private charIdOf(index: number): string {
    return (index === 0 ? this.options.p1 : this.options.p2) || (index === 0 ? 'swat' : 'gijoe');
  }

  private mapNumber(): number {
    const n = Number(this.level.id.match(/_(\d+)$/)?.[1] ?? this.options.level ?? 1);
    return Math.min(18, Math.max(1, n || 1));
  }

  private nextUnlock(): { at: number; name: string } | null {
    if (this.mode === 'dm') return null;
    let best: OriginalUpgrade | null = null;
    for (let i = 0; i < this.upgradesList.length; i++) {
      if (this.appliedUpgrades.has(i)) continue;
      const u = this.upgradesList[i];
      if (!best || u.kills < best.kills) best = u;
    }
    return best ? { at: best.kills, name: best.nameZh ?? best.name } : null;
  }

  private hudWeapons(p: PlayerState): HudWeapon[] {
    const list: HudWeapon[] = [];
    const push = (w: WeaponSpec, key: number | null) => {
      const owned = p.owned.has(w.id);
      list.push({
        id: w.id, name: w.name, short: WEAPON_SHORT[w.id] ?? w.name, key,
        owned, active: p.current === WEAPONS.indexOf(w),
        ammo: p.ammo[w.id] ?? 0, ammoMax: this.ammoMaxOf(p, w),
      });
    };
    KEY_WEAPONS.forEach((id, i) => {
      const w = WEAPONS.find(s => s.id === id);
      if (w) push(w, i === 9 ? 0 : i + 1);
    });
    // Cycle-only weapons (no number key) only show up once owned.
    for (const w of WEAPONS) {
      if (!KEY_WEAPONS.includes(w.id) && p.owned.has(w.id)) push(w, null);
    }
    return list;
  }

  getHud(): HudState {
    const ratio = this.multiplier > 1 && this.multiplierTimerTotal > 0
      ? this.multiplierTimer / this.multiplierTimerTotal : 0;
    return {
      mode: this.mode,
      difficulty: this.options.difficulty ?? 0,
      mapNumber: this.mapNumber(),
      mapName: this.levelName(),
      mapCode: this.level.name,
      wave: this.levelIndex,
      score: this.score,
      kills: this.kills,
      multiplier: this.multiplier,
      multiplierRatio: Math.max(0, Math.min(1, ratio)),
      bestMultiplier: this.bestMultiplier,
      nextUnlock: this.nextUnlock(),
      zombies: this.zombies.filter(z => !z.dead).length,
      devils: this.devils.filter(d => !d.dead).length,
      elapsed: this.elapsed,
      fragTarget: this.fragTarget,
      paused: this.paused,
      gameOver: this.gameOver,
      hurt: this.hurtFlash,
      players: this.players.map(p => {
        const w = this.weaponOf(p);
        const ammo = p.ammo[w.id] ?? 0;
        return {
          index: p.index,
          charId: this.charIdOf(p.index),
          health: Math.max(0, Math.round(p.health)),
          maxHealth: p.maxHealth,
          alive: p.alive,
          respawn: Math.max(0, p.respawn),
          frags: p.frags,
          weaponId: w.id,
          weaponName: w.name,
          ammo,
          ammoMax: this.ammoMaxOf(p, w),
          chargeRatio: w.onRelease && p.chargeWeapon === w.id
            ? Math.min(1, p.charge / GRENADE_POWER_MAX) : 0,
          weapons: this.hudWeapons(p),
        };
      }),
    };
  }

  getResult(): GameResult {
    const winner = this.mode === 'dm'
      ? (this.players.find(p => p.frags >= this.fragTarget)?.index
        ?? this.players.slice().sort((a, b) => b.frags - a.frags)[0]?.index ?? null)
      : null;
    return {
      win: this.mode === 'dm' ? winner !== null : false,
      winner,
      mode: this.mode,
      difficulty: this.options.difficulty ?? 0,
      mapNumber: this.mapNumber(),
      mapName: this.levelName(),
      score: this.score,
      kills: this.kills,
      elapsed: this.elapsed,
      bestMultiplier: this.bestMultiplier,
      wave: this.levelIndex,
      frags: this.players.map(p => p.frags),
      chars: this.players.map(p => this.charIdOf(p.index)),
    };
  }

  /** NDC to window pixels, including the letterbox offset of the game canvas. */
  private toScreen(v: THREE.Vector3) {
    const r = this.renderer.domElement.getBoundingClientRect();
    return { x: r.left + (v.x * 0.5 + 0.5) * r.width, y: r.top + (-v.y * 0.5 + 0.5) * r.height };
  }

  /** Screen position of a player, used for the off-screen ally marker. */
  getPlayerScreen(index: number): { x: number; y: number; onScreen: boolean } | null {
    const p = this.players[index];
    if (!p) return null;
    const v = p.pos.clone();
    v.y = 0.3;
    v.project(this.camera);
    const onScreen = v.z > -1 && v.z < 1 && Math.abs(v.x) <= 1 && Math.abs(v.y) <= 1;
    return { ...this.toScreen(v), onScreen };
  }

  // ------------------------------------------------------------------ input

  private bindInput() {
    const signal = this.inputAbort.signal;
    addEventListener('keydown', e => {
      if (e.code === 'Space' || e.code.startsWith('Arrow')) e.preventDefault();
      this.keys.add(e.code);
      if ((e.code === 'KeyP' || e.code === 'Escape') && !this.gameOver) this.togglePause();
      // Menus own the keyboard while paused or after the run has ended.
      if (this.paused || this.gameOver) return;
      // P1: arrows move, Slash fires, Comma/Period switch weapons, 1-0 select.
      if (e.code === 'Comma') this.cycleWeapon(0, -1);
      if (e.code === 'Period') this.cycleWeapon(0, 1);
      const digit = e.code.match(/^(?:Digit|Numpad)([0-9])$/);
      if (digit) {
        const n = Number(digit[1]);
        const id = KEY_WEAPONS[n === 0 ? 9 : n - 1];
        const idx = WEAPONS.findIndex(w => w.id === id);
        if (idx >= 0) this.selectWeapon(0, idx);
      }
      // P2: Q/E switch weapons (Space fires).
      if (this.players.length > 1) {
        if (e.code === 'KeyQ') this.cycleWeapon(1, -1);
        if (e.code === 'KeyE') this.cycleWeapon(1, 1);
      }
    }, { signal });
    addEventListener('keyup', e => this.keys.delete(e.code), { signal });
    addEventListener('mousemove', e => {
      // The canvas is letterboxed to 4:3 in game, so aim coordinates must be
      // relative to the canvas rect, not the browser window.
      const r = this.renderer.domElement.getBoundingClientRect();
      this.mouseNdc.set(
        THREE.MathUtils.clamp(((e.clientX - r.left) / r.width) * 2 - 1, -1, 1),
        THREE.MathUtils.clamp(-((e.clientY - r.top) / r.height) * 2 + 1, -1, 1),
      );
    }, { signal });
    addEventListener('mousedown', e => { if (e.button === 0) this.mouseDown = true; }, { signal });
    addEventListener('mouseup', e => { if (e.button === 0) this.mouseDown = false; }, { signal });
    addEventListener('wheel', e => {
      if (this.paused || this.gameOver) return;
      if (Math.abs(e.deltaY) > 1) this.cycleWeapon(0, e.deltaY > 0 ? 1 : -1);
    }, { passive: true, signal });
    addEventListener('contextmenu', e => e.preventDefault(), { signal });
    addEventListener('blur', () => {
      this.mouseDown = false;
      this.keys.clear();
      for (const p of this.players) { p.charge = 0; p.chargeWeapon = null; p.fireWasDown = false; }
    }, { signal });
  }

  private selectWeapon(pi: number, index: number) {
    const p = this.players[pi];
    const spec = WEAPONS[index];
    if (!p || !spec || !p.owned.has(spec.id)) return;
    p.current = index;
    p.charge = 0; p.chargeWeapon = null;
    this.emit({ type: 'weapon', player: pi, weaponId: spec.id });
  }

  private cycleWeapon(pi: number, dir: number) {
    const p = this.players[pi];
    if (!p) return;
    for (let i = 1; i <= WEAPONS.length; i++) {
      const idx = (p.current + dir * i + WEAPONS.length * 4) % WEAPONS.length;
      if (p.owned.has(WEAPONS[idx].id)) {
        p.current = idx;
        p.charge = 0; p.chargeWeapon = null;
        this.emit({ type: 'weapon', player: pi, weaponId: WEAPONS[idx].id });
        return;
      }
    }
  }

  private weaponOf(p: PlayerState): WeaponSpec { return WEAPONS[p.current]; }

  private ammoMaxOf(p: PlayerState, w: WeaponSpec) {
    const mod = this.modOf(w.id);
    return (w.ammoMax === Infinity || mod.ammoInfinity) ? Infinity : Math.round(w.ammoMax * mod.ammo);
  }

  private consumeAmmo(p: PlayerState): boolean {
    const w = this.weaponOf(p);
    if (p.ammo[w.id] === Infinity) return true;
    if ((p.ammo[w.id] ?? 0) <= 0) {
      this.toast('warn', `${p.index === 0 ? '' : '玩家2 '}弹药耗尽`);
      p.current = 0;
      p.charge = 0; p.chargeWeapon = null;
      return false;
    }
    p.ammo[w.id] -= 1;
    return true;
  }

  // ------------------------------------------------------------------ update

  update(dt: number) {
    if (this.gameOver) {
      this.updateZombies(dt, true);
      this.updateDevils(dt, true);
      this.updateRigs(dt);
      return;
    }
    if (this.paused) return;

    const realDt = dt; // original charge timing used wall-clock getTimer()
    dt *= this.options.gameSpeed ?? 1;
    this.elapsed += dt;
    this.hurtFlash = Math.max(0, this.hurtFlash - dt * 2.5);
    this.shake = Math.max(0, this.shake - realDt * 3.5);

    this.updateCombo(dt);
    this.updateAim();
    this.updatePlayers(dt, realDt);
    this.updateZombies(dt, false);
    this.updateDevils(dt, false);
    this.separateEntities();
    this.updateTracers(dt);
    this.updateLobs(dt);
    this.updateHazards(dt);
    this.updateMines(dt);
    this.updateEffects(dt);
    this.updatePendingExplosions(dt);
    this.updatePickups(dt);
    this.updateSpawning(dt);
    this.updateRigs(dt);
    this.flushBlood();
  }

  private zombieSpawnRate() { return Math.max(50 - (this.levelIndex - 1), 1); }
  private zombieCap() { return Math.min(10 + (this.levelIndex - 1) * 5, 60); }
  private zombieTotal() { return 10 + (this.levelIndex - 1) * 5; }
  private devilSpawnRate() { return Math.max(500 - (this.levelIndex - 1), 50); }
  private devilCap() { return Math.min(this.levelIndex === 1 ? 1 : 1 + (this.levelIndex - 1) * 0.3, 5); }
  private devilTotal() { return this.levelIndex === 1 ? 1 : 1 + Math.floor((this.levelIndex - 1) * 0.25); }
  private speedUp() { return Math.min(1 + this.levelIndex / 100 * 10, 5); }

  private initLevelCounters() {
    this.zombieRemaining = this.zombieTotal();
    this.devilRemaining = this.devilTotal();
    this.zombieSpawnCounter = this.zombieSpawnRate();
    this.devilSpawnCounter = this.devilSpawnRate();
  }

  private advanceLevel() {
    if (this.mode === 'dm') return;
    this.levelIndex += 1;
    this.initLevelCounters();
    this.emit({ type: 'wave', level: this.levelIndex });
  }

  private initMods() {
    for (const w of WEAPONS) {
      this.mods[w.id] = { cd: 1, dmg: 1, ammo: 1, pellets: w.pellets, blast: 1, bang: 0, range: 1, cluster: false, auto: !!w.auto, ammoInfinity: w.ammoMax === Infinity };
    }
    for (const k of ['barrel_obj', 'mine_obj', 'chargepack_obj']) {
      this.mods[k] = { cd: 1, dmg: 1, ammo: 1, pellets: 1, blast: 1, bang: 0, range: 1, cluster: false, auto: false, ammoInfinity: false };
    }
  }

  private modOf(id: string): WeaponMod {
    return this.mods[id] ?? { cd: 1, dmg: 1, ammo: 1, pellets: 1, blast: 1, bang: 0, range: 1, cluster: false, auto: false, ammoInfinity: false };
  }

  private applyUpgradesUpTo(tier: number, silent = false): number {
    let applied = 0;
    for (let idx = 0; idx < this.upgradesList.length; idx++) {
      const u = this.upgradesList[idx];
      if (u.kills > tier || this.appliedUpgrades.has(idx)) continue;
      this.appliedUpgrades.add(idx);
      this.applyUpgrade(u, silent);
      applied++;
    }
    return applied;
  }

  private applyUpgrade(u: OriginalUpgrade, silent = false) {
    const prop = u.prop;
    if (u.classId === 'CThing_Creature_Player' && prop.startsWith('NW_')) {
      const id = prop.slice(3).toLowerCase();
      for (const p of this.players) {
        const spec = WEAPONS.find(w => w.id === id);
        if (!spec) continue;
        p.owned.add(id);
        p.ammo[id] = this.ammoMaxOf(p, spec);
        if (!silent) {
          this.toast('unlock', u.nameZh ?? u.name);
          // 原作 CUpgrades 选升级时播 Click；这里用短促的 Click2 采样。
          this.sound('click');
        }
      }
      return;
    }

    let target: string | null = null;
    if (u.classId.startsWith('CThing_Weapon_')) {
      target = u.classId.slice('CThing_Weapon_'.length).toLowerCase();
    } else if (u.classId === 'CThing_Object_Barrel') target = 'barrel_obj';
    else if (u.classId === 'CThing_Object_Mine') target = 'mine_obj';
    else if (u.classId === 'CThing_Object_ChargePack') target = 'chargepack_obj';
    if (!target) return;

    const m = this.modOf(target);
    const base = WEAPONS.find(w => w.id === target);
    if (!base) return;
    const baseCd = base.cooldown * LOGIC_FPS;
    switch (prop) {
      case 'FastFire': m.auto = true; break;
      case 'RapidFire':
        m.cd = Math.max(baseCd / 4, 2) / baseCd;
        m.auto = true;
        break;
      case 'DoubleDamage': m.dmg = 2; break;
      case 'QuadDamage': m.dmg = 4; break;
      case 'DoubleAmmo': m.ammo = 2; break;
      case 'QuadAmmo': m.ammo = 4; break;
      case 'WideShot': m.pellets = 3; break;
      case 'WiderShot': m.pellets = 5; break;
      case 'LongShot': m.range = 1.5; break;
      case 'InfinateRange': m.range = 100; break;
      case 'BigBang': m.bang = 1; break;
      case 'BiggerBang': m.bang = 2; break;
      case 'InfinateAmmo': m.ammoInfinity = true; break;
      case 'ClusterExplode': m.cluster = true; break;
      default: return;
    }
    // Original refills the weapon to its new capacity on ammo upgrades.
    if (prop === 'DoubleAmmo' || prop === 'QuadAmmo' || prop === 'InfinateAmmo') {
      const spec = WEAPONS.find(w => w.id === target);
      if (spec) for (const p of this.players) if (p.owned.has(target)) p.ammo[target] = this.ammoMaxOf(p, spec);
    }
    if (!silent) {
      this.toast('upgrade', u.nameZh ?? u.name);
      this.sound('click');
    }
  }

  private getMultiplierTicks(index: number): number {
    const i = 100 - (Math.min(index, 100) - 1);
    return Math.pow(i, 2.5) / 100000.00000000003 * (LOGIC_FPS * 3 - 3) + 3;
  }

  private updateCombo(dt: number) {
    // CUpgrades.Process returns early in DeathMatch, so the streak is static.
    if (this.mode === 'dm') return;

    if (this.multipleKillTimer > 0) {
      this.multipleKillTimer -= dt;
      if (this.multipleKillTimer <= 0) this.multipleKill = 0;
    }

    if (this.multiplier > 1) {
      this.multiplierTimer -= dt;
      while (this.multiplier > 1 && this.multiplierTimer <= 0) {
        this.multiplier--;
        this.multiplierTimerTotal = this.getMultiplierTicks(this.multiplier) / LOGIC_FPS;
        this.multiplierTimer = this.multiplierTimerTotal;
      }
      if (this.multiplier <= 1) {
        this.multiplier = 1;
        this.multiplierTimer = 0;
      }
    }
  }

  private registerKill(baseScore: number, at: THREE.Vector3, alwaysDrop = false) {
    if (this.mode === 'dm') return;
    this.kills += 1;

    // Fast chain: resets in about half a second; every 5th drops a pickup.
    this.multipleKill += 1;
    this.multipleKillTimer = this.getMultiplierTicks(this.multipleKill) / 6 / LOGIC_FPS;

    // Score/upgrade streak: one step per kill, decays over time.
    this.multiplier = Math.min(999, this.multiplier + 1);
    this.multiplierTimerTotal = this.getMultiplierTicks(this.multiplier) / LOGIC_FPS;
    this.multiplierTimer = this.multiplierTimerTotal;
    this.bestMultiplier = Math.max(this.bestMultiplier, this.multiplier);
    const unlocked = this.applyUpgradesUpTo(this.multiplier);

    const points = baseScore * this.multiplier;
    this.score += points;
    this.emitScore(points, at);

    if (alwaysDrop || this.multipleKill % 5 === 0) {
      this.dropPickup(at);
      if (unlocked === 0) {
        this.toast('info', alwaysDrop ? '补给掉落' : `连杀 x${this.multipleKill}：补给掉落`);
      }
    }
  }

  /** Project the kill position to screen pixels; the HUD floats the points there. */
  private emitScore(points: number, at: THREE.Vector3) {
    const p = at.clone();
    p.y = 0.42;
    p.project(this.camera);
    if (!Number.isFinite(p.x) || p.z < -1 || p.z > 1) return;
    this.emit({ type: 'score', points, ...this.toScreen(p) });
  }

  private dropPickup(at: THREE.Vector3) {
    const clearance = 0.12;
    for (const w of this.walls) {
      if (at.x > w.minX - clearance && at.x < w.maxX + clearance &&
          at.z > w.minZ - clearance && at.z < w.maxZ + clearance) return;
    }
    const type: 'health' | 'ammo' = Math.random() < 0.5 ? 'health' : 'ammo';
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(0.3, 0.3, 0.3),
      new THREE.MeshStandardMaterial({
        color: type === 'health' ? 0x22c55e : 0xeab308,
        emissive: type === 'health' ? 0x14532d : 0x78350f,
        roughness: 0.4,
      })
    );
    mesh.position.set(at.x, 0.35, at.z);
    this.addBlob(mesh, 0.85, -0.34, 0.6);
    this.scene.add(mesh);
    this.pickups.push({
      mesh, pos: mesh.position.clone(), type, cooldown: 0,
      life: 10, temporary: true,
    });
  }

  private updateAim() {
    this.raycaster.setFromCamera(this.mouseNdc, this.camera);
    this.raycaster.ray.intersectPlane(this.aimPlane, this.players[0]?.aim ?? new THREE.Vector3());
  }

  private moveVector(codeSet: (c: string) => boolean): THREE.Vector3 {
    const v = new THREE.Vector3();
    if (codeSet('up')) v.z -= 1;
    if (codeSet('down')) v.z += 1;
    if (codeSet('left')) v.x -= 1;
    if (codeSet('right')) v.x += 1;
    return v.lengthSq() > 0 ? v.normalize() : v;
  }

  private playerMove(p: PlayerState): THREE.Vector3 {
    if (this.players.length === 1) {
      return this.moveVector(k => (k === 'up' && (this.keys.has('ArrowUp') || this.keys.has('KeyW'))) ||
        (k === 'down' && (this.keys.has('ArrowDown') || this.keys.has('KeyS'))) ||
        (k === 'left' && (this.keys.has('ArrowLeft') || this.keys.has('KeyA'))) ||
        (k === 'right' && (this.keys.has('ArrowRight') || this.keys.has('KeyD'))));
    }
    if (p.index === 0) {
      return this.moveVector(k => (k === 'up' && this.keys.has('ArrowUp')) ||
        (k === 'down' && this.keys.has('ArrowDown')) ||
        (k === 'left' && this.keys.has('ArrowLeft')) ||
        (k === 'right' && this.keys.has('ArrowRight')));
    }
    return this.moveVector(k => (k === 'up' && this.keys.has('KeyW')) ||
      (k === 'down' && this.keys.has('KeyS')) ||
      (k === 'left' && this.keys.has('KeyA')) ||
      (k === 'right' && this.keys.has('KeyD')));
  }

  private separateEntities() {
    if (this.options.collisions === false) return;
    const circles: Array<{ pos: THREE.Vector3; radius: number; mass: number; fixed?: boolean }> = [];
    for (const p of this.players) if (p.alive) circles.push({ pos: p.pos, radius: PLAYER_RADIUS, mass: 2 });
    for (const z of this.zombies) if (!z.dead) circles.push({ pos: z.pos, radius: ZOMBIE_RADIUS, mass: 1 });
    for (const d of this.devils) if (!d.dead) circles.push({ pos: d.pos, radius: DEVIL_RADIUS, mass: 5 });
    for (const b of this.barrels) if (b.alive) circles.push({ pos: b.pos, radius: BARREL_RADIUS, mass: 10, fixed: true });

    for (let iter = 0; iter < 2; iter++) {
      for (let i = 0; i < circles.length; i++) {
        for (let j = i + 1; j < circles.length; j++) {
          const a = circles[i], b = circles[j];
          const dx = b.pos.x - a.pos.x, dz = b.pos.z - a.pos.z;
          let dxn = dx, dzn = dz;
          let d = Math.hypot(dxn, dzn);
          const minD = a.radius + b.radius;
          if (d >= minD) continue;
          if (d < 1e-6) {
            const angle = Math.random() * Math.PI * 2;
            dxn = Math.cos(angle);
            dzn = Math.sin(angle);
            // Keep the direction unit-length. Dividing by 1e-6 here used to
            // launch the player thousands of metres when a barrel was placed
            // exactly under them.
            d = 1;
          }
          const push = (minD - d) * 0.5;
          const nx = dxn / d, nz = dzn / d;
          const total = a.mass + b.mass;
          if (!a.fixed) {
            const ratio = b.fixed ? 1 : b.mass / total;
            a.pos.x -= nx * push * ratio;
            a.pos.z -= nz * push * ratio;
          }
          if (!b.fixed) {
            const ratio = a.fixed ? 1 : a.mass / total;
            b.pos.x += nx * push * ratio;
            b.pos.z += nz * push * ratio;
          }
        }
      }
    }
    // Separation can push an entity into a wall; re-clamp against solid walls.
    if (this.options.collisions !== false) {
      for (const p of this.players) if (p.alive) this.collide(p.pos, PLAYER_RADIUS);
      for (const z of this.zombies) if (!z.dead) this.collide(z.pos, ZOMBIE_RADIUS);
      for (const d of this.devils) if (!d.dead) this.collide(d.pos, DEVIL_RADIUS);
    }
  }

  private buildNavGrid() {
    this.navCols = Math.ceil((this.level.size.w / 100) / CELL_METERS);
    this.navRows = Math.ceil((this.level.size.h / 100) / CELL_METERS);
    this.navWalk = Array.from({ length: this.navRows }, () => Array(this.navCols).fill(true));
    const halfW = this.level.size.w / 200;
    const halfH = this.level.size.h / 200;
    for (let ry = 0; ry < this.navRows; ry++) {
      for (let rx = 0; rx < this.navCols; rx++) {
        const x = -halfW + (rx + 0.5) * CELL_METERS;
        const z = -halfH + (ry + 0.5) * CELL_METERS;
        for (const w of this.walls) {
          if (x > w.minX - PLAYER_RADIUS && x < w.maxX + PLAYER_RADIUS &&
              z > w.minZ - PLAYER_RADIUS && z < w.maxZ + PLAYER_RADIUS) {
            this.navWalk[ry][rx] = false;
            break;
          }
        }
      }
    }
  }

  private cellOf(pos: THREE.Vector3): { cx: number; cz: number } {
    const halfW = this.level.size.w / 200;
    const halfH = this.level.size.h / 200;
    return {
      cx: Math.max(0, Math.min(this.navCols - 1, Math.floor((pos.x + halfW) / CELL_METERS))),
      cz: Math.max(0, Math.min(this.navRows - 1, Math.floor((pos.z + halfH) / CELL_METERS))),
    };
  }

  private cellCentre(cx: number, cz: number): { x: number; z: number } {
    const halfW = this.level.size.w / 200;
    const halfH = this.level.size.h / 200;
    return { x: -halfW + (cx + 0.5) * CELL_METERS, z: -halfH + (cz + 0.5) * CELL_METERS };
  }

  private findPath(start: THREE.Vector3, goal: THREE.Vector3): Array<{ x: number; z: number }> {
    const a = this.cellOf(start), b = this.cellOf(goal);
    if (!this.navWalk[b.cz]?.[b.cx]) return [];
    const key = (x: number, y: number) => y * this.navCols + x;
    const h = (x: number, y: number) => Math.hypot(x - b.cx, y - b.cz);
    const open = new Map<number, { x: number; y: number; g: number; f: number }>();
    const closed = new Set<number>();
    const parents = new Map<number, number | null>();
    const startKey = key(a.cx, a.cz);
    open.set(startKey, { x: a.cx, y: a.cz, g: 0, f: h(a.cx, a.cz) });
    parents.set(startKey, null);
    const dirs = [[1,0],[-1,0],[0,1],[0,-1],[1,1],[1,-1],[-1,1],[-1,-1]];
    let guard = 0;
    while (open.size && guard++ < 5000) {
      let curKey = -1;
      let cur: { x: number; y: number; g: number; f: number } | null = null;
      for (const [k, v] of open) if (!cur || v.f < cur.f) { cur = v; curKey = k; }
      if (!cur || curKey < 0) break;
      open.delete(curKey);
      if (cur.x === b.cx && cur.y === b.cz) {
        const path: Array<{ x: number; z: number }> = [];
        let k: number | null = curKey;
        while (k !== null) {
          path.push(this.cellCentre(k % this.navCols, Math.floor(k / this.navCols)));
          k = parents.get(k) ?? null;
        }
        path.reverse();
        return path.slice(1);
      }
      closed.add(curKey);
      for (const [dx, dy] of dirs) {
        const nx = cur.x + dx, ny = cur.y + dy;
        if (nx < 0 || ny < 0 || nx >= this.navCols || ny >= this.navRows) continue;
        if (!this.navWalk[ny][nx]) continue;
        if (dx !== 0 && dy !== 0 && (!this.navWalk[cur.y][nx] || !this.navWalk[ny][cur.x])) continue;
        const nk = key(nx, ny);
        if (closed.has(nk)) continue;
        const g = cur.g + (dx !== 0 && dy !== 0 ? 1.414 : 1);
        const existing = open.get(nk);
        if (!existing || g < existing.g) {
          open.set(nk, { x: nx, y: ny, g, f: g + h(nx, ny) });
          parents.set(nk, curKey);
        }
      }
    }
    return [];
  }

  private moveWithSlide(pos: THREE.Vector3, move: THREE.Vector3, step: number, radius: number) {
    const start = pos.clone();
    pos.addScaledVector(move, step);
    if (this.options.collisions !== false) this.collide(pos, radius);
    if (this.options.collisions === false) return;
    const gained = pos.distanceTo(start);
    if (gained > step * 0.35) return;

    // Blocked: try sliding along the wall/barrel tangent instead of stopping dead.
    for (const angle of [Math.PI / 2, -Math.PI / 2, Math.PI / 4, -Math.PI / 4, Math.PI * 0.75, -Math.PI * 0.75]) {
      const tangent = move.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), angle);
      const test = start.clone().addScaledVector(tangent, step);
      this.collide(test, radius);
      if (test.distanceTo(start) > gained + 1e-4) {
        pos.copy(test);
        return;
      }
    }
    pos.copy(start);
  }

  private followPath(entity: { path: Array<{ x: number; z: number }>; pathTimer: number; pos: THREE.Vector3 }, speed: number, dt: number, goal: THREE.Vector3): THREE.Vector3 {
    entity.pathTimer -= dt;
    if (entity.pathTimer <= 0 || entity.path.length === 0) {
      entity.pathTimer = 0.6;
      entity.path = this.findPath(entity.pos, goal);
    }
    if (!entity.path.length) {
      const d = new THREE.Vector3(goal.x - entity.pos.x, 0, goal.z - entity.pos.z);
      return d.lengthSq() > 1e-6 ? d.normalize().multiplyScalar(speed) : new THREE.Vector3();
    }
    const wp = entity.path[0];
    const d = new THREE.Vector3(wp.x - entity.pos.x, 0, wp.z - entity.pos.z);
    if (d.length() < 0.18) {
      entity.path.shift();
      return this.followPath(entity, speed, 0, goal);
    }
    return d.normalize().multiplyScalar(speed);
  }

  private updatePlayers(dt: number, realDt: number) {
    for (const p of this.players) {
      if (!p.alive) {
        p.charge = 0; p.chargeWeapon = null; p.fireWasDown = false;
        if (this.mode === 'dm') {
          p.respawn -= dt;
          if (p.respawn <= 0) this.respawn(p);
        }
        continue;
      }
      p.cooldown = Math.max(0, p.cooldown - dt);
      p.invuln = Math.max(0, p.invuln - dt);
      if (p.health > 0 && p.health < p.maxHealth) {
        p.health = Math.min(p.maxHealth, p.health + (p.maxHealth / 30) * dt);
      }

      if (p.knockFrames > 0) {
        this.stepKnockback(p, dt, PLAYER_RADIUS);
        p.rig.root.position.copy(p.pos);
        continue;
      }

      const move = this.playerMove(p);
      if (move.lengthSq() > 0.001) {
        this.moveWithSlide(p.pos, move, PLAYER_SPEED * dt, PLAYER_RADIUS);
      }
      p.rig.root.position.copy(p.pos);

      if (p.index === 0) {
        const dir = new THREE.Vector3(p.aim.x - p.pos.x, 0, p.aim.z - p.pos.z);
        if (dir.lengthSq() > 0.001) {
          dir.normalize();
          p.rig.root.rotation.y = Math.atan2(dir.x, dir.z);
        }
      } else {
        if (move.lengthSq() > 0.001) {
          p.aim.set(p.pos.x + move.x * 4, 0, p.pos.z + move.z * 4);
          p.rig.root.rotation.y = Math.atan2(move.x, move.z);
        }
      }

      p.rig.setState(move.lengthSq() > 0 ? 'move' : 'idle');

      const held = p.index === 0
        ? (this.mouseDown || this.keys.has('Slash'))
        : this.keys.has('Space');
      const pressed = held && !p.fireWasDown;
      const released = !held && p.fireWasDown;
      p.fireWasDown = held;

      const w = this.weaponOf(p);
      if (w.onRelease) {
        // Original grenade: `mOnRelease = true`; hold time is clamped to
        // 0.25..0.75 and becomes the throw power (`CThing_Weapon_Grenade.Fire`).
        if (pressed && p.chargeWeapon === null) {
          p.charge = 0;
          p.chargeWeapon = w.id;
        } else if (held && p.chargeWeapon === w.id) {
          p.charge += realDt;
        }
        if (released && p.chargeWeapon !== null) {
          const chargedWeapon = p.chargeWeapon;
          const power = THREE.MathUtils.clamp(p.charge, GRENADE_POWER_MIN, GRENADE_POWER_MAX);
          p.charge = 0;
          p.chargeWeapon = null;
          if (chargedWeapon === w.id && p.cooldown <= 0 && this.consumeAmmo(p)) {
            this.fire(p, power);
          }
        }
        continue;
      }

      const isAuto = !!(w.auto || this.modOf(w.id).auto);
      const wantsFire = isAuto ? held : pressed;
      if (wantsFire && p.cooldown <= 0 && this.consumeAmmo(p)) {
        this.fire(p);
      }
    }
  }

  private fire(p: PlayerState, power = GRENADE_POWER_MIN) {
    const w = this.weaponOf(p);
    p.cooldown = w.cooldown * this.modOf(w.id).cd;
    p.rig.trigger(w.kind === 'grenade' ? 'throw' : 'fire');
    // 原作各武器的 Fire 采样；放置类武器在各自的分支里发声。
    const fireSfx: Record<string, string> = {
      pistol: 'pistol', shotgun: 'shotgun', uzi: 'uzi', railgun: 'railgun',
      rocket: 'rocket_launch', mine: 'mine_place', barrel: 'barrel_place',
      fakewall: 'barrel_place', chargepack: 'mine_place',
    };
    if (fireSfx[w.id]) this.sound(fireSfx[w.id]);
    // Fire from the actual gun muzzle, matching the original
    // GetWeaponPosition() but keeping the tracer visually attached to the gun.
    const origin = new THREE.Vector3();
    p.rig.getMuzzleWorldPosition(origin);
    if (origin.lengthSq() < 1e-4) origin.copy(p.pos).add(new THREE.Vector3(0, 0.2, 0));

    // Aim from the muzzle at the cursor point. Firing parallel to the
    // player-centre ray would offset every shot by the width of the gun and
    // make accurate aiming feel impossible at close range.
    const dir = new THREE.Vector3(p.aim.x - origin.x, 0, p.aim.z - origin.z);
    if (dir.lengthSq() < 0.001) {
      dir.set(p.aim.x - p.pos.x, 0, p.aim.z - p.pos.z);
      if (dir.lengthSq() < 0.001) dir.set(0, 0, 1);
    }
    dir.normalize();

    if (w.kind === 'mine') {
      this.placeMine(p, p.pos.clone());
      return;
    }
    if (w.kind === 'barrel') {
      // Original CThing_Weapon_Barrel places the barrel at the weapon
      // position (the muzzle), not at the player's centre.
      this.placeBarrel(origin.clone());
      return;
    }
    if (w.kind === 'wall') {
      this.placeFakeWall(p, p.pos.clone(), dir);
      return;
    }
    if (w.kind === 'chargepack') {
      if (p.ammo['chargepack'] === 0) {
        for (const c of this.charges.slice()) {
          this.explode(c.pos, WEAPONS.find(w => w.id === 'chargepack')!.damage * this.modOf('chargepack').dmg, p, 'chargepack');
          this.scene.remove(c.mesh);
          this.charges.splice(this.charges.indexOf(c), 1);
        }
      } else {
        const mesh = new THREE.Mesh(
          new THREE.BoxGeometry(0.22, 0.18, 0.22),
          new THREE.MeshStandardMaterial({ color: 0xd4a017, emissive: 0x553300 })
        );
        mesh.position.set(p.pos.x, 0.15, p.pos.z);
        this.scene.add(mesh);
        this.charges.push({ mesh, pos: p.pos.clone(), owner: p });
      }
      return;
    }
    if (w.kind === 'smartbomb') {
      this.explode(p.pos.clone(), w.damage * this.modOf(w.id).dmg, p, w.id);
      this.spawnExplosion(p.pos, 0x9ae6b4, 4, 0.8);
      return;
    }
    if (w.kind === 'grenade' || w.kind === 'rocket') {
      this.spawnLob(origin, dir, w, p, power);
      return;
    }

    const pellets = this.modOf(w.id).pellets;
    this.castBullet(origin, dir, w, p);
    for (let k = 1; k <= (pellets - 1) / 2; k++) {
      const a = (k * 1.25 * Math.PI) / 180;
      this.castBullet(origin, dir.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), a), w, p);
      this.castBullet(origin, dir.clone().applyAxisAngle(new THREE.Vector3(0, 1, 0), -a), w, p);
    }
  }

  private castBullet(origin: THREE.Vector3, dir: THREE.Vector3, w: WeaponSpec, owner: PlayerState) {
    const mod = this.modOf(w.id);
    const range = (w.rangeCells ?? 8) * CELL_METERS * mod.range;
    const end = origin.clone().addScaledVector(dir, range);

    // Find the nearest blocking hit along the segment.
    let bestDist = range;
    let hitTarget: object | null = null;
    let hitPoint = end.clone();
    let hitWall = false;
    let hitWallBox: WallBox | null = null;
    let hitBarrel: Barrel | null = null;
    let wallDist = range;

    const considerCircle = (pos: THREE.Vector3, radius: number, target: object) => {
      const t = this.rayCircle(origin, dir, pos, radius);
      if (t !== null && t < bestDist) {
        bestDist = t;
        hitTarget = target;
        hitWall = false;
        hitBarrel = null;
        hitPoint = origin.clone().addScaledVector(dir, t);
      }
    };

    for (const wall of this.walls) {
      const t = this.rayAabb(origin, dir, wall, range);
      if (t !== null && t * range < bestDist) {
        bestDist = t * range;
        wallDist = t * range;
        hitTarget = null;
        hitWall = true;
        hitWallBox = wall;
        hitBarrel = null;
        hitPoint = origin.clone().addScaledVector(dir, t * range);
      }
    }
    for (const z of this.zombies) if (!z.dead) considerCircle(z.pos, ZOMBIE_RADIUS, z);
    for (const d of this.devils) if (!d.dead) considerCircle(d.pos, DEVIL_RADIUS, d);
    if (this.mode === 'dm' || this.options.friendlyFire) {
      for (const p of this.players) if (p.alive && p !== owner) considerCircle(p.pos, PLAYER_RADIUS, p);
    }
    for (const br of this.barrels) if (br.alive) considerCircle(br.pos, BARREL_RADIUS, br);

    // Apply damage at the hit (railgun pierces creatures but not walls).
    if (hitTarget) {
      this.damageHitTarget(hitTarget, w.damage * mod.dmg, owner, origin);
    }
    if (w.pierce) {
      const inLine = (pos: THREE.Vector3, radius: number) => {
        const t = this.rayCircle(origin, dir, pos, radius);
        return t !== null && t <= wallDist;
      };
      for (const z of this.zombies) if (!z.dead && z !== hitTarget && inLine(z.pos, ZOMBIE_RADIUS)) {
        this.damageHitTarget(z, w.damage * mod.dmg, owner, origin);
      }
      for (const d of this.devils) if (!d.dead && d !== hitTarget && inLine(d.pos, DEVIL_RADIUS)) {
        this.damageHitTarget(d, w.damage * mod.dmg, owner, origin);
      }
    }
    if (hitBarrel) {
      hitBarrel.hp -= w.damage * mod.dmg;
      if (hitBarrel.hp <= 0) this.explodeBarrel(hitBarrel, owner);
    }
    if (hitWall || hitTarget || hitBarrel) this.spawnHitEffect(hitPoint, hitBarrel ? 0xffaa33 : 0xff4444);
    // CThing_Shot_Bullet：打墙随机播 Shot.HitWall.1~3.wav。
    if (hitWall) {
      this.sound('wall' + (1 + Math.floor(Math.random() * 3)));
      if (hitWallBox && !this.outerWalls.includes(hitWallBox)) {
        const n = this.wallFaceNormal(hitWallBox, hitPoint);
        this.addWallMark(hitPoint, n.nx, n.nz, 0.14 + Math.random() * 0.1);
      }
    }

    // Original bullet is a short-lived tracer, not a travelling projectile.
    const geo = new THREE.BufferGeometry().setFromPoints([origin, hitPoint]);
    const line = new THREE.Line(geo, new THREE.LineBasicMaterial({
      color: (w.id === 'railgun' ? new THREE.Color(0.35, 0.9, 1.7) : new THREE.Color(1.6, 1.2, 0.35)),
      transparent: true,
      opacity: 0.9,
    }));
    const glow = this.makeGlow(w.id === 'railgun' ? 0x66ccff : 0xffd060, 0.75);
    glow.position.copy(hitPoint);
    this.scene.add(line, glow);
    this.tracers.push({ line, glow, life: 0.1, maxLife: 0.1 });
  }

  private damageHitTarget(target: object, damage: number, owner: PlayerState, hitFrom?: THREE.Vector3) {
    if (this.zombies.includes(target as Zombie)) {
      const z = target as Zombie;
      if (hitFrom) this.applyKnockback(z, damage, hitFrom, 1, 'bullet');
      this.spawnBlood(z.pos, 1, 0.65);
      z.health -= damage;
      z.rig.trigger('hit');
      // 原作 CThing_Creature_Zombie：Damage/Death 都是四个环境声之一随机。
      this.sound('ambience' + (1 + Math.floor(Math.random() * 4)));
      this.emit({ type: 'hit', kill: z.health <= 0 });
      if (z.health <= 0) this.killZombie(z, owner);
    } else if (this.devils.includes(target as Devil)) {
      const d = target as Devil;
      if (hitFrom) this.applyKnockback(d, damage, hitFrom, 5, 'bullet');
      this.spawnBlood(d.pos, 1, 0.8);
      d.health -= damage;
      d.rig.trigger('hit');
      // 恶魔沿用僵尸的受击采样（见 CThing_Creature_Devil）。
      this.sound('ambience' + (1 + Math.floor(Math.random() * 4)));
      this.emit({ type: 'hit', kill: d.health <= 0 });
      if (d.health <= 0) this.killDevil(d, owner);
    } else if (this.players.includes(target as PlayerState)) {
      const p = target as PlayerState;
      if (p.alive && p.invuln <= 0) {
        if (hitFrom) this.applyKnockback(p, damage, hitFrom, 2, 'bullet');
        this.damagePlayer(p, damage, owner);
      }
    } else if (this.barrels.includes(target as Barrel)) {
      const br = target as Barrel;
      br.hp -= damage;
      if (br.hp <= 0) this.explodeBarrel(br, owner);
    }
  }

  /**
   * Reproduce CThing_Creature.ProcessAffects:
   *   bullet:    max(damage / 5 * 2 / 32, 0.3) / mass  cells per 25 Hz frame
   *   explosion: min(damage / 5 * 2 / 32 / mass, 0.3) cells per 25 Hz frame
   * The frame count is however long the 0.65 decay takes to fall below 0.01.
   */
  private applyKnockback(
    target: KnockBody,
    damage: number,
    from: THREE.Vector3,
    mass: number,
    kind: 'bullet' | 'explosion'
  ) {
    const dir = new THREE.Vector3(target.pos.x - from.x, 0, target.pos.z - from.z);
    if (dir.lengthSq() < 1e-8) return;
    dir.normalize();

    const raw = (damage * 2) / 5 / CELL_PX;
    const originalSpeed = kind === 'bullet'
      ? Math.max(raw, 0.3) / mass
      : Math.min(raw / mass, 0.3);
    target.knock.copy(dir).multiplyScalar(originalSpeed * KNOCKBACK_SCALE);

    // Keep the original hit-stun duration; only the visible travel shrinks.
    let len = originalSpeed;
    let frames = 0;
    while (len >= 0.01) {
      frames++;
      len *= 0.65;
    }
    target.knockFrames = Math.max(1, frames);
    target.knockAccum = 0;
    target.knockBleeds = kind === 'bullet';
    // The old path starts from the pre-hit position; force a fresh one.
    if (target.path) target.path.length = 0;
    if (target.pathTimer !== undefined) target.pathTimer = 0;
  }

  /** Advance one or more original 25 Hz knockback steps. */
  private stepKnockback(target: KnockBody, dt: number, radius: number): boolean {
    if (target.knockFrames <= 0) return false;
    target.knockAccum += dt * LOGIC_FPS;
    while (target.knockAccum >= 1 && target.knockFrames > 0) {
      target.knockAccum -= 1;
      const dx = target.knock.x * CELL_METERS;
      const dz = target.knock.z * CELL_METERS;
      // Railgun knockback can exceed a metre per 25 Hz frame. Sweep the step
      // so it cannot tunnel through thin walls.
      const dist = Math.hypot(dx, dz);
      const sub = Math.max(1, Math.ceil(dist / 0.12));
      for (let i = 0; i < sub; i++) {
        target.pos.x += dx / sub;
        target.pos.z += dz / sub;
        if (this.options.collisions !== false) this.collide(target.pos, radius);
      }
      if (target.knockBleeds) this.spawnBlood(target.pos, 1, 0.52);
      target.knock.multiplyScalar(0.65);
      target.knockFrames--;
    }
    if (target.knockFrames <= 0) {
      target.knock.set(0, 0, 0);
      target.knockAccum = 0;
    }
    return true;
  }

  private updateTracers(dt: number) {
    for (let i = this.tracers.length - 1; i >= 0; i--) {
      const t = this.tracers[i];
      t.life -= dt;
      const ratio = Math.max(0, t.life / t.maxLife);
      (t.line.material as THREE.LineBasicMaterial).opacity = ratio;
      (t.glow.material as THREE.SpriteMaterial).opacity = ratio * 0.9;
      if (t.life <= 0) {
        this.scene.remove(t.line, t.glow);
        t.line.geometry.dispose();
        (t.line.material as THREE.Material).dispose();
        (t.glow.material as THREE.Material).dispose();
        this.tracers.splice(i, 1);
      }
    }
  }

  private rayCircle(origin: THREE.Vector3, dir: THREE.Vector3, center: THREE.Vector3, radius: number): number | null {
    const ox = origin.x - center.x, oz = origin.z - center.z;
    const b = ox * dir.x + oz * dir.z;
    const c = ox * ox + oz * oz - radius * radius;
    const disc = b * b - c;
    if (disc < 0) return null;
    const t = -b - Math.sqrt(disc);
    return t >= 0 ? t : null;
  }

  private rayAabb(origin: THREE.Vector3, dir: THREE.Vector3, box: WallBox, range: number): number | null {
    let tmin = 0, tmax = 1;
    const axes: Array<[number, number, number, number]> = [
      [origin.x, dir.x, box.minX, box.maxX],
      [origin.z, dir.z, box.minZ, box.maxZ],
    ];
    for (const [o, d, lo, hi] of axes) {
      if (Math.abs(d) < 1e-9) {
        if (o < lo || o > hi) return null;
      } else {
        let t1 = (lo - o) / d / range;
        let t2 = (hi - o) / d / range;
        if (t1 > t2) [t1, t2] = [t2, t1];
        tmin = Math.max(tmin, t1);
        tmax = Math.min(tmax, t2);
        if (tmin > tmax) return null;
      }
    }
    return tmin >= 0 && tmin <= 1 ? tmin : null;
  }

  private spawnLob(origin: THREE.Vector3, dir: THREE.Vector3, w: WeaponSpec, owner: PlayerState, power: number) {
    const isGrenade = w.kind === 'grenade';
    const mesh = new THREE.Mesh(
      isGrenade
        ? new THREE.IcosahedronGeometry(0.09, 1)
        : new THREE.CylinderGeometry(0.05, 0.07, 0.28, 8),
      new THREE.MeshStandardMaterial({
        color: isGrenade ? 0x3f6b35 : 0x9aa0a8,
        emissive: isGrenade ? 0x101c08 : 0x331100,
        roughness: 0.5,
      })
    );
    mesh.position.copy(origin);
    // Original grenade spawns at z = 40 / cellSize cells above the floor.
    if (isGrenade) mesh.position.y = GRENADE_START_Z;
    if (!isGrenade) mesh.rotation.x = Math.PI / 2;
    this.scene.add(mesh);

    // Original mDelta: angle delta scaled by power, with mZ = 0.5 * power.
    const horizontal = dir.clone().setY(0).normalize();
    const vel = isGrenade
      ? horizontal.multiplyScalar(power * CELLS_PER_SECOND).setY(0.5 * power * CELLS_PER_SECOND)
      : horizontal.multiplyScalar(w.speed);
    // CThing_Shot_Rocket 发射时另播 Shot.Rocket.Fire.wav。
    if (!isGrenade) this.sound('rocket_fire');
    this.lobs.push({
      mesh, vel,
      damage: w.damage * this.modOf(w.id).dmg,
      life: isGrenade ? GRENADE_LIFE : 2.2,
      fuse: isGrenade ? GRENADE_LIFE : 0,
      kind: isGrenade ? 'grenade' : 'rocket',
      owner, modId: w.id,
    });
  }

  /** `CThing_Shot_ClusterShell`: one of four short-lived bomblets. */
  private spawnClusterShell(at: THREE.Vector3, angle: number, damage: number, owner: PlayerState | null) {
    const mesh = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.055, 0),
      new THREE.MeshStandardMaterial({ color: 0x6b8f3f, roughness: 0.5 })
    );
    mesh.position.set(at.x, 0.1, at.z);
    this.scene.add(mesh);
    const power = 0.05 + Math.random() * 0.05;
    const life = (16 + Math.floor(Math.random() * 8)) / LOGIC_FPS;
    this.lobs.push({
      mesh,
      vel: new THREE.Vector3(
        Math.cos(angle) * power * CELLS_PER_SECOND,
        // Cluster shells set mZ after the power scale, unlike grenades.
        0.5 * CELLS_PER_SECOND,
        Math.sin(angle) * power * CELLS_PER_SECOND,
      ),
      damage, life, fuse: life, kind: 'cluster',
      owner: owner ?? this.players[0],
    });
  }

  private placeMine(p: PlayerState, at: THREE.Vector3) {
    const mesh = new THREE.Mesh(
      new THREE.CylinderGeometry(0.12, 0.14, 0.05, 10),
      new THREE.MeshStandardMaterial({ color: 0x7a2f2f, emissive: 0x330000, roughness: 0.5 })
    );
    mesh.position.set(at.x, 0.04, at.z);
    this.scene.add(mesh);
    this.mines.push({ mesh, pos: new THREE.Vector3(at.x, 0, at.z), owner: p, arm: 0.8, detonate: 0 });
  }

  private updateBullets(dt: number) {
    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i];
      b.life -= dt;
      b.mesh.position.addScaledVector(b.dir, b.speed * dt);
      let remove = b.life <= 0;

      if (!remove) {
        for (let wi = this.walls.length - 1; wi >= 0; wi--) {
          const w = this.walls[wi];
          const p = b.mesh.position;
          if (p.x > w.minX && p.x < w.maxX && p.z > w.minZ && p.z < w.maxZ) {
            const idx = this.placedWalls.findIndex(pw => pw.box === w);
            if (idx >= 0) {
              this.placedWalls[idx].hp -= b.damage;
              if (this.placedWalls[idx].hp <= 0) {
                this.scene.remove(this.placedWalls[idx].mesh);
                this.walls.splice(wi, 1);
                this.placedWalls.splice(idx, 1);
              }
            }
            remove = true;
            break;
          }
        }
      }

      if (!remove) {
        for (const z of this.zombies) {
          if (z.dead || b.hit.has(z)) continue;
          if (this.horizontalDist(z.pos, b.mesh.position) < ZOMBIE_RADIUS + 0.04) {
            b.hit.add(z);
            z.health -= b.damage;
            z.rig.trigger('hit');
            this.emit({ type: 'hit', kill: z.health <= 0 });
            if (z.health <= 0) this.killZombie(z, b.owner);
            this.spawnHitEffect(b.mesh.position);
            if (!b.pierce) { remove = true; break; }
          }
        }
      }

      if (!remove) {
        for (const d of this.devils) {
          if (d.dead || b.hit.has(d)) continue;
          if (this.horizontalDist(d.pos, b.mesh.position) < DEVIL_RADIUS + 0.05) {
            b.hit.add(d);
            d.health -= b.damage;
            d.rig.trigger('hit');
            this.emit({ type: 'hit', kill: d.health <= 0 });
            if (d.health <= 0) this.killDevil(d, b.owner);
            this.spawnHitEffect(b.mesh.position);
            if (!b.pierce) { remove = true; break; }
          }
        }
      }

      if (!remove && (this.mode === 'dm' || this.options.friendlyFire === true)) {
        for (const p of this.players) {
          if (!p.alive || p === b.owner || b.hit.has(p)) continue;
          if (this.mode !== 'dm' && !this.options.friendlyFire) continue;
          if (this.horizontalDist(p.pos, b.mesh.position) < PLAYER_RADIUS + 0.05) {
            b.hit.add(p);
            this.damagePlayer(p, b.damage, b.owner);
            this.spawnHitEffect(b.mesh.position);
            if (!b.pierce) { remove = true; break; }
          }
        }
      }

      if (!remove) {
        for (const br of this.barrels) {
          if (!br.alive) continue;
          if (this.horizontalDist(br.pos, b.mesh.position) < BARREL_RADIUS) {
            br.hp -= b.damage;
            this.spawnHitEffect(b.mesh.position, 0xffaa33);
            if (br.hp <= 0) this.explodeBarrel(br, b.owner);
            if (!b.pierce) { remove = true; break; }
          }
        }
      }

      if (remove) this.removeBullet(b);
    }
  }

  private removeBullet(b: Bullet) {
    const i = this.bullets.indexOf(b);
    if (i >= 0) this.bullets.splice(i, 1);
    this.scene.remove(b.mesh);
    b.mesh.geometry.dispose();
    (b.mesh.material as THREE.Material).dispose();
  }

  private updateLobs(dt: number) {
    for (let i = this.lobs.length - 1; i >= 0; i--) {
      const l = this.lobs[i];
      l.life -= dt;
      const ballistic = l.kind !== 'rocket';
      if (ballistic) {
        l.fuse -= dt;
        // Original grenade: mDelta.mZ -= 0.06 each logic frame.
        l.vel.y -= GRENADE_GRAVITY * dt;
        if (l.vel.lengthSq() > 1e-4) {
          l.mesh.rotation.x += dt * 9;
          l.mesh.rotation.z += dt * 6;
        }
      }

      const next = l.mesh.position.clone().addScaledVector(l.vel, dt);

      if (ballistic && next.y < 0) {
        next.y = 0;
        if (l.vel.y < 0) {
          l.vel.y = Math.abs(l.vel.y);
          // Below 0.06 cells/frame the original clamps vertical velocity to 0.
          if (l.vel.y <= BOUNCE_MIN_SPEED) l.vel.y = 0;
          this.sound('grenade_bounce');
        }
        // Original `ScaleN(0.5)` damps the whole 3D delta, including height.
        l.vel.multiplyScalar(0.5);
      }

      const wall = this.lobWallAt(next);
      if (wall) {
        if (l.kind === 'rocket') {
          this.detonateLob(l);
          continue;
        }
        this.bounceOffWall(l, wall);
        next.copy(l.mesh.position);
      } else {
        l.mesh.position.copy(next);
      }

      if (l.kind === 'rocket' && this.lobHitTarget(l)) {
        this.detonateLob(l);
        continue;
      }
      if ((ballistic && l.fuse <= 0) || l.life <= 0) {
        this.detonateLob(l);
      }
    }
  }

  private detonateLob(l: Lob) {
    this.explode(l.mesh.position, l.damage, l.owner, l.modId);
    this.removeLob(l);
  }

  private lobWallAt(p: THREE.Vector3): WallBox | null {
    for (const w of this.walls) {
      if (p.x > w.minX && p.x < w.maxX && p.z > w.minZ && p.z < w.maxZ) return w;
    }
    return null;
  }

  /** Reflect a grenade off the wall face it came from, then damp like the original. */
  private bounceOffWall(l: Lob, wall: WallBox) {
    const p = l.mesh.position;
    const cx = THREE.MathUtils.clamp(p.x, wall.minX, wall.maxX);
    const cz = THREE.MathUtils.clamp(p.z, wall.minZ, wall.maxZ);
    let nx = 0, nz = 0;
    if (Math.abs(p.x - cx) >= Math.abs(p.z - cz)) nx = p.x >= cx ? 1 : -1;
    else nz = p.z >= cz ? 1 : -1;
    const dot = l.vel.x * nx + l.vel.z * nz;
    if (dot < 0) {
      l.vel.x -= 2 * dot * nx;
      l.vel.z -= 2 * dot * nz;
    }
    l.vel.x *= 0.25;
    l.vel.z *= 0.25;
    this.sound('grenade_bounce');
  }

  private lobHitTarget(l: Lob): boolean {
    for (const z of this.zombies) if (!z.dead && this.horizontalDist(z.pos, l.mesh.position) < ZOMBIE_RADIUS + 0.15) return true;
    for (const d of this.devils) if (!d.dead && this.horizontalDist(d.pos, l.mesh.position) < DEVIL_RADIUS + 0.15) return true;
    for (const br of this.barrels) if (br.alive && this.horizontalDist(br.pos, l.mesh.position) < BARREL_RADIUS + 0.1) return true;
    if (this.mode === 'dm') {
      for (const p of this.players) {
        if (p.alive && p !== l.owner && this.horizontalDist(p.pos, l.mesh.position) < PLAYER_RADIUS + 0.1) return true;
      }
    }
    return false;
  }

  private removeLob(l: Lob) {
    const i = this.lobs.indexOf(l);
    if (i >= 0) this.lobs.splice(i, 1);
    this.scene.remove(l.mesh);
    l.mesh.geometry.dispose();
    (l.mesh.material as THREE.Material).dispose();
  }

  private updateMines(dt: number) {
    for (let i = this.mines.length - 1; i >= 0; i--) {
      const m = this.mines[i];
      m.arm -= dt;
      if (m.arm > 0) continue;

      let boom = false;
      if (m.detonate > 0) {
        // Original contact starts a `mFPS * 2` (2s) countdown before the blast.
        m.detonate -= dt;
        m.mesh.scale.setScalar(1 + 0.12 * Math.sin(m.detonate * 30));
        boom = m.detonate <= 0;
      } else {
        let trigger = false;
        for (const z of this.zombies) if (!z.dead && this.horizontalDist(z.pos, m.pos) < 0.8) trigger = true;
        for (const d of this.devils) if (!d.dead && this.horizontalDist(d.pos, m.pos) < 0.9) trigger = true;
        // Mines are enemy-only: the planter and teammates can walk over them
        // safely. In deathmatch the other player counts as an enemy.
        if (this.mode === 'dm') {
          for (const p of this.players) {
            if (p.alive && p !== m.owner && this.horizontalDist(p.pos, m.pos) < 0.5) trigger = true;
          }
        }
        if (trigger) {
          // Original plays Object.Mine.Detonate.wav on contact, then waits 2s.
          this.sound('mine_detonate');
          m.detonate = 2;
        }
      }
      if (boom) {
        this.explode(m.pos, WEAPONS.find(w => w.id === 'mine')!.damage * this.modOf('mine').dmg, m.owner, 'mine');
        this.scene.remove(m.mesh);
        m.mesh.geometry.dispose();
        (m.mesh.material as THREE.Material).dispose();
        this.mines.splice(i, 1);
      }
    }
  }

  private explode(at: THREE.Vector3, damage: number, owner: PlayerState | null, modId?: string) {
    // Original: mRange = 2 + max(damage - 100, 0) * 0.005 cells; 1 cell = 0.32 m.
    const mod = modId ? this.modOf(modId) : null;
    const realRadius = (2 + Math.max(damage - 100, 0) * 0.005) * CELL_METERS * (mod?.blast ?? 1);
    this.sound('explosion');
    this.spawnExplosion(at, 0xff7a1f, 2.0, 0.45);
    this.spawnScorch(at, realRadius);
    this.shake = Math.min(1, this.shake + 0.55);

    if (mod?.cluster) {
      // CThing_Effect_Explosion: four shells every 90° with a ±22.5° jitter.
      const step = Math.PI / 2;
      for (let a = 0; a < Math.PI * 2; a += step) {
        this.spawnClusterShell(at, a + Math.random() * (step / 2) - step / 4, damage, owner);
      }
    }
    if (mod && mod.bang > 0) {
      // BigBang => 2 satellites, BiggerBang => 3; 1 cell away, 2..5 frames late.
      const step = (Math.PI * 2) / (mod.bang * 1.5);
      for (let a = 0; a < Math.PI * 2; a += step) {
        const angle = a + Math.random() * (step / 4) - step / 8;
        const child = at.clone().add(new THREE.Vector3(Math.cos(angle) * CELL_METERS, 0, Math.sin(angle) * CELL_METERS));
        this.pendingExplosions.push({
          pos: child, damage, owner, delay: (2 + Math.floor(Math.random() * 4)) / LOGIC_FPS,
        });
      }
    }

    // Original CThing_Affect_Explosion: full damage inside half the radius,
    // 75% up to 3/4, 50% at the rim.
    const falloff = (dist: number) => {
      const u = dist / realRadius;
      return u > 0.75 ? 0.5 : u > 0.5 ? 0.75 : 1;
    };
    for (const z of this.zombies) {
      if (z.dead) continue;
      const dist = this.horizontalDist(z.pos, at);
      if (dist < realRadius) {
        const dealt = damage * falloff(dist);
        this.applyKnockback(z, dealt, at, 1, 'explosion');
        this.spawnBlood(z.pos, 1, 0.72);
        z.health -= dealt;
        z.rig.trigger('hit');
        if (owner) this.emit({ type: 'hit', kill: z.health <= 0 });
        if (z.health <= 0) this.killZombie(z, owner);
      }
    }
    for (const d of this.devils) {
      if (d.dead) continue;
      const dist = this.horizontalDist(d.pos, at);
      if (dist < realRadius) {
        const dealt = damage * falloff(dist);
        this.applyKnockback(d, dealt, at, 5, 'explosion');
        this.spawnBlood(d.pos, 1, 0.8);
        d.health -= dealt;
        d.rig.trigger('hit');
        if (owner) this.emit({ type: 'hit', kill: d.health <= 0 });
        if (d.health <= 0) this.killDevil(d, owner);
      }
    }
    for (const p of this.players) {
      if (!p.alive || p.invuln > 0) continue;
      // Friendly fire only between players in DM or when the option is on.
      if (this.mode !== 'dm' && this.options.friendlyFire !== true && p !== owner) continue;
      const dist = this.horizontalDist(p.pos, at);
      if (dist < realRadius) {
        // Barrels keep the gentle self-damage so placing one never wipes P1.
        const dealt = modId === 'barrel_obj' ? BARREL_PLAYER_DAMAGE : damage * falloff(dist);
        this.applyKnockback(p, dealt, at, 2, 'explosion');
        this.damagePlayer(p, dealt, owner);
      }
    }
    for (const br of this.barrels) {
      if (!br.alive) continue;
      const dist = this.horizontalDist(br.pos, at);
      if (dist < realRadius) {
        br.hp -= damage * falloff(dist);
        if (br.hp <= 0) this.explodeBarrel(br, owner);
      }
    }
  }

  private killZombie(z: Zombie, owner: PlayerState | null) {
    z.dead = true;
    z.deadTime = 0;
    z.rig.setState('die');
    this.spawnBloodPool(z.pos);
    this.spawnBlood(z.pos, 6, 0.75);
    this.sound('ambience' + (1 + Math.floor(Math.random() * 4)));
    // 原作倒地动画结束时播 Creature.HitFloor.wav。
    this.sound('hit_floor', { delay: 0.55 });
    this.registerKill(100, z.pos);
  }

  private killDevil(d: Devil, owner: PlayerState | null) {
    d.dead = true;
    d.deadTime = 0;
    d.rig.setState('die');
    this.spawnBloodPool(d.pos);
    this.spawnBlood(d.pos, 8, 0.9);
    this.sound('ambience' + (1 + Math.floor(Math.random() * 4)));
    this.sound('hit_floor', { delay: 0.55 });
    this.registerKill(1000, d.pos, true);
  }

  private nearestPlayer(from: THREE.Vector3): PlayerState | null {
    let best: PlayerState | null = null, bd = Infinity;
    for (const p of this.players) {
      if (!p.alive) continue;
      const d = this.horizontalDist(p.pos, from);
      if (d < bd) { bd = d; best = p; }
    }
    return best;
  }

  private nearestHostile(from: THREE.Vector3, self: PlayerState): THREE.Vector3 | null {
    let best: THREE.Vector3 | null = null, bd = Infinity;
    const consider = (v: THREE.Vector3) => {
      const d = this.horizontalDist(v, from);
      if (d < bd) { bd = d; best = v; }
    };
    for (const z of this.zombies) if (!z.dead) consider(z.pos);
    for (const d of this.devils) if (!d.dead) consider(d.pos);
    if (this.mode === 'dm') {
      for (const p of this.players) if (p.alive && p !== self) consider(p.pos);
    }
    return best;
  }

  private updateZombies(dt: number, frozen: boolean) {
    for (let i = this.zombies.length - 1; i >= 0; i--) {
      const z = this.zombies[i];
      if (z.dead) {
        // Lethal hits still shove the body for the remaining hit frames,
        // matching State_BulletHit which moves before checking mStateCount.
        if (z.knockFrames > 0) {
          this.stepKnockback(z, dt, ZOMBIE_RADIUS);
          z.rig.root.position.copy(z.pos);
        }
        z.deadTime += dt;
        if (z.deadTime > 5) { this.scene.remove(z.rig.root); this.zombies.splice(i, 1); }
        continue;
      }
      if (frozen) continue;
      if (z.knockFrames > 0) {
        this.stepKnockback(z, dt, ZOMBIE_RADIUS);
        z.rig.root.position.copy(z.pos);
        continue;
      }
      const target = this.nearestPlayer(z.pos);
      if (!target) continue;
      const to = new THREE.Vector3(target.pos.x - z.pos.x, 0, target.pos.z - z.pos.z);
      const dist = to.length();
      if (dist > 0.001) to.normalize();
      if (dist > ZOMBIE_ATTACK_RANGE) {
        const step = this.followPath(z, ZOMBIE_SPEED * this.speedUp(), dt, target.pos);
        z.vel.copy(step);
        z.pos.addScaledVector(step, dt);
        if (this.options.collisions !== false) this.collide(z.pos, ZOMBIE_RADIUS);
        z.rig.setState('move');
      } else {
        z.rig.setState('idle');
        z.attackCd -= dt;
        if (z.attackCd <= 0) {
          z.attackCd = ZOMBIE_ATTACK_CD;
          z.rig.trigger('attack');
          this.sound('zombie_attack');
          this.damagePlayer(target, ZOMBIE_DAMAGE, null);
        }
      }
      z.rig.root.position.copy(z.pos);
      z.rig.root.rotation.y = Math.atan2(to.x, to.z);
    }
  }

  private updateDevils(dt: number, frozen: boolean) {
    for (let i = this.devils.length - 1; i >= 0; i--) {
      const d = this.devils[i];
      if (d.dead) {
        if (d.knockFrames > 0) {
          this.stepKnockback(d, dt, DEVIL_RADIUS);
          d.rig.root.position.copy(d.pos);
        }
        d.deadTime += dt;
        if (d.deadTime > 6) { this.scene.remove(d.rig.root); this.devils.splice(i, 1); }
        continue;
      }
      if (frozen) continue;
      if (d.knockFrames > 0) {
        this.stepKnockback(d, dt, DEVIL_RADIUS);
        d.rig.root.position.copy(d.pos);
        continue;
      }
      const target = this.nearestPlayer(d.pos);
      if (!target) continue;
      const to = new THREE.Vector3(target.pos.x - d.pos.x, 0, target.pos.z - d.pos.z);
      const dist = to.length();
      if (dist > 0.001) to.normalize();
      if (dist > DEVIL_RANGE) {
        const step = this.followPath(d, DEVIL_SPEED * this.speedUp(), dt, target.pos);
        d.vel.copy(step);
        d.pos.addScaledVector(step, dt);
        if (this.options.collisions !== false) this.collide(d.pos, DEVIL_RADIUS);
        d.rig.setState('move');
      } else {
        d.rig.setState('idle');
        d.attackCd -= dt;
        if (d.attackCd <= 0) {
          d.attackCd = DEVIL_ATTACK_CD;
          d.rig.trigger('attack');
          const hand = new THREE.Vector3();
          d.rig.getJoint('hand_r')?.getWorldPosition(hand);
          if (hand.lengthSq() < 1e-4) hand.copy(d.pos);
          hand.y = 0.84 * CELL_METERS;
          const dir = new THREE.Vector3(target.pos.x - d.pos.x, 0, target.pos.z - d.pos.z).normalize();
          this.spawnHazard(hand.clone().addScaledVector(dir, 0.2), dir, d);
        }
      }
      d.rig.root.position.copy(d.pos);
      d.rig.root.rotation.y = Math.atan2(to.x, to.z);
    }
  }

  private spawnHazard(origin: THREE.Vector3, dir: THREE.Vector3, owner: Devil | null = null) {
    const radius = 0.25 * CELL_METERS;
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(radius, 10, 10),
      new THREE.MeshBasicMaterial({ color: 0xff5a1f })
    );
    mesh.position.copy(origin);
    this.scene.add(mesh);
    const speed = 0.15 * CELL_METERS * LOGIC_FPS;
    this.hazards.push({ mesh, vel: dir.clone().multiplyScalar(speed), life: 6, radius, owner });
  }

  private updateHazards(dt: number) {
    for (let i = this.hazards.length - 1; i >= 0; i--) {
      const h = this.hazards[i];
      h.life -= dt;
      h.vel.multiplyScalar(Math.pow(1.02, dt * LOGIC_FPS));
      h.mesh.position.addScaledVector(h.vel, dt);

      let hit = false;
      for (const w of this.walls) {
        const p = h.mesh.position;
        const cx = Math.max(w.minX, Math.min(p.x, w.maxX));
        const cz = Math.max(w.minZ, Math.min(p.z, w.maxZ));
        if (Math.hypot(p.x - cx, p.z - cz) < h.radius) { hit = true; break; }
      }
      if (!hit) {
        for (const br of this.barrels) {
          if (br.alive && this.horizontalDist(br.pos, h.mesh.position) < BARREL_RADIUS + h.radius) {
            br.hp -= 50;
            if (br.hp <= 0) this.explodeBarrel(br, null);
            hit = true;
            break;
          }
        }
      }
      if (!hit) {
        for (const z of this.zombies) {
          if (!z.dead && this.horizontalDist(z.pos, h.mesh.position) < ZOMBIE_RADIUS + h.radius) { hit = true; break; }
        }
      }
      if (!hit) {
        for (const d of this.devils) {
          if (!d.dead && d !== h.owner && this.horizontalDist(d.pos, h.mesh.position) < DEVIL_RADIUS + h.radius) { hit = true; break; }
        }
      }
      if (!hit) {
        for (const p of this.players) {
          if (p.alive && this.horizontalDist(p.pos, h.mesh.position) < PLAYER_RADIUS + h.radius) { hit = true; break; }
        }
      }
      if (!hit) {
        for (const m of this.mines) {
          if (this.horizontalDist(m.pos, h.mesh.position) < h.radius + 0.14) { hit = true; break; }
        }
      }

      if (hit || h.life <= 0) {
        if (hit) this.fireballBlast(h.mesh.position, DEVIL_DAMAGE);
        this.scene.remove(h.mesh);
        h.mesh.geometry.dispose();
        (h.mesh.material as THREE.Material).dispose();
        this.hazards.splice(i, 1);
      }
    }
  }

  private fireballBlast(at: THREE.Vector3, damage: number) {
    const radius = 0.25 * CELL_METERS;
    this.spawnExplosion(at, 0xff5a1f, 1.4, 0.25);
    for (const p of this.players) {
      if (p.alive && this.horizontalDist(p.pos, at) < PLAYER_RADIUS + radius) this.damagePlayer(p, damage, null);
    }
    for (const z of this.zombies) {
      if (!z.dead && this.horizontalDist(z.pos, at) < ZOMBIE_RADIUS + radius) {
        this.spawnBlood(z.pos, 1, 0.65);
        z.health -= damage;
        if (z.health <= 0) this.killZombie(z, null);
      }
    }
    for (const d of this.devils) {
      if (!d.dead && this.horizontalDist(d.pos, at) < DEVIL_RADIUS + radius) {
        this.spawnBlood(d.pos, 1, 0.8);
        d.health -= damage;
        if (d.health <= 0) this.killDevil(d, null);
      }
    }
    for (const br of this.barrels) {
      if (br.alive && this.horizontalDist(br.pos, at) < BARREL_RADIUS + radius) {
        br.hp -= damage;
        if (br.hp <= 0) this.explodeBarrel(br, null);
      }
    }
  }

  private damagePlayer(p: PlayerState, amount: number, source: PlayerState | null) {
    if (p.invuln > 0 || !p.alive) return;
    this.spawnBlood(p.pos, 1, 0.6);
    p.health = Math.max(0, p.health - amount);
    p.invuln = 0.55;
    this.hurtFlash = 1;
    p.rig.trigger('hit');
    if (p.health <= 0) this.killPlayer(p, source);
  }

  private killPlayer(p: PlayerState, source: PlayerState | null) {
    p.alive = false;
    p.rig.setState('die');
    this.spawnBloodPool(p.pos);
    this.spawnBlood(p.pos, 6, 0.75);
    // CThing_Creature_Player：Death 用 Scream.1，倒地后再播 HitFloor。
    this.sound('scream1');
    this.sound('hit_floor', { delay: 0.55 });
    if (this.mode === 'dm') {
      if (source && source !== p) source.frags++;
      p.respawn = 2.4;
      this.dropPickup(p.pos);
      if (this.players.some(pl => pl.frags >= this.fragTarget)) this.endGame(true);
    } else if (this.players.every(pl => !pl.alive)) {
      this.endGame(false);
    }
  }

  private respawn(p: PlayerState) {
    p.alive = true;
    p.health = p.maxHealth;
    p.pos.copy(p.spawn);
    p.knock.set(0, 0, 0);
    p.knockFrames = 0;
    p.knockAccum = 0;
    p.rig.root.position.copy(p.pos);
    p.rig.root.rotation.set(0, 0, 0);
    p.rig.setState('idle');
    p.invuln = 25 / LOGIC_FPS;
  }

  private spawnBarrels() {
    for (const p of this.level.barrels) {
      const pos = new THREE.Vector3(this.toWorldX(p.x), 0, this.toWorldZ(p.y));
      const group = new THREE.Group();
      const body = new THREE.Mesh(
        new THREE.CylinderGeometry(0.13, 0.14, 0.32, 14),
        new THREE.MeshStandardMaterial({ color: 0x8d939c, roughness: 0.55, metalness: 0.2 })
      );
      body.position.y = 0.16;
      body.castShadow = true;
      body.receiveShadow = true;
      const band = new THREE.Mesh(
        new THREE.CylinderGeometry(0.135, 0.135, 0.08, 14),
        new THREE.MeshStandardMaterial({ color: 0xb03030, roughness: 0.5 })
      );
      band.position.y = 0.22;
      group.add(body, band);
      this.addBlob(group, 0.8, 0.008, 0.45);
      group.position.copy(pos);
      group.rotation.y = Math.random() * Math.PI;
      this.scene.add(group);
      this.barrels.push({ mesh: group, pos, hp: BARREL_HP, alive: true });
    }
  }

  private explodeBarrel(barrel: Barrel, owner: PlayerState | null) {
    if (!barrel.alive) return;
    barrel.alive = false;
    this.scene.remove(barrel.mesh);
    this.spawnExplosion(barrel.pos, 0xff7a1f, 2.2, 0.55);
    this.explode(barrel.pos, BARREL_DAMAGE, owner, 'barrel_obj');
  }

  private placeBarrel(at: THREE.Vector3) {
    const group = new THREE.Group();
    const body = new THREE.Mesh(
      new THREE.CylinderGeometry(0.13, 0.14, 0.32, 14),
      new THREE.MeshStandardMaterial({ color: 0x8d939c, roughness: 0.55, metalness: 0.2 })
    );
    body.position.y = 0.16;
    body.castShadow = true;
    body.receiveShadow = true;
    const band = new THREE.Mesh(
      new THREE.CylinderGeometry(0.135, 0.135, 0.08, 14),
      new THREE.MeshStandardMaterial({ color: 0xb03030, roughness: 0.5 })
    );
    band.position.y = 0.22;
    group.add(body, band);
    this.addBlob(group, 0.8, 0.008, 0.45);
    const pos = new THREE.Vector3(at.x, 0, at.z);
    group.position.copy(pos);
    this.scene.add(group);
    this.barrels.push({ mesh: group, pos, hp: BARREL_HP, alive: true });
  }

  private placeFakeWall(p: PlayerState, at: THREE.Vector3, dir: THREE.Vector3) {
    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1.0, 1.1, 0.18),
      new THREE.MeshStandardMaterial({ color: 0x9a7b58, roughness: 0.8 })
    );
    mesh.position.set(at.x + dir.x * 0.7, 0.55, at.z + dir.z * 0.7);
    const angle = Math.atan2(dir.x, dir.z);
    mesh.rotation.y = angle;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    this.scene.add(mesh);
    // The rendered wall is a 1.0 × 0.18 plank oriented by `angle`; the collision
    // AABB must enclose that rotated rectangle, not a fixed 1 × 1 square.
    const halfX = Math.abs(Math.cos(angle)) * 0.5 + Math.abs(Math.sin(angle)) * 0.09;
    const halfZ = Math.abs(Math.sin(angle)) * 0.5 + Math.abs(Math.cos(angle)) * 0.09;
    const box: WallBox = {
      minX: mesh.position.x - halfX, maxX: mesh.position.x + halfX,
      minZ: mesh.position.z - halfZ, maxZ: mesh.position.z + halfZ,
    };
    this.walls.push(box);
    this.placedWalls.push({ mesh, hp: WEAPONS.find(w => w.id === 'fakewall')!.damage, box });
  }

  private spawnPickups() {
    const types: Array<'health' | 'ammo'> = ['health', 'ammo'];
    this.level.pickups.forEach((p, i) => {
      const type = types[i % types.length];
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(0.3, 0.3, 0.3),
        new THREE.MeshStandardMaterial({
          color: type === 'health' ? 0x22c55e : 0xeab308,
          emissive: type === 'health' ? 0x14532d : 0x78350f,
          roughness: 0.4,
        })
      );
      mesh.position.set(this.toWorldX(p.x), 0.35, this.toWorldZ(p.y));
      this.addBlob(mesh, 0.85, -0.34, 0.6);
      this.scene.add(mesh);
      this.pickups.push({ mesh, pos: mesh.position.clone(), type, cooldown: 0 });
    });
  }

  private updatePickups(dt: number) {
    for (let i = this.pickups.length - 1; i >= 0; i--) {
      const p = this.pickups[i];
      if (p.life !== undefined) {
        p.life -= dt;
        if (p.life <= 0) { this.removePickup(i); continue; }
      }
      if (p.cooldown > 0) {
        p.cooldown -= dt;
        p.mesh.visible = p.cooldown <= 0;
        continue;
      }
      p.mesh.rotation.y += dt * 1.6;
      const collector = this.players.find(pl => pl.alive && this.horizontalDist(pl.pos, p.mesh.position) < 0.5);
      if (!collector) continue;
      // CThing_Object_Pickup 拾取时播 Object.Pickup.wav。
      this.sound('pickup');
      // Original weighting: each missing-ammo weapon gets weight (1 - ammo/max)*0.75 + 0.25;
      // missing health gets weight (1 - hp/max) * totalWeaponWeight.
      const entries: Array<{ kind: 'heal' } | { kind: 'weapon'; w: WeaponSpec }> = [];
      let total = 0;
      for (const w of WEAPONS) {
        if (w.id === 'pistol' || !collector.owned.has(w.id)) continue;
        const max = this.ammoMaxOf(collector, w);
        if (max === Infinity) continue;
        const weight = (1 - (collector.ammo[w.id] ?? 0) / max) * 0.75 + 0.25;
        entries.push({ kind: 'weapon', w });
        total += weight;
        (entries[entries.length - 1] as any).weight = weight;
      }
      const missingHp = collector.maxHealth - collector.health;
      if (missingHp > 0) {
        const weight = (1 - collector.health / collector.maxHealth) * total;
        entries.push({ kind: 'heal' });
        (entries[entries.length - 1] as any).weight = weight;
        total += weight;
      }
      if (total > 0) {
        let roll = Math.random() * total;
        let pick: any = entries[entries.length - 1];
        for (const e of entries) {
          roll -= (e as any).weight;
          if (roll <= 0) { pick = e; break; }
        }
        const who = collector.index === 0 ? '' : '玩家2 ';
        if (pick.kind === 'heal') {
          collector.health = collector.maxHealth;
          this.toast('pickup', who + '生命恢复');
        } else {
          collector.ammo[pick.w.id] = this.ammoMaxOf(collector, pick.w);
          this.toast('pickup', who + '拾取 ' + pick.w.name);
        }
      }
      if (p.temporary) {
        this.removePickup(i);
      } else {
        p.cooldown = this.mode === 'dm' ? 10 : 30;
        p.mesh.visible = false;
      }
    }
  }

  private removePickup(index: number) {
    const p = this.pickups[index];
    if (!p) return;
    this.scene.remove(p.mesh);
    p.mesh.traverse(o => {
      const mesh = o as THREE.Mesh;
      if (mesh.geometry) mesh.geometry.dispose();
      const mats = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
      mats.forEach(m => m.dispose());
    });
    this.pickups.splice(index, 1);
  }

  private async loadBloodTextures() {
    // Same recipe as tools/build_blood_textures.py: a lobed polygon plus
    // satellite drops, supersampled 4x and downscaled. Drawn at runtime so the
    // seven decals need no PNG downloads and no HTTP requests.
    const SIZE = 256;
    const SS = 4;
    const CANVAS = SIZE * SS;

    const make = (seed: number, pool: boolean): THREE.Texture => {
      const hi = document.createElement('canvas');
      hi.width = hi.height = CANVAS;
      const ctx = hi.getContext('2d')!;

      // mulberry32 gives each decal a stable, independent shape.
      let s = seed >>> 0;
      const rand = () => {
        s = (s + 0x6D2B79F5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const range = (a: number, b: number) => a + rand() * (b - a);
      const int = (a: number, b: number) => Math.floor(range(a, b + 1));

      const cx = CANVAS / 2;
      const cy = CANVAS / 2;
      const radius = CANVAS * (pool ? 0.365 : 0.335);
      ctx.fillStyle = `rgb(${int(198, 226)},${int(30, 50)},${int(28, 48)})`;

      const lobes = int(3, 6);
      const phase = rand() * Math.PI * 2;
      ctx.beginPath();
      for (let i = 0; i < 96; i++) {
        const a = i / 96 * Math.PI * 2;
        let wobble = 0.07 * Math.sin(a * (lobes * 2) + phase);
        wobble += 0.045 * Math.sin(a * 7 - phase * 1.7);
        const r = radius * (0.82 + 0.13 * Math.sin(a * lobes + phase) + wobble + range(-0.025, 0.025));
        const x = cx + Math.cos(a) * r;
        const y = cy + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.fill();

      for (let i = 0, n = int(pool ? 3 : 2, pool ? 6 : 4); i < n; i++) {
        const a = rand() * Math.PI * 2;
        const dist = radius * range(0.55, 0.9);
        const rr = radius * range(0.12, 0.24);
        const x = cx + Math.cos(a) * dist;
        const y = cy + Math.sin(a) * dist;
        ctx.beginPath();
        ctx.ellipse(x, y, rr, rr * range(0.8, 1.15), 0, 0, Math.PI * 2);
        ctx.fill();
      }

      for (let i = 0, n = pool ? 20 : 14; i < n; i++) {
        const a = rand() * Math.PI * 2;
        const dist = radius * range(1.02, 1.38);
        const r = CANVAS * (rand() < 0.8 ? range(0.003, 0.014) : range(0.012, 0.022));
        const x = cx + Math.cos(a) * dist;
        const y = cy + Math.sin(a) * dist;
        if (rand() < 0.18) {
          const ex = x + Math.cos(a) * r * 1.7;
          const ey = y + Math.sin(a) * r * 1.7;
          ctx.beginPath();
          ctx.ellipse((x + ex) / 2, (y + ey) / 2, Math.abs(ex - x) / 2 + r, Math.abs(ey - y) / 2 + r, 0, 0, Math.PI * 2);
        } else {
          ctx.beginPath();
          ctx.arc(x, y, r, 0, Math.PI * 2);
        }
        ctx.fill();
      }

      const lo = document.createElement('canvas');
      lo.width = lo.height = SIZE;
      const lctx = lo.getContext('2d')!;
      lctx.imageSmoothingEnabled = true;
      lctx.imageSmoothingQuality = 'high';
      lctx.drawImage(hi, 0, 0, SIZE, SIZE);
      const texture = new THREE.CanvasTexture(lo);
      texture.colorSpace = THREE.SRGBColorSpace;
      texture.anisotropy = 4;
      return texture;
    };

    const textures = Array.from({ length: 7 }, (_, i) => make(4401 + i, i === 6));
    this.bloodTextures = textures.slice(0, 6);
    this.bloodMaterials = this.bloodTextures.map(t => this.makeBloodMaterial(t));
    this.bloodPoolMaterial = this.makeBloodMaterial(textures[6]);
    // Scorch marks live in the same floor decal texture as blood (original
    // `Draw_ScorchMark` draws into bmFloor, not separate objects).
    this.bloodScorchMaterial = this.makeBloodMaterial(getScorchTexture());
  }

  private makeBloodMaterial(texture: THREE.Texture) {
    return new THREE.MeshBasicMaterial({
      map: texture,
      transparent: true,
      opacity: 1,
      alphaTest: 0.01,
      depthTest: false,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    });
  }

  private createBloodLayer() {
    const w = this.level.size.w / SCALE;
    const h = this.level.size.h / SCALE;
    const desired = Math.ceil(Math.max(w, h) * 96);
    const resolution = Math.min(2048, Math.max(1024, THREE.MathUtils.ceilPowerOfTwo(desired)));
    const rt = new THREE.WebGLRenderTarget(resolution, resolution, {
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      depthBuffer: false,
      stencilBuffer: false,
      type: THREE.UnsignedByteType,
    });
    rt.texture.colorSpace = THREE.LinearSRGBColorSpace;
    rt.texture.generateMipmaps = false;
    this.bloodRT = rt;

    const prevTarget = this.renderer.getRenderTarget();
    const prevColor = this.renderer.getClearColor(new THREE.Color());
    const prevAlpha = this.renderer.getClearAlpha();
    this.renderer.setRenderTarget(rt);
    this.renderer.setClearColor(0x000000, 0);
    this.renderer.clear(true, false, false);
    this.renderer.setClearColor(prevColor, prevAlpha);
    this.renderer.setRenderTarget(prevTarget);

    this.bloodCamera.left = -w / 2;
    this.bloodCamera.right = w / 2;
    this.bloodCamera.top = h / 2;
    this.bloodCamera.bottom = -h / 2;
    this.bloodCamera.near = 0.1;
    this.bloodCamera.far = 10;
    this.bloodCamera.position.set(0, 0, 1);
    this.bloodCamera.lookAt(0, 0, 0);
    this.bloodCamera.updateProjectionMatrix();

    const materials = [...this.bloodMaterials];
    if (this.bloodPoolMaterial) materials.push(this.bloodPoolMaterial);
    if (this.bloodScorchMaterial) materials.push(this.bloodScorchMaterial);
    for (const material of materials) {
      const mesh = new THREE.InstancedMesh(this.bloodStampGeometry, material, 2048);
      mesh.frustumCulled = false;
      mesh.count = 0;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.bloodScene.add(mesh);
      this.bloodInstances.set(material, mesh);
    }

    const overlay = new THREE.Mesh(
      new THREE.PlaneGeometry(w, h),
      new THREE.ShaderMaterial({
        transparent: true,
        depthWrite: false,
        uniforms: {
          bloodMap: { value: rt.texture },
          roomSize: { value: new THREE.Vector2(w, h) },
        },
        vertexShader: `
          varying vec3 vWorld;
          void main() {
            vec4 wp = modelMatrix * vec4(position, 1.0);
            vWorld = wp.xyz;
            gl_Position = projectionMatrix * viewMatrix * wp;
          }
        `,
        fragmentShader: `
          uniform sampler2D bloodMap;
          uniform vec2 roomSize;
          varying vec3 vWorld;
          void main() {
            vec2 uv = vec2(
              (vWorld.x + roomSize.x * 0.5) / roomSize.x,
              (vWorld.z + roomSize.y * 0.5) / roomSize.y
            );
            vec4 c = texture2D(bloodMap, uv);
            if (c.a < 0.01) discard;
            // The render target stores source-over composited, premultiplied
            // colour; convert back to straight alpha before blending on screen.
            c.rgb = min(c.rgb / max(c.a, 0.001), vec3(1.0));
            gl_FragColor = c;
            #include <colorspace_fragment>
          }
        `,
      })
    );
    overlay.rotation.x = -Math.PI / 2;
    overlay.position.y = 0.004;
    overlay.renderOrder = 1;
    this.bloodOverlay = overlay;
    this.scene.add(overlay);
  }

  private queueBloodStamp(material: THREE.MeshBasicMaterial, at: THREE.Vector3, size: number) {
    if (!this.bloodRT) return;
    this.bloodQueue.push({
      material,
      x: at.x + (Math.random() - 0.5) * 0.18,
      z: at.z + (Math.random() - 0.5) * 0.18,
      size,
      rotation: Math.random() * Math.PI * 2,
    });
  }

  private flushBlood() {
    if (!this.bloodRT || !this.bloodQueue.length) return;
    for (const mesh of this.bloodInstances.values()) mesh.count = 0;

    for (const stamp of this.bloodQueue) {
      const mesh = this.bloodInstances.get(stamp.material);
      if (!mesh || mesh.count >= mesh.instanceMatrix.count) continue;
      this.bloodPos.set(stamp.x, stamp.z, 0);
      this.bloodQuat.setFromAxisAngle(this.bloodAxis, stamp.rotation);
      this.bloodScale.set(stamp.size, stamp.size, 1);
      this.bloodMatrix.compose(this.bloodPos, this.bloodQuat, this.bloodScale);
      mesh.setMatrixAt(mesh.count, this.bloodMatrix);
      mesh.count++;
    }

    let any = false;
    for (const mesh of this.bloodInstances.values()) {
      if (mesh.count > 0) {
        mesh.instanceMatrix.needsUpdate = true;
        any = true;
      }
    }
    if (any) {
      const prevTarget = this.renderer.getRenderTarget();
      const prevAutoClear = this.renderer.autoClear;
      this.renderer.setRenderTarget(this.bloodRT);
      this.renderer.autoClear = false;
      this.renderer.render(this.bloodScene, this.bloodCamera);
      this.renderer.autoClear = prevAutoClear;
      this.renderer.setRenderTarget(prevTarget);
    }
    for (const mesh of this.bloodInstances.values()) mesh.count = 0;
    this.bloodQueue.length = 0;
  }

  private spawnBlood(at: THREE.Vector3, amount = 1, size = 0.6) {
    if (!this.bloodMaterials.length) return;
    for (let i = 0; i < amount; i++) {
      const material = this.bloodMaterials[(Math.random() * this.bloodMaterials.length) | 0];
      this.queueBloodStamp(material, at, size * (0.72 + Math.random() * 0.55));
    }
  }

  private spawnBloodPool(at: THREE.Vector3) {
    if (!this.bloodPoolMaterial) return;
    this.queueBloodStamp(this.bloodPoolMaterial, at, 0.95 + Math.random() * 0.25);
  }

  private spawnExplosion(at: THREE.Vector3, color: number, grow: number, life: number) {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.25, 12, 12),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(1.8), transparent: true, opacity: 0.9 })
    );
    mesh.position.copy(at).add(new THREE.Vector3(0, 0.4, 0));
    const glow = this.makeGlow(color, 1.6);
    glow.position.copy(mesh.position);
    this.scene.add(mesh, glow);
    this.effects.push({ mesh, glow, life, maxLife: life, grow });
  }

  /** One InstancedMesh holds every wall impact decal. */
  private createWallMarks() {
    const geometry = new THREE.PlaneGeometry(1, 1);
    const material = new THREE.MeshBasicMaterial({
      map: getWallMarkTexture(), transparent: true, alphaTest: 0.02,
      depthWrite: false, toneMapped: false,
      polygonOffset: true, polygonOffsetFactor: -2, polygonOffsetUnits: -2,
    });
    const marks = new THREE.InstancedMesh(geometry, material, this.WALL_MARK_MAX);
    marks.count = 0;
    marks.frustumCulled = false;
    marks.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.scene.add(marks);
    this.wallMarks = marks;
  }

  private addWallMark(point: THREE.Vector3, nx: number, nz: number, size: number) {
    if (!this.wallMarks) return;
    this.wallMarkNormal.set(nx, 0, nz);
    this.wallMarkQuat.setFromUnitVectors(this.wallMarkAxis, this.wallMarkNormal);
    this.wallMarkPos.copy(point).addScaledVector(this.wallMarkNormal, 0.004);
    this.wallMarkScale.set(size, size, 1);
    this.wallMarkMatrix.compose(this.wallMarkPos, this.wallMarkQuat, this.wallMarkScale);
    this.wallMarks.setMatrixAt(this.wallMarkCursor, this.wallMarkMatrix);
    this.wallMarks.instanceMatrix.needsUpdate = true;
    this.wallMarkCursor = (this.wallMarkCursor + 1) % this.WALL_MARK_MAX;
    this.wallMarkCount = Math.min(this.wallMarkCount + 1, this.WALL_MARK_MAX);
    this.wallMarks.count = this.wallMarkCount;
  }

  private wallFaceNormal(wall: WallBox, point: THREE.Vector3): { nx: number; nz: number } {
    const distances = [
      Math.abs(point.x - wall.minX), Math.abs(point.x - wall.maxX),
      Math.abs(point.z - wall.minZ), Math.abs(point.z - wall.maxZ),
    ];
    const m = Math.min(...distances);
    if (m === distances[0]) return { nx: -1, nz: 0 };
    if (m === distances[1]) return { nx: 1, nz: 0 };
    if (m === distances[2]) return { nx: 0, nz: -1 };
    return { nx: 0, nz: 1 };
  }

  /** Explosions leave larger marks on the nearest visible wall faces. */
  private addExplosionWallMarks(at: THREE.Vector3, radius: number) {
    const hits: Array<{ point: THREE.Vector3; nx: number; nz: number; dist: number }> = [];
    for (const wall of this.walls) {
      if (this.outerWalls.includes(wall)) continue;
      let nx = 0, nz = 0, px = 0, pz = 0;
      const cx = Math.max(wall.minX, Math.min(at.x, wall.maxX));
      const cz = Math.max(wall.minZ, Math.min(at.z, wall.maxZ));
      if (at.x < wall.minX) { nx = -1; px = wall.minX; pz = cz; }
      else if (at.x > wall.maxX) { nx = 1; px = wall.maxX; pz = cz; }
      else if (at.z < wall.minZ) { nz = -1; px = cx; pz = wall.minZ; }
      else if (at.z > wall.maxZ) { nz = 1; px = cx; pz = wall.maxZ; }
      else continue;
      const dist = Math.hypot(at.x - px, at.z - pz);
      if (dist > radius * 1.25) continue;
      hits.push({ point: new THREE.Vector3(px, 0.3 + Math.random() * 0.45, pz), nx, nz, dist });
    }
    hits.sort((a, b) => a.dist - b.dist);
    for (const hit of hits.slice(0, 3)) {
      this.addWallMark(hit.point, hit.nx, hit.nz, 0.5 + Math.random() * 0.25);
    }
  }

  /** Ground decal drawn into the same floor RT as blood (`Draw_ScorchMark`). */
  private spawnScorch(at: THREE.Vector3, radius: number) {
    if (!this.bloodScorchMaterial) return;
    this.queueBloodStamp(this.bloodScorchMaterial, at, Math.max(0.8, radius * 2.8));
    this.addExplosionWallMarks(at, radius);
  }

  private updatePendingExplosions(dt: number) {
    for (let i = this.pendingExplosions.length - 1; i >= 0; i--) {
      const e = this.pendingExplosions[i];
      e.delay -= dt;
      if (e.delay <= 0) {
        this.pendingExplosions.splice(i, 1);
        // Satellite explosions carry no grenade upgrades themselves, matching
        // the original child effects (no cluster/bang recursion).
        this.explode(e.pos, e.damage, e.owner);
      }
    }
  }

  private spawnHitEffect(at: THREE.Vector3, color = 0xff4444) {
    const mesh = new THREE.Mesh(
      new THREE.SphereGeometry(0.05, 8, 8),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(color).multiplyScalar(1.8), transparent: true, opacity: 0.9 })
    );
    mesh.position.copy(at);
    const glow = this.makeGlow(color, 0.45);
    glow.position.copy(at);
    this.scene.add(mesh, glow);
    this.effects.push({ mesh, glow, life: 0.18, maxLife: 0.18, grow: 3 });
  }

  private updateEffects(dt: number) {
    for (let i = this.effects.length - 1; i >= 0; i--) {
      const e = this.effects[i];
      e.life -= dt;
      const k = 1 - e.life / e.maxLife;
      e.mesh.scale.setScalar(1 + k * e.grow);
      (e.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 1 - k);
      e.glow.scale.setScalar((e.glow.userData.base as number) * (1 + k * 0.5));
      (e.glow.material as THREE.SpriteMaterial).opacity = Math.max(0, 1 - k) * 0.85;
      if (e.life <= 0) {
        this.scene.remove(e.mesh, e.glow);
        e.mesh.geometry.dispose();
        (e.mesh.material as THREE.Material).dispose();
        (e.glow.material as THREE.Material).dispose();
        this.effects.splice(i, 1);
      }
    }
  }

  private updateSpawning(dt: number) {
    const secondsPerTick = 1 / 50;
    const liveZ = this.zombies.filter(z => !z.dead).length;
    const liveD = this.devils.filter(d => !d.dead).length;

    if (this.zombieRemaining > 0 && liveZ < this.zombieCap()) {
      this.zombieSpawnCounter -= dt / secondsPerTick;
      if (this.zombieSpawnCounter <= 0) {
        if (this.spawnZombie()) {
          this.zombieRemaining -= 1;
          this.zombieSpawnCounter = this.zombieSpawnRate();
        }
      }
    }

    if (this.options.devils !== false && this.devilRemaining > 0 && liveD < this.devilCap()) {
      this.devilSpawnCounter -= dt / (liveZ !== 0 ? secondsPerTick : secondsPerTick * 10);
      if (this.devilSpawnCounter <= 0) {
        if (this.spawnDevil()) {
          this.devilRemaining -= 1;
          this.devilSpawnCounter = this.devilSpawnRate();
        }
      }
    }

    if (this.zombieRemaining <= 0 && this.devilRemaining <= 0 && liveZ === 0 && liveD === 0) {
      // Original has no "level clear" screen: the level counter advances and play continues.
      this.advanceLevel();
    }
  }

  private spawnZombie(): boolean {
    const zt = (this as any).zombieTemplate as THREE.Object3D | undefined;
    const points = this.level.spawns.zombie;
    if (!zt || !points.length) return false;
    for (let tries = 0; tries < 8; tries++) {
      const sp = points[(Math.random() * points.length) | 0];
      const x = this.toWorldX(sp.x), z = this.toWorldZ(sp.y);
      if (this.players.some(p => p.alive && Math.hypot(x - p.pos.x, z - p.pos.z) < this.horizontalDistMin())) continue;
      const rig = new CharacterRig(zt.clone(true), 'zombie_', this.cfg, Math.random() * 6, 'zombie');
      rig.root.scale.setScalar(CHARACTER_SCALE);
      rig.root.position.set(x, 0, z);
      this.enhanceMaterials(rig.root, 0.35);
      this.scene.add(rig.root);
      this.zombies.push({
        rig, pos: new THREE.Vector3(x, 0, z), vel: new THREE.Vector3(), health: ZOMBIE_HEALTH,
        attackCd: 0.4, dead: false, deadTime: 0, path: [], pathTimer: 0,
        knock: new THREE.Vector3(), knockFrames: 0, knockAccum: 0,
      });
      return true;
    }
    return false;
  }

  private spawnDevil(): boolean {
    const dtp = (this as any).devilTemplate as THREE.Object3D | undefined;
    const points = this.level.spawns.devil;
    if (!dtp || !points.length) return false;
    const sp = points[(Math.random() * points.length) | 0];
    const x = this.toWorldX(sp.x), z = this.toWorldZ(sp.y);
    if (this.players.some(p => p.alive && Math.hypot(x - p.pos.x, z - p.pos.z) < this.horizontalDistMin())) return false;
    const rig = new CharacterRig(dtp.clone(true), 'devil_', this.cfg, Math.random() * 6);
    rig.root.scale.setScalar(CHARACTER_SCALE);
    rig.root.position.set(x, 0, z);
    this.enhanceMaterials(rig.root, 0.35);
    this.scene.add(rig.root);
    this.devils.push({
      rig, pos: new THREE.Vector3(x, 0, z), vel: new THREE.Vector3(), health: DEVIL_HEALTH,
      attackCd: 1.2, dead: false, deadTime: 0, path: [], pathTimer: 0,
      knock: new THREE.Vector3(), knockFrames: 0, knockAccum: 0,
    });
    return true;
  }

  private horizontalDistMin() { return 4 * 32 / 100; }

  private updateRigs(dt: number) {
    for (const p of this.players) p.rig.update(dt, p.alive ? this.playerMove(p).lengthSq() > 0 ? 1.2 : 0 : 0);
    for (const z of this.zombies) z.rig.update(dt, z.dead ? 0 : 1);
    for (const d of this.devils) d.rig.update(dt, d.dead ? 0 : 1);
  }

  private horizontalDist(a: THREE.Vector3, b: THREE.Vector3) {
    return Math.hypot(a.x - b.x, a.z - b.z);
  }

  private collide(pos: THREE.Vector3, radius: number) {
    for (const w of this.walls) {
      const cx = Math.max(w.minX, Math.min(pos.x, w.maxX));
      const cz = Math.max(w.minZ, Math.min(pos.z, w.maxZ));
      const dx = pos.x - cx, dz = pos.z - cz;
      const d2 = dx * dx + dz * dz;
      if (d2 >= radius * radius) continue;
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2);
        pos.x += (dx / d) * (radius - d);
        pos.z += (dz / d) * (radius - d);
      } else {
        const left = pos.x - w.minX, right = w.maxX - pos.x;
        const top = pos.z - w.minZ, bottom = w.maxZ - pos.z;
        const m = Math.min(left, right, top, bottom);
        if (m === left) pos.x = w.minX - radius;
        else if (m === right) pos.x = w.maxX + radius;
        else if (m === top) pos.z = w.minZ - radius;
        else pos.z = w.maxZ + radius;
      }
    }
  }

  private levelName(): string {
    return LEVEL_ZH[this.level.name] ?? this.level.name;
  }

  private endGame(win: boolean) {
    if (this.gameOver) return;
    this.gameOver = true;
    this.paused = false;
    const winner = this.mode === 'dm'
      ? (this.players.find(p => p.frags >= this.fragTarget)?.index
        ?? this.players.slice().sort((a, b) => b.frags - a.frags)[0]?.index ?? null)
      : null;
    // CScreen_Debrief / CScreen_Debrief_Winner 打开时播 World.End.wav。
    this.sound('world_end');
    this.emit({ type: 'gameover', win: winner !== null ? true : win, winner });
  }
}
