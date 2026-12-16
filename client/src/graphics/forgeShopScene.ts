import * as THREE from 'three';
import { CURSOR_COSMETICS } from '../../../shared/constants.js';
import { createCursorRig } from './cursorMesh.js';
import type { CursorRig } from './cursorMesh.js';
import { getConcreteTexture, getGridFloorTexture } from './pixelTextures.js';

const EMBER_POOL = 180;
const ANVIL_X = -0.65;
const ANVIL_Z = 0.25;

interface ForgeParticle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  life: number;
  maxLife: number;
  scale: number;
  r: number;
  g: number;
  b: number;
  gravity: number;
}

/**
 * Self-contained 3D Futuristic Blacksmith ("Cyber-Forge") showroom scene.
 * Rendered by GameRenderer's single WebGLRenderer whenever the Shop page is open,
 * so it inherits the exact pixel-art resolution scaling with zero extra GL contexts.
 */
export class ForgeShopScene {
  public readonly scene = new THREE.Scene();
  public readonly camera: THREE.PerspectiveCamera;

  private readonly rig: CursorRig;
  private readonly cursorPivot = new THREE.Group();
  private readonly holoRingOuter: THREE.Mesh;
  private readonly holoRingInner: THREE.Mesh;
  private readonly smithArmPivot = new THREE.Group();
  private readonly smithHeadPivot = new THREE.Group();
  private readonly anvilTrimMat: THREE.MeshBasicMaterial;
  private readonly holoRingMat: THREE.MeshBasicMaterial;
  private readonly holoRingMat2: THREE.MeshBasicMaterial;
  private readonly holoConeMat: THREE.MeshBasicMaterial;
  private readonly accentLight: THREE.PointLight;
  private readonly furnaceLight: THREE.PointLight;

  // Pooled pixel embers / craft sparks (zero per-frame allocations)
  private readonly emberMesh: THREE.InstancedMesh;
  private readonly particles: ForgeParticle[] = [];
  private particleCursor = 0;
  private emberSpawnAcc = 0;

  // Interactive turntable & animation state
  private currentStyleId = 0;
  private targetColor = new THREE.Color(0x00f5ff);
  private currentColor = new THREE.Color(0x00f5ff);
  private autoYaw = 0.35;
  private userYaw = 0;
  private userYawVel = 0;
  private switchPop = 1;
  private hammerBurstTimer = 0;
  private lastHammerPhase = 0;

  private readonly disposables: Array<{ dispose(): void }> = [];
  private readonly m4 = new THREE.Matrix4();
  private readonly q = new THREE.Quaternion();
  private readonly vPos = new THREE.Vector3();
  private readonly vScale = new THREE.Vector3();
  private readonly tmpCol = new THREE.Color();

  constructor(aspect: number) {
    this.scene.background = new THREE.Color(0x070614);
    this.scene.fog = new THREE.FogExp2(0x070614, 0.045);

    this.camera = new THREE.PerspectiveCamera(44, aspect, 0.1, 80);
    this.camera.position.set(0.35, 2.55, 5.85);
    this.camera.lookAt(ANVIL_X + 0.55, 1.82, ANVIL_Z);

    // ---- Lighting
    const hemi = new THREE.HemisphereLight(0x88a8ff, 0x1a0b24, 0.9);
    this.scene.add(hemi);

    const keyDir = new THREE.DirectionalLight(0xeef6ff, 1.05);
    keyDir.position.set(3.5, 6.5, 5.0);
    this.scene.add(keyDir);

    this.accentLight = new THREE.PointLight(0x00f5ff, 3.8, 12, 1.6);
    this.accentLight.position.set(ANVIL_X, 2.3, ANVIL_Z + 1.2);
    this.scene.add(this.accentLight);

    this.furnaceLight = new THREE.PointLight(0xff6b1a, 4.4, 15, 1.4);
    this.furnaceLight.position.set(-3.4, 2.2, -2.5);
    this.scene.add(this.furnaceLight);

    // ---- Shared materials for anvil & forge environment
    this.anvilTrimMat = new THREE.MeshBasicMaterial({ color: 0x00f5ff });
    this.holoRingMat = new THREE.MeshBasicMaterial({
      color: 0x00f5ff,
      transparent: true,
      opacity: 0.72,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.holoRingMat2 = new THREE.MeshBasicMaterial({
      color: 0xffb84d,
      transparent: true,
      opacity: 0.45,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.holoConeMat = new THREE.MeshBasicMaterial({
      color: 0x00f5ff,
      transparent: true,
      opacity: 0.14,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    this.disposables.push(this.anvilTrimMat, this.holoRingMat, this.holoRingMat2, this.holoConeMat);

    // ---- Foundry floor & backdrop architecture
    this.buildFoundryRoom();

    // ---- Center Holographic Energy Anvil Pedestal
    const { outerRing, innerRing } = this.buildHoloAnvil();
    this.holoRingOuter = outerRing;
    this.holoRingInner = innerRing;

    // ---- Futuristic Voxel Blacksmith NPC + Side Plasma Furnace
    this.buildCyberBlacksmith();

    // ---- Live 3D Cursor Rig preview
    this.rig = createCursorRig(0x00f5ff, false, 0);
    this.rig.root.scale.setScalar(1.36);
    this.rig.setRimIntensity(1.1);
    this.cursorPivot.position.set(ANVIL_X, 2.02, ANVIL_Z);
    this.cursorPivot.add(this.rig.root);
    this.scene.add(this.cursorPivot);

    // ---- Pooled pixel embers / sparks
    const emberGeo = new THREE.BoxGeometry(1, 1, 1);
    const emberMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.92,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.disposables.push(emberGeo, emberMat);
    this.emberMesh = new THREE.InstancedMesh(emberGeo, emberMat, EMBER_POOL);
    this.emberMesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.emberMesh.frustumCulled = false;

    const zero = new THREE.Vector3(0, 0, 0);
    for (let i = 0; i < EMBER_POOL; i++) {
      this.particles.push({
        x: 0,
        y: -99,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        life: 0,
        maxLife: 1,
        scale: 0.05,
        r: 1,
        g: 0.6,
        b: 0.2,
        gravity: 0,
      });
      this.m4.compose(this.vPos.set(0, -99, 0), this.q.identity(), zero);
      this.emberMesh.setMatrixAt(i, this.m4);
      this.emberMesh.setColorAt(i, this.tmpCol.setRGB(1, 0.6, 0.2));
    }
    this.emberMesh.instanceMatrix.needsUpdate = true;
    if (this.emberMesh.instanceColor) this.emberMesh.instanceColor.needsUpdate = true;
    this.scene.add(this.emberMesh);

    this.setPreviewStyle(0, 0x00f5ff);
  }

  public resize(aspect: number): void {
    this.camera.aspect = Math.max(0.2, aspect);
    this.camera.updateProjectionMatrix();
  }

  public setPreviewStyle(styleId: number, accentHex?: number): void {
    const clamped = Math.max(0, Math.min(CURSOR_COSMETICS.length - 1, styleId | 0));
    const changed = clamped !== this.currentStyleId;
    this.currentStyleId = clamped;

    const spec = CURSOR_COSMETICS[clamped];
    const hex = accentHex ?? Number.parseInt(spec.badgeColor.replace('#', ''), 16);
    this.targetColor.setHex(Number.isFinite(hex) ? hex : 0x00f5ff);

    this.rig.setStyle(clamped);
    this.rig.setColor(this.targetColor.getHex());

    if (changed) {
      this.switchPop = 0.22;
      this.userYawVel += 2.2;
      this.spawnBurst(ANVIL_X, 1.35, ANVIL_Z, 26, this.targetColor.getHex(), 3.6);
    }
  }

  public addUserYaw(deltaRad: number): void {
    this.userYaw += deltaRad;
    this.userYawVel = Math.max(-7, Math.min(7, deltaRad * 18));
  }

  public triggerCraftBurst(isCraft: boolean): void {
    this.hammerBurstTimer = isCraft ? 0.65 : 0.3;
    this.switchPop = isCraft ? 0.35 : 0.72;
    this.userYawVel += isCraft ? 5.8 : 2.6;
    const hex = this.targetColor.getHex();
    this.spawnBurst(ANVIL_X, 1.9, ANVIL_Z, isCraft ? 64 : 28, hex, isCraft ? 6.5 : 4.0);
    if (isCraft) {
      this.spawnBurst(ANVIL_X, 1.25, ANVIL_Z, 32, 0xffaa22, 5.2);
    }
  }

  public update(dt: number, nowSec: number): void {
    const clampedDt = Math.min(0.05, Math.max(0.001, dt));

    // Smooth color transition for anvil, rings & lights
    const lerpK = 1 - Math.exp(-8 * clampedDt);
    this.currentColor.lerp(this.targetColor, lerpK);
    this.anvilTrimMat.color.copy(this.currentColor);
    this.holoRingMat.color.copy(this.currentColor);
    this.holoConeMat.color.copy(this.currentColor);
    this.accentLight.color.copy(this.currentColor);
    this.accentLight.intensity = 3.4 + Math.sin(nowSec * 3.6) * 0.45 + (this.hammerBurstTimer > 0 ? 2.6 : 0);
    this.furnaceLight.intensity = 4.0 + Math.sin(nowSec * 9.5) * 0.55 + Math.cos(nowSec * 15.2) * 0.3;

    // Turntable & pop-in spring
    this.autoYaw += clampedDt * 0.72;
    this.userYaw += this.userYawVel * clampedDt;
    this.userYawVel *= Math.exp(-5.5 * clampedDt);
    this.switchPop = Math.min(1, this.switchPop + (1 - this.switchPop) * (1 - Math.exp(-11 * clampedDt)));

    const bob = Math.sin(nowSec * 2.35) * 0.11;
    const scalePop = 0.76 + 0.24 * this.switchPop;
    this.cursorPivot.position.y = 2.04 + bob;
    this.cursorPivot.rotation.y = this.autoYaw + this.userYaw;
    this.cursorPivot.rotation.x = Math.sin(nowSec * 1.45) * 0.06;
    this.cursorPivot.rotation.z = Math.cos(nowSec * 1.15) * 0.04;
    this.cursorPivot.scale.setScalar(scalePop);

    this.rig.animateStem(nowSec, 1.15);
    this.rig.animateStyle(nowSec);
    this.rig.setGlow(0.32 + Math.sin(nowSec * 4.2) * 0.12 + (this.hammerBurstTimer > 0 ? 0.5 : 0), this.hammerBurstTimer > 0.45 ? 0.65 : 0);
    this.rig.setHaloIntensity(0.45 + Math.sin(nowSec * 3.1) * 0.18);

    // Holographic anvil rings & projector cone pulse
    this.holoRingOuter.rotation.z = nowSec * 0.75;
    this.holoRingInner.rotation.z = -nowSec * 1.35;
    this.holoConeMat.opacity = 0.11 + Math.sin(nowSec * 4.6) * 0.035 + (this.hammerBurstTimer > 0 ? 0.14 : 0);

    // Cyber-Blacksmith NPC animation (rhythmic forging hammer + spark hit)
    if (this.hammerBurstTimer > 0) {
      this.hammerBurstTimer = Math.max(0, this.hammerBurstTimer - clampedDt);
    }
    const strikeRate = this.hammerBurstTimer > 0 ? 7.5 : 1.85;
    const phase = (nowSec * strikeRate) % 1;
    // Fast downward strike near phase 0.72, slow lift beforehand
    let swingAngle: number;
    if (phase < 0.65) {
      swingAngle = -0.25 - (phase / 0.65) * 0.95; // raise hammer
    } else if (phase < 0.78) {
      const k = (phase - 0.65) / 0.13;
      swingAngle = -1.2 + k * k * 1.68; // strike down onto forge block
    } else {
      const k = (phase - 0.78) / 0.22;
      swingAngle = 0.48 - k * 0.73; // recoil
    }
    this.smithArmPivot.rotation.x = swingAngle;
    this.smithHeadPivot.rotation.y = 0.35 + Math.sin(nowSec * 1.1) * 0.14;
    this.smithHeadPivot.rotation.x = Math.sin(nowSec * 2.2) * 0.05;

    // Trigger sparks on the blacksmith's forge block right when the hammer strikes
    if (this.lastHammerPhase < 0.76 && phase >= 0.76) {
      this.spawnBurst(-2.02, 1.05, -1.08, 12, 0xff9b28, 3.2);
    }
    this.lastHammerPhase = phase;

    // Gentle camera breathing for cinematic forge feel
    this.camera.position.x = 0.38 + Math.sin(nowSec * 0.45) * 0.12;
    this.camera.position.y = 2.52 + Math.cos(nowSec * 0.6) * 0.06;
    this.camera.lookAt(ANVIL_X + 0.58, 1.82, ANVIL_Z);

    // Ambient rising embers from furnace & anvil
    this.emberSpawnAcc += clampedDt * 24;
    while (this.emberSpawnAcc >= 1) {
      this.emberSpawnAcc -= 1;
      const fromFurnace = Math.random() < 0.52;
      if (fromFurnace) {
        this.spawnParticle(
          -3.25 + (Math.random() - 0.5) * 1.3,
          0.9 + Math.random() * 1.2,
          -2.45 + (Math.random() - 0.5) * 0.8,
          (Math.random() - 0.5) * 0.45,
          0.9 + Math.random() * 1.6,
          0.35 + Math.random() * 0.5,
          1.2 + Math.random() * 1.2,
          0.045 + Math.random() * 0.045,
          1.0,
          0.35 + Math.random() * 0.45,
          0.08,
          -0.25
        );
      } else {
        const a = Math.random() * Math.PI * 2;
        const r = 0.65 + Math.random() * 0.65;
        this.spawnParticle(
          ANVIL_X + Math.cos(a) * r,
          0.95,
          ANVIL_Z + Math.sin(a) * r,
          (Math.random() - 0.5) * 0.35,
          0.8 + Math.random() * 1.4,
          (Math.random() - 0.5) * 0.35,
          1.0 + Math.random() * 0.9,
          0.038 + Math.random() * 0.036,
          this.currentColor.r * 1.25,
          this.currentColor.g * 1.25,
          this.currentColor.b * 1.25,
          -0.15
        );
      }
    }

    this.updateParticles(clampedDt);
  }

  public dispose(): void {
    this.rig.dispose();
    for (let i = 0; i < this.disposables.length; i++) {
      this.disposables[i].dispose();
    }
  }

  // -------------------------------------------------------------------------
  // Diorama Construction
  // -------------------------------------------------------------------------

  private box(
    w: number,
    h: number,
    d: number,
    mat: THREE.Material,
    x: number,
    y: number,
    z: number,
    parent: THREE.Object3D = this.scene
  ): THREE.Mesh {
    const geo = new THREE.BoxGeometry(w, h, d);
    this.disposables.push(geo);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  }

  private buildFoundryRoom(): void {
    const floorTex = getGridFloorTexture().clone();
    floorTex.repeat.set(8, 8);
    floorTex.needsUpdate = true;
    this.disposables.push(floorTex);

    const floorGeo = new THREE.PlaneGeometry(24, 24);
    const floorMat = new THREE.MeshLambertMaterial({ map: floorTex, color: 0x3b4468 });
    this.disposables.push(floorGeo, floorMat);
    const floor = new THREE.Mesh(floorGeo, floorMat);
    floor.rotation.x = -Math.PI / 2;
    floor.position.set(0, 0, -1);
    this.scene.add(floor);

    const wallTex = getConcreteTexture(0xff6b1a).clone();
    wallTex.repeat.set(4, 2);
    wallTex.needsUpdate = true;
    this.disposables.push(wallTex);

    const steelDark = new THREE.MeshLambertMaterial({ color: 0x16192e });
    const steelMid = new THREE.MeshLambertMaterial({ map: wallTex, color: 0x2d3556 });
    const furnaceGlow = new THREE.MeshBasicMaterial({ color: 0xff6b1a });
    const furnaceCore = new THREE.MeshBasicMaterial({ color: 0xffd27d });
    const pipeCyan = new THREE.MeshBasicMaterial({ color: 0x22d3ee });
    this.disposables.push(steelDark, steelMid, furnaceGlow, furnaceCore, pipeCyan);

    // Back wall & flanking industrial pillars
    this.box(18, 9, 0.6, steelMid, 0, 4.5, -4.6);
    this.box(1.1, 8.5, 1.3, steelDark, -4.8, 4.25, -3.9);
    this.box(1.1, 8.5, 1.3, steelDark, 3.6, 4.25, -3.9);
    this.box(10, 0.75, 1.1, steelDark, -0.6, 6.2, -3.9);

    // Glowing plasma furnace bay on the back-left
    this.box(2.8, 3.8, 1.2, steelDark, -3.35, 1.9, -3.45);
    this.box(1.9, 2.2, 0.25, furnaceGlow, -3.35, 1.75, -2.82);
    this.box(1.25, 1.45, 0.28, furnaceCore, -3.35, 1.65, -2.76);
    // Horizontal iron grate bars over furnace
    for (let i = 0; i < 4; i++) {
      this.box(2.05, 0.11, 0.14, steelDark, -3.35, 0.95 + i * 0.52, -2.66);
    }

    // Overhead forge energy conduit & weapon rack silhouettes on back-right
    this.box(7.5, 0.18, 0.18, pipeCyan, -0.5, 5.65, -3.4);
    this.box(0.16, 4.8, 0.16, this.anvilTrimMat, -4.2, 3.2, -3.3);
    this.box(0.16, 4.8, 0.16, this.anvilTrimMat, 3.0, 3.2, -3.3);

    // Glowing cyber forge sign bars on back wall
    this.box(3.4, 0.14, 0.12, this.anvilTrimMat, 0.25, 4.35, -4.22);
    this.box(2.1, 0.1, 0.12, furnaceGlow, 0.25, 4.05, -4.22);

    // Floor energy channels leading from furnace to central anvil
    this.box(2.6, 0.04, 0.18, furnaceGlow, -2.15, 0.02, -1.25).rotation.y = -0.58;
    this.box(2.2, 0.04, 0.16, this.anvilTrimMat, ANVIL_X, 0.02, -1.75).rotation.y = Math.PI / 2;
  }

  private buildHoloAnvil(): { outerRing: THREE.Mesh; innerRing: THREE.Mesh; cone: THREE.Mesh } {
    const obsidian = new THREE.MeshLambertMaterial({ color: 0x111528 });
    const slate = new THREE.MeshLambertMaterial({ color: 0x262e4f });
    this.disposables.push(obsidian, slate);

    const g = new THREE.Group();
    g.position.set(ANVIL_X, 0, ANVIL_Z);
    this.scene.add(g);

    // Stepped futuristic anvil pedestal
    this.box(2.55, 0.22, 2.55, obsidian, 0, 0.11, 0, g);
    this.box(2.62, 0.06, 2.62, this.anvilTrimMat, 0, 0.22, 0, g);
    this.box(1.9, 0.42, 1.9, slate, 0, 0.43, 0, g);
    this.box(1.32, 0.28, 1.32, obsidian, 0, 0.78, 0, g);
    this.box(1.64, 0.16, 1.64, slate, 0, 0.96, 0, g);
    this.box(1.68, 0.05, 1.68, this.anvilTrimMat, 0, 1.05, 0, g);

    // 4 angled projector corner fins
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * Math.PI * 2 + Math.PI / 4;
      const fin = this.box(0.22, 0.56, 0.16, obsidian, Math.cos(a) * 1.12, 0.68, Math.sin(a) * 1.12, g);
      fin.rotation.y = -a;
      const tip = this.box(0.12, 0.14, 0.12, this.anvilTrimMat, Math.cos(a) * 1.06, 1.02, Math.sin(a) * 1.06, g);
      tip.rotation.y = -a;
    }

    // Rotating holographic rings
    const outerGeo = new THREE.RingGeometry(1.12, 1.24, 16);
    const innerGeo = new THREE.RingGeometry(0.76, 0.84, 12);
    const coneGeo = new THREE.CylinderGeometry(1.15, 0.62, 2.1, 16, 1, true);
    this.disposables.push(outerGeo, innerGeo, coneGeo);

    const outerRing = new THREE.Mesh(outerGeo, this.holoRingMat);
    outerRing.rotation.x = -Math.PI / 2;
    outerRing.position.set(0, 1.12, 0);
    g.add(outerRing);

    const innerRing = new THREE.Mesh(innerGeo, this.holoRingMat2);
    innerRing.rotation.x = -Math.PI / 2;
    innerRing.position.set(0, 1.24, 0);
    g.add(innerRing);

    const cone = new THREE.Mesh(coneGeo, this.holoConeMat);
    cone.position.set(0, 2.08, 0);
    g.add(cone);

    return { outerRing, innerRing, cone };
  }

  private buildCyberBlacksmith(): void {
    const armor = new THREE.MeshLambertMaterial({ color: 0x202742 });
    const apron = new THREE.MeshLambertMaterial({ color: 0x3b232a });
    const metal = new THREE.MeshLambertMaterial({ color: 0x4b5578 });
    const visor = new THREE.MeshBasicMaterial({ color: 0x00f5ff });
    const magma = new THREE.MeshBasicMaterial({ color: 0xff7b1a });
    this.disposables.push(armor, apron, metal, visor, magma);

    const smith = new THREE.Group();
    smith.position.set(-2.55, 0, -1.42);
    smith.rotation.y = 0.56;
    this.scene.add(smith);

    // Legs & heavy forge boots
    this.box(0.32, 0.82, 0.34, armor, -0.22, 0.41, 0, smith);
    this.box(0.32, 0.82, 0.34, armor, 0.22, 0.41, 0, smith);
    // Torso + armored smith apron + chest plasma core
    this.box(0.86, 0.94, 0.5, armor, 0, 1.28, 0, smith);
    this.box(0.68, 1.02, 0.14, apron, 0, 1.06, 0.24, smith);
    this.box(0.24, 0.24, 0.12, magma, 0, 1.38, 0.26, smith);
    // Heavy shoulder pauldrons
    this.box(0.38, 0.36, 0.54, metal, -0.58, 1.62, 0, smith);
    this.box(0.38, 0.36, 0.54, metal, 0.58, 1.62, 0, smith);
    // Left stabilizing arm
    this.box(0.26, 0.72, 0.26, armor, -0.58, 1.18, 0.14, smith).rotation.x = -0.35;

    // Head with neon cyber-welder visor & antenna
    this.smithHeadPivot.position.set(0, 1.98, 0);
    smith.add(this.smithHeadPivot);
    this.box(0.56, 0.54, 0.54, armor, 0, 0.12, 0, this.smithHeadPivot);
    this.box(0.48, 0.16, 0.12, visor, 0, 0.16, 0.26, this.smithHeadPivot);
    this.box(0.08, 0.28, 0.08, metal, 0.26, 0.44, -0.08, this.smithHeadPivot);
    this.box(0.1, 0.1, 0.1, magma, 0.26, 0.6, -0.08, this.smithHeadPivot);

    // Articulated right hammer arm
    this.smithArmPivot.position.set(0.58, 1.56, 0.06);
    smith.add(this.smithArmPivot);
    this.box(0.26, 0.68, 0.26, armor, 0, -0.26, 0.12, this.smithArmPivot);
    // Futuristic Plasma Forge Hammer
    this.box(0.09, 0.1, 0.85, metal, 0, -0.56, 0.52, this.smithArmPivot);
    this.box(0.28, 0.3, 0.42, armor, 0, -0.56, 0.92, this.smithArmPivot);
    this.box(0.31, 0.12, 0.45, magma, 0, -0.56, 0.92, this.smithArmPivot);

    // Side working mini-anvil block in front of the blacksmith
    this.box(0.74, 0.92, 0.62, armor, -2.02, 0.46, -1.08);
    this.box(0.88, 0.14, 0.74, metal, -2.02, 0.96, -1.08);
    this.box(0.42, 0.07, 0.26, magma, -2.02, 1.06, -1.08);
  }

  // -------------------------------------------------------------------------
  // Pooled Forge Embers & Sparks
  // -------------------------------------------------------------------------

  private spawnParticle(
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    life: number,
    scale: number,
    r: number,
    g: number,
    b: number,
    gravity: number
  ): void {
    const p = this.particles[this.particleCursor];
    this.particleCursor = (this.particleCursor + 1) % EMBER_POOL;
    p.x = x;
    p.y = y;
    p.z = z;
    p.vx = vx;
    p.vy = vy;
    p.vz = vz;
    p.life = life;
    p.maxLife = life;
    p.scale = scale;
    p.r = r;
    p.g = g;
    p.b = b;
    p.gravity = gravity;
  }

  private spawnBurst(x: number, y: number, z: number, count: number, colorHex: number, speed: number): void {
    this.tmpCol.setHex(colorHex);
    const br = this.tmpCol.r;
    const bg = this.tmpCol.g;
    const bb = this.tmpCol.b;
    for (let i = 0; i < count; i++) {
      const a = Math.random() * Math.PI * 2;
      const el = Math.random() * 1.15 - 0.1;
      const sp = speed * (0.35 + Math.random() * 0.75);
      const hot = Math.random() < 0.25;
      this.spawnParticle(
        x + (Math.random() - 0.5) * 0.25,
        y + (Math.random() - 0.5) * 0.25,
        z + (Math.random() - 0.5) * 0.25,
        Math.cos(a) * Math.cos(el) * sp,
        Math.sin(el) * sp + 1.4,
        Math.sin(a) * Math.cos(el) * sp,
        0.45 + Math.random() * 0.55,
        0.045 + Math.random() * 0.055,
        hot ? 1.8 : br * 1.4,
        hot ? 1.8 : bg * 1.4,
        hot ? 1.8 : bb * 1.4,
        9.5
      );
    }
  }

  private updateParticles(dt: number): void {
    const zero = this.vScale.set(0, 0, 0);
    for (let i = 0; i < EMBER_POOL; i++) {
      const p = this.particles[i];
      if (p.life <= 0) {
        this.m4.compose(this.vPos.set(0, -99, 0), this.q.identity(), zero);
        this.emberMesh.setMatrixAt(i, this.m4);
        continue;
      }
      p.life -= dt;
      if (p.life <= 0) {
        this.m4.compose(this.vPos.set(0, -99, 0), this.q.identity(), zero);
        this.emberMesh.setMatrixAt(i, this.m4);
        continue;
      }
      p.vy -= p.gravity * dt;
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.z += p.vz * dt;
      if (p.y < 0.04 && p.vy < 0) {
        p.y = 0.04;
        p.vy = -p.vy * 0.35;
        p.vx *= 0.6;
        p.vz *= 0.6;
      }
      const frac = p.life / p.maxLife;
      const sc = p.scale * (0.35 + frac * 0.85);
      this.m4.compose(this.vPos.set(p.x, p.y, p.z), this.q.identity(), this.vScale.set(sc, sc, sc));
      this.emberMesh.setMatrixAt(i, this.m4);
      this.emberMesh.setColorAt(i, this.tmpCol.setRGB(p.r * frac, p.g * frac, p.b * frac));
    }
    this.emberMesh.instanceMatrix.needsUpdate = true;
    if (this.emberMesh.instanceColor) this.emberMesh.instanceColor.needsUpdate = true;
  }
}
