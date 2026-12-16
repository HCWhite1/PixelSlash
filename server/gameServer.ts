/**
 * PixelSlash authoritative game server.
 *
 * Budget: Render free tier (0.1 vCPU). Design rules:
 *  - 20Hz tick, one pre-allocated snapshot buffer, zero JSON in the hot loop.
 *  - Clients own their movement (validated against a generous speed envelope);
 *    the server owns HP, hits, kills, respawns and destructible state.
 *  - No per-block / per-player timers: regen is a FIFO queue drained each tick,
 *    respawns & heartbeats are scans folded into the tick.
 */
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import { CENTER_SPAWNS, getArenaData, raycastArenaSurface, type SpawnPoint, type Vec3Like } from '../shared/arena.js';
import {
  ATTACK_SPECS,
  computeAttackDamage,
  computeBlockDamage,
  computeMomentumScale,
  evaluateDestructibleHits,
  evaluateFlashWaveCapsule,
  evaluateMeleeArcHit,
  evaluateSphereAoE,
  evaluateWorldSlashCorridor,
  getKitDamageMultiplier,
  getKitRangeMultiplier,
  isLmbSlashKind,
} from '../shared/combat.js';
import {
  ARENA_HALF_EXTENT,
  AttackKind,
  CORE_EXPLOSION_DAMAGE,
  CORE_EXPLOSION_RADIUS,
  CURSOR_COLORS,
  CURSOR_COSMETICS,
  DESTRUCTIBLE_REGEN_MS,
  FLAG_BOT,
  FLAG_DASHING,
  FLAG_DEAD,
  FLAG_GROUNDED,
  FLAG_SLAMMING,
  FLAG_SLIDING,
  FLAG_WALLRUN_L,
  FLAG_WALLRUN_R,
  FLAG_WORLD_SLASH,
  FLAG_WS_CHARGING,
  MAX_HARD_SPEED,
  MAX_HP,
  MAX_OVERHEALTH_HP,
  MAX_PLAYERS,
  MIN_POPULATED_ACTORS,
  PLAYER_HEIGHT,
  PLAYER_RADIUS,
  PickupKind,
  RESPAWN_TIME_S,
  SERVER_TICK_HZ,
  SERVER_TICK_MS,
  SHIELD_BONUS_HP,
  SHIELD_RESPAWN_MS,
  VOID_FALL_Y,
  VOID_OUT_OF_BOUNDS_XZ,
  VOID_RESPAWN_TIME_S,
  WORLD_SLASH_DROP_RESPAWN_MS,
  WORLD_SLASH_RESPAWN_MS,
  getCursorKit,
  getKillstreakTier,
} from '../shared/constants.js';
import {
  MSG_ATTACK,
  MSG_JOIN,
  MSG_PING,
  MSG_RESPAWN,
  MSG_STATE,
  SNAPSHOT_ENTRY_BYTES,
  SNAPSHOT_HEADER_BYTES,
  decodeClientAttack,
  decodeClientState,
  decodeJoin,
  decodePing,
  encodeAttackFx,
  encodeBlockUpdate,
  encodeBlocksBatch,
  encodeDestructiblesFull,
  encodeHit,
  encodeKill,
  encodePickupUpdate,
  encodePickupsFull,
  encodePong,
  encodeRosterAdd,
  encodeRosterRemove,
  encodeWelcome,
  writeSnapshot,
  type BlockUpdateMsg,
  type SnapshotActorWrite,
} from '../shared/protocol.js';
import { BotController, lineOfSightClear, pickBotIdentity, type BotAttackRequest, type BotBody, type BotTargetView } from './bots.js';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Position history depth (ticks) used for lag-tolerant hit evaluation. */
export const HISTORY_TICKS = 5;
/** How far back (ms) a target's recorded positions are considered for hits. */
export const LAG_COMP_WINDOW_MS = 100;
/** Network jitter tolerance applied to attack cooldowns. */
export const COOLDOWN_JITTER_MS = 40;
/** Max MSG_STATE per sliding second; excess is dropped silently. */
export const STATE_RATE_LIMIT = 45;
/** Hard cap of any messages per second before a connection is considered abusive. */
export const MAX_MSGS_PER_SEC = 120;
/** Attack messages per sliding second (all kinds combined). */
export const ATTACK_RATE_LIMIT = 24;
/** Kill-credit window after a knock for void deaths. */
export const VOID_CREDIT_MS = 4000;
/** attackKind sentinel in MSG_KILL / MSG_HIT for explosive-core damage. */
export const KILL_KIND_CORE = 200;
/** attackKind sentinel in MSG_KILL / MSG_HIT for Solar Inferno passive fire aura. */
export const KILL_KIND_AURA = 201;
/** attackKind sentinel in MSG_KILL / MSG_HIT for Thunder Volt chain lightning arc. */
export const KILL_KIND_CHAIN = 202;
/** attackKind sentinel in MSG_KILL for an uncredited fall into the void. */
export const KILL_KIND_VOID = 255;

const SYNC_ACCEPT_RADIUS = 8;
const SYNC_TIMEOUT_MS = 2500;
const JOIN_TIMEOUT_MS = 10000;
const HEARTBEAT_MS = 15000;
const MAX_BUFFERED_BYTES = 256 * 1024;
const MAX_SNAPSHOT_SLOTS = 16;
const WS_OPEN = 1;
const MOTION_FLAGS_MASK =
  FLAG_GROUNDED |
  FLAG_SLIDING |
  FLAG_WALLRUN_L |
  FLAG_WALLRUN_R |
  FLAG_DASHING |
  FLAG_SLAMMING |
  FLAG_WS_CHARGING;
const BOUND_XZ = ARENA_HALF_EXTENT + 26;
const MAX_ATTACK_KIND = AttackKind.LaserBeam;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Minimal transport for a client. `ws.WebSocket` satisfies it; tests can pass fakes. */
export interface ClientSink {
  readonly readyState: number;
  readonly bufferedAmount: number;
  /** Must eventually invoke `cb` once the data is flushed (or failed). */
  send(data: Uint8Array, cb?: (err?: Error) => void): void;
  close(code?: number, reason?: string): void;
  ping?(): void;
  terminate?(): void;
}

export interface PixelSlashServerOptions {
  /** Attach a WebSocket endpoint on this HTTP server at `path`. */
  server?: HttpServer;
  /** Create a WS server without binding; route upgrades via `handleUpgrade`. */
  noServer?: boolean;
  /** WebSocket path (default `/ws`). */
  path?: string;
  /** Max simultaneous human players (default/upper bound MAX_PLAYERS). */
  maxPlayers?: number;
  /** Keep the arena populated with Holo-Bots (default true). */
  enableBots?: boolean;
  /** Run the 20Hz tick loop automatically (default true). */
  autoTick?: boolean;
  /** Monotonic millisecond clock (default `performance.now`). */
  clock?: () => number;
  /** RNG hook (default Math.random). */
  random?: () => number;
}

export interface ServerStats {
  players: number;
  bots: number;
  tickMs: number;
  maxTickMs: number;
  ticks: number;
  connections: number;
}

export interface ActorInfo {
  id: number;
  name: string;
  colorIndex: number;
  cursorStyle: number;
  isBot: boolean;
  x: number;
  y: number;
  z: number;
  hp: number;
  dead: boolean;
  kills: number;
  streak: number;
  flags: number;
  hasWorldSlash: boolean;
}

// ---------------------------------------------------------------------------
// Internal state objects
// ---------------------------------------------------------------------------

class Actor implements SnapshotActorWrite, BotBody, BotTargetView {
  x = 0;
  y = 0;
  z = 0;
  vx = 0;
  vy = 0;
  vz = 0;
  yaw = 0;
  pitch = 0;
  hp = MAX_HP;
  /** Broadcast flags (motion | dead | bot), recomputed every tick. */
  flags = 0;
  /** Movement flags as reported by the client / produced by bot physics. */
  motionFlags = 0;
  kills = 0;
  streak = 0;
  dead = false;
  voidDeath = false;
  respawnAt = 0;
  lastAttackerId = 0;
  lastHitAt = -1e12;
  lastHitKind = 0;
  readonly lastAttackAt = new Float64Array(MAX_ATTACK_KIND + 1).fill(-1e12);
  readonly attackTimes = new Float64Array(ATTACK_RATE_LIMIT).fill(-1e12);
  attackHead = 0;
  /** Ring of [x, y, z, tMs] * HISTORY_TICKS. */
  readonly hist = new Float64Array(HISTORY_TICKS * 4);
  histHead = 0;
  histCount = 0;
  lastStateAt = -1;
  syncPending = false;
  syncDeadline = 0;
  peakSpeed = 0;
  peakSpeedAt = -1e12;
  cursorStyle = 0;
  hasWorldSlash = false;
  lastAuraTickAt = 0;
  conn: ClientConnection | null = null;

  constructor(
    readonly id: number,
    public name: string,
    readonly colorIndex: number,
    readonly isBot: boolean,
    cursorStyle = 0
  ) {
    this.cursorStyle = cursorStyle;
  }
}

export class ClientConnection {
  actor: Actor | null = null;
  alive = true;
  closed = false;
  readonly openedAt: number;
  readonly stateTimes = new Float64Array(STATE_RATE_LIMIT).fill(-1e12);
  stateHead = 0;
  msgWindowStart = 0;
  msgWindowCount = 0;
  droppedStates = 0;
  clampedStates = 0;

  constructor(
    private readonly owner: PixelSlashServer,
    readonly sink: ClientSink,
    now: number
  ) {
    this.openedAt = now;
  }

  /** Player id once joined (0 before MSG_JOIN). */
  get playerId(): number {
    return this.actor ? this.actor.id : 0;
  }

  receive(data: Uint8Array): void {
    this.owner.handleMessage(this, data);
  }

  disconnect(): void {
    this.owner.disconnect(this);
  }
}

class SnapshotSlot {
  storage: Buffer;
  view: Buffer;
  pending = 0;
  readonly onSent = (): void => {
    this.pending--;
  };

  constructor(capacity: number) {
    this.storage = Buffer.allocUnsafe(capacity);
    this.view = this.storage.subarray(0, 0);
  }
}

// ---------------------------------------------------------------------------
// Spawns
// ---------------------------------------------------------------------------

function capsuleOverlapsBox(
  x: number,
  y: number,
  z: number,
  bx: number,
  by: number,
  bz: number,
  hx: number,
  hy: number,
  hz: number
): boolean {
  return (
    Math.abs(x - bx) < hx + PLAYER_RADIUS &&
    Math.abs(z - bz) < hz + PLAYER_RADIUS &&
    y < by + hy &&
    y + PLAYER_HEIGHT > by - hy
  );
}

/** True when a standing player capsule at (x,y,z) intersects any solid or destructible. */
export function spawnOverlapsGeometry(x: number, y: number, z: number): boolean {
  const arena = getArenaData();
  for (const b of arena.solids) {
    if (capsuleOverlapsBox(x, y, z, b.x, b.y, b.z, b.hx, b.hy, b.hz)) return true;
  }
  for (const d of arena.destructibles) {
    if (capsuleOverlapsBox(x, y, z, d.x, d.y, d.z, d.hx + 0.1, d.hy, d.hz + 0.1)) return true;
  }
  return false;
}

/**
 * Arena spawn points nudged (toward the arena centre, then in a spiral) until the
 * player capsule is clear of all geometry. Some raw spawns sit inside tower
 * pillars/columns; spawning there would eject players unpredictably.
 */
export function computeSafeSpawns(): SpawnPoint[] {
  const out: SpawnPoint[] = [];
  for (const s of getArenaData().spawns) {
    let fx = s.x;
    let fz = s.z;
    if (spawnOverlapsGeometry(s.x, s.y, s.z)) {
      const len = Math.hypot(s.x, s.z) || 1;
      const inX = -s.x / len;
      const inZ = -s.z / len;
      let found = false;
      for (let d = 0.25; d <= 8 && !found; d += 0.25) {
        const cx = s.x + inX * d;
        const cz = s.z + inZ * d;
        if (!spawnOverlapsGeometry(cx, s.y, cz)) {
          fx = cx;
          fz = cz;
          found = true;
        }
      }
      for (let r = 0.5; r <= 8 && !found; r += 0.5) {
        for (let k = 0; k < 16 && !found; k++) {
          const a = (k / 16) * Math.PI * 2;
          const cx = s.x + Math.cos(a) * r;
          const cz = s.z + Math.sin(a) * r;
          if (!spawnOverlapsGeometry(cx, s.y, cz)) {
            fx = cx;
            fz = cz;
            found = true;
          }
        }
      }
    }
    out.push({ x: fx, y: s.y, z: fz, yaw: Math.atan2(fx, fz) });
  }
  return out;
}

function toU8(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return new Uint8Array(data);
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

export class PixelSlashServer {
  readonly maxPlayers: number;
  readonly enableBots: boolean;
  private readonly clock: () => number;
  private readonly random: () => number;
  private wss: WebSocketServer | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private closing = false;

  private readonly actors = new Map<number, Actor>();
  private readonly actorList: Actor[] = [];
  private readonly conns = new Set<ClientConnection>();
  private humanCount = 0;
  private nextId = 1;
  private botSeq = 0;
  private readonly bots: BotController;

  // Snapshot serialization (one reusable buffer) + immutable send slots.
  private readonly snapshotBuf: Buffer;
  private readonly slots: SnapshotSlot[] = [];
  private slotCursor = 0;

  // Destructible state
  private readonly blockCount: number;
  private readonly blockHp: Uint8Array;
  private readonly blockBroken: Uint8Array;
  private readonly blockBrokenUntil: Float64Array;
  private readonly regenQueue: Int32Array;
  private regenHead = 0;
  private regenSize = 0;
  private readonly explosionQueue: Int32Array;
  private readonly explodedStamp: Uint32Array;
  private explosionGen = 0;
  private readonly changedBlocks: Uint16Array;
  private readonly changedStamp: Uint32Array;
  private changedGen = 0;
  private changedCount = 0;

  // Map pickups (World Slash + Shield +150 HP)
  private readonly pickupCount: number;
  private readonly pickupActive: Uint8Array;
  private readonly pickupRespawnAt: Float64Array;

  private readonly spawns: SpawnPoint[];

  // Scratch vectors (no allocation during hit tests)
  private readonly sOrigin: Vec3Like = { x: 0, y: 0, z: 0 };
  private readonly sDir: Vec3Like = { x: 0, y: 0, z: -1 };
  private readonly sTarget: Vec3Like = { x: 0, y: 0, z: 0 };

  // Timing / stats
  private lastTickAt = -1;
  private tickNow = 0;
  private ticks = 0;
  private tickMsAvg = 0;
  private maxTickMs = 0;
  private lastHeartbeatAt = 0;
  private lastHousekeepingAt = 0;

  constructor(options: PixelSlashServerOptions = {}) {
    this.maxPlayers = Math.max(1, Math.min(MAX_PLAYERS, options.maxPlayers ?? MAX_PLAYERS));
    this.enableBots = options.enableBots ?? false;
    this.clock = options.clock ?? (() => performance.now());
    this.random = options.random ?? Math.random;

    const arena = getArenaData();
    this.blockCount = arena.destructibles.length;
    this.blockHp = new Uint8Array(this.blockCount);
    this.blockBroken = new Uint8Array(this.blockCount);
    this.blockBrokenUntil = new Float64Array(this.blockCount);
    this.regenQueue = new Int32Array(this.blockCount + 1);
    this.explosionQueue = new Int32Array(this.blockCount + 1);
    this.explodedStamp = new Uint32Array(this.blockCount);
    this.changedBlocks = new Uint16Array(this.blockCount);
    this.changedStamp = new Uint32Array(this.blockCount);
    for (let i = 0; i < this.blockCount; i++) this.blockHp[i] = arena.destructibles[i].maxHp;

    this.pickupCount = arena.pickups.length;
    this.pickupActive = new Uint8Array(this.pickupCount).fill(1);
    this.pickupRespawnAt = new Float64Array(this.pickupCount);

    this.spawns = computeSafeSpawns();
    this.snapshotBuf = Buffer.alloc(SNAPSHOT_HEADER_BYTES + MAX_PLAYERS * SNAPSHOT_ENTRY_BYTES);
    this.bots = new BotController({
      onAttack: (req) => this.onBotAttack(req),
      random: this.random,
    });

    const path = options.path ?? '/ws';
    if (options.server) {
      this.attach(options.server, path);
    } else if (options.noServer) {
      this.wss = this.createWss({ noServer: true });
    }

    this.lastHeartbeatAt = this.lastHousekeepingAt = this.clock();
    if (options.autoTick ?? true) this.start();
    this.rebalanceBots(this.clock());
  }

  // -------------------------------------------------------------------------
  // Transport wiring
  // -------------------------------------------------------------------------

  /** Bind the WebSocket endpoint to an HTTP server. */
  attach(httpServer: HttpServer, path = '/ws'): void {
    if (this.wss) throw new Error('PixelSlashServer already has a WebSocket server');
    this.wss = this.createWss({ server: httpServer, path });
  }

  /** For `noServer` mode: hand over an HTTP upgrade. */
  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const wss = this.wss;
    if (!wss) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  }

  private createWss(opts: { server: HttpServer; path: string } | { noServer: true }): WebSocketServer {
    const wss = new WebSocketServer({
      ...opts,
      perMessageDeflate: false,
      maxPayload: 2048,
      clientTracking: false,
    });
    wss.on('connection', (ws: WebSocket) => this.onSocket(ws));
    wss.on('error', () => {
      /* surfaced via the http server */
    });
    return wss;
  }

  private onSocket(ws: WebSocket): void {
    if (this.closing) {
      ws.close(1001, 'shutting down');
      return;
    }
    const conn = this.connect(ws);
    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) return;
      this.handleMessage(conn, toU8(data));
    });
    ws.on('pong', () => {
      conn.alive = true;
    });
    ws.on('close', () => this.disconnect(conn));
    ws.on('error', () => {
      /* 'close' follows */
    });
  }

  /** Register a transport (real socket or in-process fake). */
  connect(sink: ClientSink): ClientConnection {
    const conn = new ClientConnection(this, sink, this.clock());
    this.conns.add(conn);
    return conn;
  }

  /** Drop a connection and its player. Safe to call repeatedly. */
  disconnect(conn: ClientConnection): void {
    if (conn.closed) return;
    conn.closed = true;
    this.conns.delete(conn);
    const actor = conn.actor;
    if (!actor) return;
    conn.actor = null;
    actor.conn = null;
    this.removeActor(actor);
    this.humanCount--;
    this.broadcast(encodeRosterRemove(actor.id), null);
    this.rebalanceBots(this.clock());
  }

  start(): void {
    if (this.interval || this.closing) return;
    this.lastTickAt = -1;
    this.interval = setInterval(() => this.tick(), SERVER_TICK_MS);
    this.interval.unref?.();
  }

  stop(): void {
    if (this.interval) clearInterval(this.interval);
    this.interval = null;
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.stop();
    for (const conn of [...this.conns]) {
      try {
        conn.sink.close(1001, 'server shutdown');
      } catch {
        /* ignore */
      }
      this.disconnect(conn);
    }
    const wss = this.wss;
    this.wss = null;
    if (wss) await new Promise<void>((resolve) => wss.close(() => resolve()));
  }

  // -------------------------------------------------------------------------
  // Introspection (health, tests, admin)
  // -------------------------------------------------------------------------

  getStats(): ServerStats {
    return {
      players: this.humanCount,
      bots: this.bots.count,
      tickMs: Math.round(this.tickMsAvg * 1000) / 1000,
      maxTickMs: Math.round(this.maxTickMs * 1000) / 1000,
      ticks: this.ticks,
      connections: this.conns.size,
    };
  }

  getActor(id: number): ActorInfo | null {
    const a = this.actors.get(id);
    if (!a) return null;
    return {
      id: a.id,
      name: a.name,
      colorIndex: a.colorIndex,
      cursorStyle: a.cursorStyle,
      isBot: a.isBot,
      x: a.x,
      y: a.y,
      z: a.z,
      hp: a.hp,
      dead: a.dead,
      kills: a.kills,
      streak: a.streak,
      flags: a.flags,
      hasWorldSlash: a.hasWorldSlash,
    };
  }

  getPickupState(id: number): { active: boolean; respawnAtMs: number } | null {
    if (id < 0 || id >= this.pickupCount) return null;
    return { active: this.pickupActive[id] !== 0, respawnAtMs: this.pickupRespawnAt[id] };
  }

  listActors(): ActorInfo[] {
    const out: ActorInfo[] = [];
    for (const a of this.actorList) {
      const info = this.getActor(a.id);
      if (info) out.push(info);
    }
    return out;
  }

  getBlockState(id: number): { hp: number; broken: boolean; brokenUntilMs: number } | null {
    if (id < 0 || id >= this.blockCount) return null;
    return { hp: this.blockHp[id], broken: this.blockBroken[id] !== 0, brokenUntilMs: this.blockBrokenUntil[id] };
  }

  getSpawnPoints(): readonly SpawnPoint[] {
    return this.spawns;
  }

  /**
   * Admin/test hook: move an actor server-side. A human client must then report a
   * position near the new spot (or wait SYNC_TIMEOUT_MS) before its states are accepted.
   */
  teleportActor(id: number, x: number, y: number, z: number): boolean {
    const a = this.actors.get(id);
    if (!a) return false;
    a.x = x;
    a.y = y;
    a.z = z;
    a.vx = a.vy = a.vz = 0;
    a.histCount = 0;
    if (a.isBot) this.bots.resetBot(a.id);
    else {
      a.syncPending = true;
      a.syncDeadline = this.clock() + SYNC_TIMEOUT_MS;
    }
    return true;
  }

  // -------------------------------------------------------------------------
  // Message handling
  // -------------------------------------------------------------------------

  handleMessage(conn: ClientConnection, data: Uint8Array): void {
    if (conn.closed || data.byteLength === 0) return;
    const now = this.clock();

    if (now - conn.msgWindowStart >= 1000) {
      conn.msgWindowStart = now;
      conn.msgWindowCount = 0;
    }
    conn.msgWindowCount++;
    if (conn.msgWindowCount > MAX_MSGS_PER_SEC) {
      if (conn.msgWindowCount > MAX_MSGS_PER_SEC * 4) {
        try {
          conn.sink.close(1008, 'flood');
        } catch {
          /* ignore */
        }
        this.disconnect(conn);
      }
      return;
    }
    conn.alive = true;

    const type = data[0];
    const actor = conn.actor;
    if (!actor) {
      if (type === MSG_JOIN) this.handleJoin(conn, data, now);
      else if (type === MSG_PING) this.handlePing(conn, data, now);
      return;
    }

    switch (type) {
      case MSG_JOIN: {
        const msg = decodeJoin(new Uint8Array(data));
        if (msg) {
          const nextStyle = Math.max(0, Math.min(CURSOR_COSMETICS.length - 1, msg.colorIndex));
          if (msg.name !== actor.name || nextStyle !== actor.cursorStyle) {
            actor.name = msg.name;
            if (nextStyle !== actor.cursorStyle) {
              actor.cursorStyle = nextStyle;
              actor.lastAuraTickAt = now;
            }
            this.broadcast(
              encodeRosterAdd({
                id: actor.id,
                colorIndex: actor.colorIndex,
                isBot: false,
                name: actor.name,
                cursorStyle: actor.cursorStyle,
              }),
              actor
            );
          }
        }
        break;
      }
      case MSG_STATE:
        this.handleState(conn, actor, data, now);
        break;
      case MSG_ATTACK: {
        const msg = decodeClientAttack(data);
        if (msg) {
          this.performAttack(
            actor,
            msg.kind,
            msg.charge,
            msg.ox,
            msg.oy,
            msg.oz,
            msg.dx,
            msg.dy,
            msg.dz,
            msg.speed,
            now
          );
        }
        break;
      }
      case MSG_PING:
        this.handlePing(conn, data, now);
        break;
      case MSG_RESPAWN:
        if (actor.dead && now >= actor.respawnAt - COOLDOWN_JITTER_MS * 3) {
          this.spawnActor(actor, now, actor.voidDeath);
        } else if (
          !actor.dead &&
          (actor.y < -6 ||
            Math.abs(actor.x) > ARENA_HALF_EXTENT + 6 ||
            Math.abs(actor.z) > ARENA_HALF_EXTENT + 6)
        ) {
          // Safety net: recover alive player stranded outside bounds or above the void
          this.spawnActor(actor, now, true);
        }
        break;
      default:
        break;
    }
  }

  private handlePing(conn: ClientConnection, data: Uint8Array, now: number): void {
    const t = decodePing(data);
    if (t === null) return;
    this.sendTo(conn, encodePong(t, now));
  }

  private handleJoin(conn: ClientConnection, data: Uint8Array, now: number): void {
    // decodeJoin slices relative to the underlying ArrayBuffer offset; copy to a
    // fresh zero-offset view so pooled Node Buffers decode correctly.
    const msg = decodeJoin(new Uint8Array(data));
    if (!msg) {
      this.reject(conn, 1008, 'bad join');
      return;
    }
    if (this.humanCount >= this.maxPlayers) {
      this.reject(conn, 1013, 'server full');
      return;
    }
    const id = this.allocId();
    if (id === 0) {
      this.reject(conn, 1013, 'server full');
      return;
    }

    const initialStyle = Math.max(0, Math.min(CURSOR_COSMETICS.length - 1, msg.colorIndex));
    const actor = new Actor(id, msg.name, this.pickUniqueColorIndex(), false, initialStyle);
    actor.conn = conn;
    conn.actor = actor;
    this.humanCount++;
    // Make room first so the joiner never sees a bot that's about to vanish.
    this.rebalanceBots(now);
    this.spawnActor(actor, now);

    this.sendTo(
      conn,
      encodeWelcome({
        selfId: id,
        serverTimeMs: now,
        tickHz: SERVER_TICK_HZ,
        arenaBlockCount: this.blockCount,
        colorIndex: actor.colorIndex,
      })
    );
    this.sendTo(conn, this.encodeBlocksFull());
    this.sendTo(conn, this.encodePickupsFull());
    for (const other of this.actorList) {
      this.sendTo(
        conn,
        encodeRosterAdd({
          id: other.id,
          colorIndex: other.colorIndex,
          isBot: other.isBot,
          name: other.name,
          cursorStyle: other.cursorStyle,
        })
      );
    }
    this.addActor(actor);
    this.broadcast(
      encodeRosterAdd({
        id,
        colorIndex: actor.colorIndex,
        isBot: false,
        name: actor.name,
        cursorStyle: actor.cursorStyle,
      }),
      actor
    );
  }

  private reject(conn: ClientConnection, code: number, reason: string): void {
    try {
      conn.sink.close(code, reason);
    } catch {
      /* ignore */
    }
    this.disconnect(conn);
  }

  private handleState(conn: ClientConnection, actor: Actor, data: Uint8Array, now: number): void {
    // Sliding-window rate limit: the oldest of the last N accepted states must be > 1s old.
    const head = conn.stateHead;
    if (now - conn.stateTimes[head] < 1000) {
      conn.droppedStates++;
      return;
    }
    const msg = decodeClientState(data);
    if (!msg) return;
    conn.stateTimes[head] = now;
    conn.stateHead = head + 1 === STATE_RATE_LIMIT ? 0 : head + 1;

    let { x, y, z, vx, vy, vz } = msg;
    if (!Number.isFinite(x + y + z + vx + vy + vz + msg.yaw + msg.pitch)) return;
    actor.yaw = msg.yaw;
    actor.pitch = Math.max(-Math.PI / 2, Math.min(Math.PI / 2, msg.pitch));
    if (actor.dead) return;

    const streakTier = getKillstreakTier(actor.streak);
    const kit = getCursorKit(actor.cursorStyle);
    const speedMult = streakTier.speedMult * kit.speedMult;

    if (actor.syncPending) {
      const d = Math.hypot(x - actor.x, y - actor.y, z - actor.z);
      if (d > SYNC_ACCEPT_RADIUS && now < actor.syncDeadline) return; // stale pre-(re)spawn state
      actor.syncPending = false;
    } else if (actor.lastStateAt >= 0) {
      // Generous speed envelope: real combos (dash-slide-wallkick, pads, slams) + killstreak speed stay well inside.
      const el = Math.min(1000, Math.max(16, now - actor.lastStateAt)) / 1000;
      const maxH = MAX_HARD_SPEED * speedMult * 1.35 * el + 3.5;
      const dx = x - actor.x;
      const dz = z - actor.z;
      const dh = Math.hypot(dx, dz);
      let clamped = false;
      if (dh > maxH) {
        const k = maxH / dh;
        x = actor.x + dx * k;
        z = actor.z + dz * k;
        clamped = true;
      }
      const maxUp = 42 * el + 3;
      const maxDown = 95 * el + 4;
      const dy = y - actor.y;
      if (dy > maxUp) {
        y = actor.y + maxUp;
        clamped = true;
      } else if (dy < -maxDown) {
        y = actor.y - maxDown;
        clamped = true;
      }
      if (clamped) conn.clampedStates++;
    }

    // Hard world bounds (void stays reachable so falls still register).
    if (x > BOUND_XZ) x = BOUND_XZ;
    else if (x < -BOUND_XZ) x = -BOUND_XZ;
    if (z > BOUND_XZ) z = BOUND_XZ;
    else if (z < -BOUND_XZ) z = -BOUND_XZ;
    if (y > 60) y = 60;
    else if (y < -40) y = -40;

    const hs = Math.hypot(vx, vz);
    const maxHs = MAX_HARD_SPEED * speedMult * 1.25;
    if (hs > maxHs) {
      vx *= maxHs / hs;
      vz *= maxHs / hs;
    }
    if (vy > 90) vy = 90;
    else if (vy < -90) vy = -90;

    actor.x = x;
    actor.y = y;
    actor.z = z;
    actor.vx = vx;
    actor.vy = vy;
    actor.vz = vz;
    actor.motionFlags = msg.flags & MOTION_FLAGS_MASK;
    actor.lastStateAt = now;
    const speed = Math.min(hs, maxHs);
    if (speed >= actor.peakSpeed || now - actor.peakSpeedAt > 700) {
      actor.peakSpeed = speed;
      actor.peakSpeedAt = now;
    }

    if (
      actor.y < VOID_FALL_Y ||
      Math.abs(actor.x) > VOID_OUT_OF_BOUNDS_XZ ||
      Math.abs(actor.z) > VOID_OUT_OF_BOUNDS_XZ
    ) {
      this.killByVoid(actor, now);
    }
  }

  // -------------------------------------------------------------------------
  // Combat
  // -------------------------------------------------------------------------

  private onBotAttack(req: BotAttackRequest): void {
    const bot = this.actors.get(req.botId);
    if (!bot) return;
    this.performAttack(bot, req.kind, req.charge, req.ox, req.oy, req.oz, req.dx, req.dy, req.dz, req.speed, this.tickNow);
  }

  /**
   * Validate and resolve an attack. Returns false when rejected (cooldown, dead, invalid).
   * Public so tools/benchmarks can drive attacks for any actor.
   */
  performAttack(
    attackerOrId: Actor | number,
    kind: number,
    charge: number,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    speed: number,
    now = this.clock()
  ): boolean {
    const attacker = typeof attackerOrId === 'number' ? this.actors.get(attackerOrId) : attackerOrId;
    if (!attacker || attacker.dead) return false;
    if (!Number.isInteger(kind) || kind < 0 || kind > MAX_ATTACK_KIND) return false;
    if (kind === AttackKind.WorldSlash && !attacker.hasWorldSlash) return false;
    const kit = getCursorKit(attacker.cursorStyle);
    if (kit.lmbDisabled && isLmbSlashKind(kind as AttackKind)) return false;
    if (kind === AttackKind.FlashWave && kit.rmbMode !== 'flashwave') return false;
    if (kind === AttackKind.LaserBeam && kit.rmbMode !== 'laser') return false;
    const spec = ATTACK_SPECS[kind as AttackKind];
    const streakTier = getKillstreakTier(attacker.streak);
    const kitCooldownMult = isLmbSlashKind(kind as AttackKind) ? kit.lmbCooldownMult : 1.0;
    const effectiveCooldown = spec.cooldownMs * streakTier.cooldownMult * kitCooldownMult;
    if (now - attacker.lastAttackAt[kind] < effectiveCooldown - COOLDOWN_JITTER_MS) return false;
    if (now - attacker.attackTimes[attacker.attackHead] < 1000) return false;
    attacker.lastAttackAt[kind] = now;
    attacker.attackTimes[attacker.attackHead] = now;
    attacker.attackHead = (attacker.attackHead + 1) % ATTACK_RATE_LIMIT;
    if (kind === AttackKind.WorldSlash) {
      attacker.hasWorldSlash = false;
      attacker.motionFlags &= ~FLAG_WS_CHARGING;
    }

    // --- Sanitize inputs against authoritative state
    if (!Number.isFinite(charge)) charge = 0;
    charge = charge < 0 ? 0 : charge > 1 ? 1 : charge;

    let dLen = Math.hypot(dx, dy, dz);
    if (!Number.isFinite(dLen) || dLen < 1e-4) {
      dx = -Math.sin(attacker.yaw);
      dy = 0;
      dz = -Math.cos(attacker.yaw);
      dLen = 1;
    }
    dx /= dLen;
    dy /= dLen;
    dz /= dLen;

    const curSpeed = Math.hypot(attacker.vx, attacker.vz);
    const recentPeak = now - attacker.peakSpeedAt < 700 ? attacker.peakSpeed : 0;
    const allowedSpeed = Math.min(MAX_HARD_SPEED * streakTier.speedMult * kit.speedMult, Math.max(curSpeed, recentPeak) + 6);
    if (!Number.isFinite(speed) || speed < 0) speed = 0;
    if (speed > allowedSpeed) speed = allowedSpeed;

    const cx = attacker.x;
    const cy = attacker.y + 1.0;
    const cz = attacker.z;
    if (!Number.isFinite(ox + oy + oz)) {
      ox = cx;
      oy = cy + 0.55;
      oz = cz;
    }
    const maxOff = 3.0 + allowedSpeed * 0.12;
    const ofx = ox - cx;
    const ofy = oy - cy;
    const ofz = oz - cz;
    const off = Math.hypot(ofx, ofy, ofz);
    if (off > maxOff) {
      const k = maxOff / off;
      ox = cx + ofx * k;
      oy = cy + ofy * k;
      oz = cz + ofz * k;
    }

    const origin = this.sOrigin;
    origin.x = ox;
    origin.y = oy;
    origin.z = oz;
    const dir = this.sDir;
    dir.x = dx;
    dir.y = dy;
    dir.z = dz;

    const arena = getArenaData();
    let kitRangeMult = getKitRangeMultiplier(kind as AttackKind, kit);
    if (kind === AttackKind.LaserBeam) {
      const surfHit = raycastArenaSurface(origin, dir, spec.range, this.blockBroken);
      if (surfHit) {
        kitRangeMult = Math.min(1, (surfHit.dist + 0.35) / spec.range);
      }
    }

    // --- VFX for everyone else (sender already played it locally)
    if (this.humanCount > 0) {
      this.broadcast(
        encodeAttackFx({ attackerId: attacker.id, kind, charge, ox, oy, oz, dx, dy, dz }),
        attacker
      );
    }

    // --- Player hits
    const isWorldSlash = kind === AttackKind.WorldSlash;
    const baseDamage = isWorldSlash
      ? spec.baseDamage
      : computeAttackDamage(kind as AttackKind, speed, charge, kit) * streakTier.damageMult;
    const isSphere = kind === AttackKind.FlashSlam || kind === AttackKind.FlashNova;
    let primaryHits: Array<{ actor: Actor; dmg: number }> | null = null;
    for (let i = 0; i < this.actorList.length; i++) {
      const t = this.actorList[i];
      if (t === attacker || t.dead) continue;
      const factor = this.evaluateTarget(t, kind, charge, speed, now, kitRangeMult);
      if (factor <= 0) continue;
      // No slashing through walls (except World Slash, which cleaves the entire arena!).
      if (!isWorldSlash && !lineOfSightClear(ox, oy, oz, t.x, t.y + PLAYER_HEIGHT * 0.5, t.z, this.blockBroken)) continue;

      const dmg = Math.max(1, Math.round(baseDamage * factor));
      // Knockback: radial for AoE, blend of swing direction and line-to-target otherwise.
      let hx = t.x - ox;
      let hz = t.z - oz;
      let hl = Math.hypot(hx, hz);
      if (hl > 1e-4) {
        hx /= hl;
        hz /= hl;
      } else {
        hx = dx;
        hz = dz;
      }
      if (!isSphere) {
        const sl = Math.hypot(dx, dz);
        if (sl > 1e-4) {
          hx = hx * 0.4 + (dx / sl) * 0.6;
          hz = hz * 0.4 + (dz / sl) * 0.6;
        }
      }
      hl = Math.hypot(hx, hz) || 1;
      hx /= hl;
      hz /= hl;
      let kh = spec.knockbackHoriz * (isSphere ? factor : 1) * computeMomentumScale(speed);
      if (kind === AttackKind.FlashWave) kh *= 1 + charge * 0.5;
      const ku = spec.knockbackUp * (isSphere ? factor : 1);
      this.applyDamage(t, attacker, kind, dmg, hx * kh, ku, hz * kh, now);
      if (kit.chainLightningPct > 0 && kit.chainLightningRange > 0 && !isWorldSlash) {
        if (!primaryHits) primaryHits = [];
        primaryHits.push({ actor: t, dmg });
      }
    }

    // --- Thunder Volt Chain Lightning arcs (strictly to un-hit nearby enemies)
    if (primaryHits && primaryHits.length > 0) {
      const rangeSq = kit.chainLightningRange * kit.chainLightningRange;
      for (let p = 0; p < primaryHits.length; p++) {
        const src = primaryHits[p].actor;
        const arcDmg = Math.max(1, Math.round(primaryHits[p].dmg * kit.chainLightningPct));
        let chained = 0;
        for (let j = 0; j < this.actorList.length && chained < 2; j++) {
          const other = this.actorList[j];
          if (other === attacker || other === src || other.dead) continue;
          let alreadyPrimary = false;
          for (let q = 0; q < primaryHits.length; q++) {
            if (primaryHits[q].actor === other) {
              alreadyPrimary = true;
              break;
            }
          }
          if (alreadyPrimary) continue;
          const ddx = other.x - src.x;
          const ddy = other.y - src.y;
          const ddz = other.z - src.z;
          if (ddx * ddx + ddy * ddy + ddz * ddz > rangeSq) continue;
          if (!lineOfSightClear(src.x, src.y + 1.0, src.z, other.x, other.y + 1.0, other.z, this.blockBroken)) continue;
          this.applyDamage(other, attacker, KILL_KIND_CHAIN, arcDmg, 0, 1.5, 0, now);
          chained++;
        }
      }
    }

    // --- Destructibles
    const hits = evaluateDestructibleHits(
      kind as AttackKind,
      origin,
      dir,
      charge,
      speed,
      arena,
      this.blockBroken,
      kitRangeMult
    );
    if (hits.length > 0) {
      const blockDmg = computeBlockDamage(
        kind as AttackKind,
        charge,
        streakTier.damageMult * getKitDamageMultiplier(kind as AttackKind, kit)
      );
      for (let i = 0; i < hits.length; i++) this.damageBlock(hits[i], blockDmg, attacker, now);
      this.flushBlockUpdates();
    }
    return true;
  }

  /** Hit factor (0 = miss) against current position, then recent history. */
  private evaluateTarget(
    t: Actor,
    kind: number,
    charge: number,
    speed: number,
    now: number,
    rangeMult = 1
  ): number {
    const tp = this.sTarget;
    tp.x = t.x;
    tp.y = t.y;
    tp.z = t.z;
    let best = this.hitFactor(kind, charge, speed, tp, rangeMult);
    if (best >= 1) return best;
    const h = t.hist;
    for (let n = 0; n < t.histCount; n++) {
      const idx = ((t.histHead - 1 - n + HISTORY_TICKS) % HISTORY_TICKS) * 4;
      if (now - h[idx + 3] > LAG_COMP_WINDOW_MS) break;
      tp.x = h[idx];
      tp.y = h[idx + 1];
      tp.z = h[idx + 2];
      const f = this.hitFactor(kind, charge, speed, tp, rangeMult);
      if (f > best) best = f;
      if (best >= 1) break;
    }
    return best;
  }

  private hitFactor(kind: number, charge: number, speed: number, tp: Vec3Like, rangeMult = 1): number {
    const spec = ATTACK_SPECS[kind as AttackKind];
    const o = this.sOrigin;
    const d = this.sDir;
    switch (kind) {
      case AttackKind.FlashWave: {
        const len = spec.range * (0.7 + charge * 0.45);
        const rad = spec.radius * (0.9 + charge * 0.85);
        return evaluateFlashWaveCapsule(o, d, len, rad, tp) ? 1 : 0;
      }
      case AttackKind.LaserBeam: {
        const len = spec.range * rangeMult;
        return evaluateFlashWaveCapsule(o, d, len, spec.radius, tp) ? 1 : 0;
      }
      case AttackKind.FlashSlam:
        return evaluateSphereAoE(o, spec.radius * (1 + charge * 0.4), tp);
      case AttackKind.FlashNova:
        return evaluateSphereAoE(o, spec.radius, tp);
      case AttackKind.WorldSlash:
        return evaluateWorldSlashCorridor(o, d, spec.range, spec.radius, tp) ? 1 : 0;
      default: {
        const reach = (1 + Math.min(0.25, Math.max(0, (speed - 14) / 40) * 0.25)) * rangeMult;
        return evaluateMeleeArcHit(o, d, spec.range * reach, spec.coneDot, tp) ? 1 : 0;
      }
    }
  }

  private applyDamage(
    target: Actor,
    attacker: Actor,
    kind: number,
    damage: number,
    kvx: number,
    kvy: number,
    kvz: number,
    now: number
  ): void {
    if (target.dead) return;
    target.hp = Math.max(0, target.hp - damage);
    target.lastAttackerId = attacker.id;
    target.lastHitAt = now;
    target.lastHitKind = kind;
    const killed = target.hp <= 0;
    if (target.isBot && !killed) this.bots.applyImpulse(target.id, kvx, kvy, kvz);

    if (attacker.conn || target.conn) {
      const hit = encodeHit({
        targetId: target.id,
        attackerId: attacker.id,
        damage,
        killed,
        kvx,
        kvy,
        kvz,
        newHp: target.hp,
        attackKind: kind,
      });
      if (attacker.conn) this.sendTo(attacker.conn, hit);
      if (target.conn && target.conn !== attacker.conn) this.sendTo(target.conn, hit);
    }
    if (killed) this.killActor(target, attacker, kind, now);
  }

  private killActor(victim: Actor, killer: Actor | null, kind: number, now: number, isVoid = false): void {
    if (victim.dead) return;
    const hadWorldSlash = victim.hasWorldSlash;
    victim.dead = true;
    victim.voidDeath = isVoid;
    victim.hp = 0;
    victim.streak = 0;
    victim.hasWorldSlash = false;
    victim.motionFlags = 0;
    victim.vx = victim.vy = victim.vz = 0;
    const isPvpKill = Boolean(killer && killer !== victim);
    victim.respawnAt = now + (isPvpKill ? RESPAWN_TIME_S : VOID_RESPAWN_TIME_S) * 1000;
    if (hadWorldSlash) {
      const arena = getArenaData();
      for (let i = 0; i < arena.pickups.length; i++) {
        if (arena.pickups[i].kind === PickupKind.WorldSlash && !this.pickupActive[i]) {
          this.pickupRespawnAt[i] = Math.min(this.pickupRespawnAt[i], now + WORLD_SLASH_DROP_RESPAWN_MS);
        }
      }
    }
    let killerId = victim.id;
    let killerStreak = 0;
    if (killer && killer !== victim) {
      killer.kills++;
      killer.streak++;
      killerId = killer.id;
      killerStreak = killer.streak;
      if (!killer.dead && killer.hp < MAX_HP) {
        const tier = getKillstreakTier(killer.streak);
        killer.hp = Math.min(MAX_HP, killer.hp + tier.killHealHp);
      }
    }
    if (this.humanCount > 0) {
      this.broadcast(encodeKill({ killerId, victimId: victim.id, attackKind: kind, killerStreak }), null);
    }
  }

  private killByVoid(victim: Actor, now: number): void {
    if (victim.dead) return;
    const credit =
      now - victim.lastHitAt <= VOID_CREDIT_MS ? this.actors.get(victim.lastAttackerId) ?? null : null;
    this.killActor(victim, credit, credit ? victim.lastHitKind : KILL_KIND_VOID, now, true);
  }

  // -------------------------------------------------------------------------
  // Destructibles
  // -------------------------------------------------------------------------

  private encodeBlocksFull(): Uint8Array {
    const states: { hp: number; broken: boolean }[] = new Array(this.blockCount);
    for (let i = 0; i < this.blockCount; i++) states[i] = { hp: this.blockHp[i], broken: this.blockBroken[i] !== 0 };
    return encodeDestructiblesFull(states);
  }

  private encodePickupsFull(): Uint8Array {
    const states: boolean[] = new Array(this.pickupCount);
    for (let i = 0; i < this.pickupCount; i++) states[i] = this.pickupActive[i] !== 0;
    return encodePickupsFull(states);
  }

  private processPickups(now: number): void {
    const pickups = getArenaData().pickups;
    for (let i = 0; i < pickups.length; i++) {
      const p = pickups[i];
      if (!this.pickupActive[i]) {
        if (now >= this.pickupRespawnAt[i]) {
          this.pickupActive[i] = 1;
          if (this.humanCount > 0) this.broadcast(encodePickupUpdate({ pickupId: p.id, active: true }), null);
        }
        continue;
      }

      const maxR = p.radius + PLAYER_RADIUS;
      const maxRSq = maxR * maxR;
      for (let j = 0; j < this.actorList.length; j++) {
        const a = this.actorList[j];
        if (a.dead) continue;
        const dx = a.x - p.x;
        const dy = a.y + 0.9 - p.y;
        const dz = a.z - p.z;
        if (dx * dx + dz * dz > maxRSq || Math.abs(dy) > p.radius + 1.1) continue;

        if (p.kind === PickupKind.WorldSlash) {
          if (a.hasWorldSlash) continue;
          a.hasWorldSlash = true;
          this.pickupActive[i] = 0;
          this.pickupRespawnAt[i] = now + WORLD_SLASH_RESPAWN_MS;
          if (this.humanCount > 0) this.broadcast(encodePickupUpdate({ pickupId: p.id, active: false }), null);
          break;
        } else if (p.kind === PickupKind.Shield) {
          if (a.hp >= MAX_OVERHEALTH_HP) continue;
          a.hp = Math.min(MAX_OVERHEALTH_HP, a.hp + SHIELD_BONUS_HP);
          this.pickupActive[i] = 0;
          this.pickupRespawnAt[i] = now + SHIELD_RESPAWN_MS;
          if (this.humanCount > 0) this.broadcast(encodePickupUpdate({ pickupId: p.id, active: false }), null);
          break;
        }
      }
    }
  }

  private markBlockChanged(id: number): void {
    if (this.changedGen === 0) {
      this.changedGen = 1;
      this.changedCount = 0;
    }
    if (this.changedStamp[id] !== this.changedGen) {
      this.changedStamp[id] = this.changedGen;
      if (this.changedCount < this.changedBlocks.length) {
        this.changedBlocks[this.changedCount++] = id;
      }
    }
  }

  private flushBlockUpdates(): void {
    if (this.changedCount === 0) return;
    if (this.humanCount > 0) {
      const defs = getArenaData().destructibles;
      if (this.changedCount === 1) {
        const id = this.changedBlocks[0];
        const broken = this.blockBroken[id] !== 0;
        const maxHp = defs[id].maxHp;
        this.broadcast(
          encodeBlockUpdate({
            blockId: id,
            hp: this.blockHp[id],
            broken,
            regenPct: broken ? 0 : this.blockHp[id] / maxHp,
          }),
          null
        );
      } else {
        const updates: BlockUpdateMsg[] = new Array(this.changedCount);
        for (let i = 0; i < this.changedCount; i++) {
          const id = this.changedBlocks[i];
          const broken = this.blockBroken[id] !== 0;
          const maxHp = defs[id].maxHp;
          updates[i] = {
            blockId: id,
            hp: this.blockHp[id],
            broken,
            regenPct: broken ? 0 : this.blockHp[id] / maxHp,
          };
        }
        this.broadcast(encodeBlocksBatch(updates), null);
      }
    }
    this.changedCount = 0;
    this.changedGen = (this.changedGen + 1) >>> 0;
    if (this.changedGen === 0) {
      this.changedStamp.fill(0);
      this.changedGen = 1;
    }
  }

  private damageBlock(id: number, amount: number, attacker: Actor | null, now: number): void {
    if (this.blockBroken[id]) return;
    const hp = this.blockHp[id] - Math.round(amount);
    if (hp > 0) {
      this.blockHp[id] = hp;
      this.markBlockChanged(id);
      return;
    }
    this.explosionGen = (this.explosionGen + 1) >>> 0 || 1;
    let qHead = 0;
    let qTail = 0;
    if (this.breakBlock(id, now)) this.explosionQueue[qTail++] = id;

    // Chain reaction: process explosive cores breadth-first; cycle-guarded by broken flags + stamps.
    const arena = getArenaData();
    while (qHead < qTail) {
      const coreId = this.explosionQueue[qHead++];
      const c = arena.destructibles[coreId];
      const origin = this.sOrigin;
      origin.x = c.x;
      origin.y = c.y;
      origin.z = c.z;
      this.explodeOnPlayers(origin.x, origin.y, origin.z, attacker, now);
      const r2 = CORE_EXPLOSION_RADIUS * CORE_EXPLOSION_RADIUS;
      for (let j = 0; j < this.blockCount; j++) {
        if (this.blockBroken[j] || j === coreId) continue;
        const d = arena.destructibles[j];
        const ex = Math.max(0, Math.abs(c.x - d.x) - d.hx);
        const ey = Math.max(0, Math.abs(c.y - d.y) - d.hy);
        const ez = Math.max(0, Math.abs(c.z - d.z) - d.hz);
        if (ex * ex + ey * ey + ez * ez > r2) continue;
        const nhp = this.blockHp[j] - CORE_EXPLOSION_DAMAGE;
        if (nhp > 0) {
          this.blockHp[j] = nhp;
          this.markBlockChanged(j);
        } else if (this.breakBlock(j, now) && qTail < this.explosionQueue.length) {
          this.explosionQueue[qTail++] = j;
        }
      }
    }
  }

  /** Mark broken + schedule regen. Returns true if the block is an un-exploded core. */
  private breakBlock(id: number, now: number): boolean {
    this.blockHp[id] = 0;
    this.blockBroken[id] = 1;
    this.blockBrokenUntil[id] = now + DESTRUCTIBLE_REGEN_MS;
    if (this.regenSize < this.regenQueue.length) {
      this.regenQueue[(this.regenHead + this.regenSize) % this.regenQueue.length] = id;
      this.regenSize++;
    }
    this.markBlockChanged(id);
    if (getArenaData().destructibles[id].kind === 'core' && this.explodedStamp[id] !== this.explosionGen) {
      this.explodedStamp[id] = this.explosionGen;
      return true;
    }
    return false;
  }

  private explodeOnPlayers(x: number, y: number, z: number, attacker: Actor | null, now: number): void {
    const center = this.sOrigin;
    const tp = this.sTarget;
    for (let i = 0; i < this.actorList.length; i++) {
      const t = this.actorList[i];
      if (t.dead || t === attacker) continue;
      tp.x = t.x;
      tp.y = t.y;
      tp.z = t.z;
      center.x = x;
      center.y = y;
      center.z = z;
      const f = evaluateSphereAoE(center, CORE_EXPLOSION_RADIUS, tp);
      if (f <= 0) continue;
      let hx = t.x - x;
      let hz = t.z - z;
      const hl = Math.hypot(hx, hz);
      if (hl > 1e-4) {
        hx /= hl;
        hz /= hl;
      } else {
        hx = 0;
        hz = 0;
      }
      const dmg = Math.max(1, Math.round(CORE_EXPLOSION_DAMAGE * f));
      const source = attacker ?? t;
      this.applyDamage(t, source, KILL_KIND_CORE, dmg, hx * 16 * f, 9 * f, hz * 16 * f, now);
    }
  }

  private processRegen(now: number): void {
    const arena = getArenaData();
    const cap = this.regenQueue.length;
    while (this.regenSize > 0) {
      const id = this.regenQueue[this.regenHead];
      if (this.blockBrokenUntil[id] > now) break;
      this.regenHead = (this.regenHead + 1) % cap;
      this.regenSize--;
      if (!this.blockBroken[id]) continue;
      this.blockBroken[id] = 0;
      this.blockHp[id] = arena.destructibles[id].maxHp;
      this.markBlockChanged(id);
    }
    this.flushBlockUpdates();
  }

  // -------------------------------------------------------------------------
  // Actors, spawns & bots
  // -------------------------------------------------------------------------

  private allocId(): number {
    for (let i = 0; i < 65535; i++) {
      const id = this.nextId;
      this.nextId = this.nextId >= 65535 ? 1 : this.nextId + 1;
      if (!this.actors.has(id)) return id;
    }
    return 0;
  }

  private addActor(a: Actor): void {
    this.actors.set(a.id, a);
    this.actorList.push(a);
  }

  private removeActor(a: Actor): void {
    this.actors.delete(a.id);
    const idx = this.actorList.indexOf(a);
    if (idx >= 0) {
      const last = this.actorList.pop() as Actor;
      if (idx < this.actorList.length) this.actorList[idx] = last;
    }
    if (a.isBot) this.bots.removeBot(a.id);
  }

  private pickUniqueColorIndex(): number {
    const n = CURSOR_COLORS.length;
    const counts = new Uint16Array(n);
    for (let i = 0; i < this.actorList.length; i++) {
      const idx = this.actorList[i].colorIndex;
      if (idx >= 0 && idx < n) counts[idx]++;
    }
    let minCount = counts[0];
    for (let i = 1; i < n; i++) {
      if (counts[i] < minCount) minCount = counts[i];
    }
    const candidates: number[] = [];
    for (let i = 0; i < n; i++) {
      if (counts[i] === minCount) candidates.push(i);
    }
    return candidates[Math.floor(this.random() * candidates.length) % candidates.length];
  }

  private pickSpawn(self: Actor, preferCenter = false): SpawnPoint {
    const pool = preferCenter ? CENTER_SPAWNS : this.spawns;
    let best = pool[0];
    let bestScore = -Infinity;
    for (const s of pool) {
      let nearest = 1e6;
      for (const a of this.actorList) {
        if (a === self || a.dead) continue;
        const d = Math.hypot(a.x - s.x, a.y - s.y, a.z - s.z);
        if (d < nearest) nearest = d;
      }
      const score = nearest + this.random() * 2;
      if (score > bestScore) {
        bestScore = score;
        best = s;
      }
    }
    return best;
  }

  private spawnActor(a: Actor, now: number, preferCenter = false): void {
    const s = this.pickSpawn(a, preferCenter || a.voidDeath);
    const kit = getCursorKit(a.cursorStyle);
    a.x = s.x;
    a.y = s.y;
    a.z = s.z;
    a.vx = a.vy = a.vz = 0;
    a.yaw = s.yaw;
    a.pitch = 0;
    a.hp = Math.min(MAX_OVERHEALTH_HP, MAX_HP + kit.spawnShieldHp);
    a.dead = false;
    a.voidDeath = false;
    a.hasWorldSlash = false;
    a.lastAuraTickAt = now;
    a.motionFlags = 0;
    a.lastAttackerId = 0;
    a.lastHitAt = -1e12;
    a.histCount = 0;
    a.lastStateAt = -1;
    a.peakSpeed = 0;
    if (a.isBot) {
      this.bots.resetBot(a.id);
    } else {
      a.syncPending = true;
      a.syncDeadline = now + SYNC_TIMEOUT_MS;
    }
    a.flags = a.isBot ? FLAG_BOT : 0;
  }

  /** Keep humans + bots >= MIN_POPULATED_ACTORS while fewer humans are online. */
  private rebalanceBots(now: number): void {
    const target = this.enableBots && !this.closing ? Math.max(0, MIN_POPULATED_ACTORS - this.humanCount) : 0;
    while (this.bots.count > target) {
      let victim: Actor | null = null;
      for (const a of this.actorList) {
        if (!a.isBot) continue;
        if (!victim || (a.dead && !victim.dead) || (a.dead === victim.dead && a.kills < victim.kills)) victim = a;
      }
      if (!victim) break;
      this.removeActor(victim);
      this.broadcast(encodeRosterRemove(victim.id), null);
    }
    while (this.bots.count < target && this.actorList.length < MAX_PLAYERS) {
      const id = this.allocId();
      if (id === 0) break;
      const usedNames = new Set<string>();
      const usedColors = new Set<number>();
      for (const a of this.actorList) {
        usedNames.add(a.name);
        usedColors.add(a.colorIndex);
      }
      const ident = pickBotIdentity(usedNames, usedColors, this.botSeq++);
      const bot = new Actor(id, ident.name, ident.colorIndex, true);
      this.spawnActor(bot, now);
      this.bots.addBot(bot);
      this.addActor(bot);
      this.broadcast(encodeRosterAdd({ id, colorIndex: bot.colorIndex, isBot: true, name: bot.name }), bot);
    }
  }

  // -------------------------------------------------------------------------
  // Tick
  // -------------------------------------------------------------------------

  /** Advance the simulation one step and broadcast a snapshot. */
  tick(nowMs?: number): void {
    const t0 = performance.now();
    const now = nowMs ?? this.clock();
    let dtMs = this.lastTickAt < 0 ? SERVER_TICK_MS : now - this.lastTickAt;
    if (dtMs < 0) dtMs = 0;
    else if (dtMs > 250) dtMs = 250;
    this.lastTickAt = now;
    this.tickNow = now;
    this.ticks++;

    const list = this.actorList;

    // Respawns (bots and humans who didn't send MSG_RESPAWN)
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.dead && now >= a.respawnAt) this.spawnActor(a, now, a.voidDeath);
    }

    // Bots only think while someone is watching.
    if (this.bots.count > 0 && this.humanCount > 0 && dtMs > 0) {
      this.bots.update(dtMs / 1000, now, list, this.blockBroken);
      for (let i = 0; i < list.length; i++) {
        const a = list[i];
        if (
          a.isBot &&
          !a.dead &&
          (a.y < VOID_FALL_Y ||
            Math.abs(a.x) > VOID_OUT_OF_BOUNDS_XZ ||
            Math.abs(a.z) > VOID_OUT_OF_BOUNDS_XZ)
        ) {
          this.killByVoid(a, now);
        }
      }
    }

    this.processRegen(now);
    this.processPickups(now);
    this.processKitAuras(now);

    // History + broadcast flags
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      const idx = a.histHead * 4;
      a.hist[idx] = a.x;
      a.hist[idx + 1] = a.y;
      a.hist[idx + 2] = a.z;
      a.hist[idx + 3] = now;
      a.histHead = a.histHead + 1 === HISTORY_TICKS ? 0 : a.histHead + 1;
      if (a.histCount < HISTORY_TICKS) a.histCount++;
      a.flags =
        (a.motionFlags & MOTION_FLAGS_MASK) |
        (a.dead ? FLAG_DEAD : 0) |
        (a.isBot ? FLAG_BOT : 0) |
        (a.hasWorldSlash ? FLAG_WORLD_SLASH : 0);
    }

    if (this.humanCount > 0) this.broadcastSnapshot(now);
    if (now - this.lastHousekeepingAt >= 1000) {
      this.lastHousekeepingAt = now;
      this.housekeeping(now);
    }

    const took = performance.now() - t0;
    this.tickMsAvg = this.ticks === 1 ? took : this.tickMsAvg * 0.95 + took * 0.05;
    if (took > this.maxTickMs) this.maxTickMs = took;
  }

  private processKitAuras(now: number): void {
    const list = this.actorList;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a.dead) continue;
      const kit = getCursorKit(a.cursorStyle);
      if (kit.auraDps <= 0 || kit.auraRadius <= 0) continue;
      if (now - a.lastAuraTickAt < 1000) continue;
      a.lastAuraTickAt = now;
      const maxR = kit.auraRadius + PLAYER_RADIUS;
      const maxRSq = maxR * maxR;
      for (let j = 0; j < list.length; j++) {
        const t = list[j];
        if (t === a || t.dead) continue;
        const dx = t.x - a.x;
        const dy = t.y - a.y;
        const dz = t.z - a.z;
        if (dx * dx + dy * dy + dz * dz > maxRSq) continue;
        if (!lineOfSightClear(a.x, a.y + 1.0, a.z, t.x, t.y + 1.0, t.z, this.blockBroken)) continue;
        this.applyDamage(t, a, KILL_KIND_AURA, kit.auraDps, 0, 0, 0, now);
      }
    }
  }

  private housekeeping(now: number): void {
    const heartbeat = now - this.lastHeartbeatAt >= HEARTBEAT_MS;
    if (heartbeat) this.lastHeartbeatAt = now;
    for (const conn of this.conns) {
      if (!conn.actor && now - conn.openedAt > JOIN_TIMEOUT_MS) {
        this.reject(conn, 1008, 'join timeout');
        continue;
      }
      if (!heartbeat) continue;
      if (!conn.alive) {
        try {
          if (conn.sink.terminate) conn.sink.terminate();
          else conn.sink.close(1001, 'timeout');
        } catch {
          /* ignore */
        }
        this.disconnect(conn);
        continue;
      }
      conn.alive = false;
      try {
        conn.sink.ping?.();
      } catch {
        /* ignore */
      }
    }
  }

  private acquireSlot(): SnapshotSlot | null {
    const n = this.slots.length;
    for (let i = 0; i < n; i++) {
      const slot = this.slots[(this.slotCursor + i) % n];
      if (slot.pending === 0) {
        this.slotCursor = (this.slotCursor + i + 1) % n;
        return slot;
      }
    }
    if (n >= MAX_SNAPSHOT_SLOTS) return null;
    const slot = new SnapshotSlot(this.snapshotBuf.length);
    this.slots.push(slot);
    return slot;
  }

  private broadcastSnapshot(now: number): void {
    const len = writeSnapshot(this.snapshotBuf, this.actorList, now);
    const slot = this.acquireSlot();
    let payload: Buffer;
    if (slot) {
      this.snapshotBuf.copy(slot.storage, 0, 0, len);
      if (slot.view.length !== len) slot.view = slot.storage.subarray(0, len);
      payload = slot.view;
    } else {
      // Every slot still referenced by a stalled socket write: fall back to a private copy.
      payload = Buffer.from(this.snapshotBuf.subarray(0, len));
    }
    const list = this.actorList;
    for (let i = 0; i < list.length; i++) {
      const conn = list[i].conn;
      if (!conn) continue;
      const sink = conn.sink;
      if (sink.readyState !== WS_OPEN || sink.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      if (slot) {
        slot.pending++;
        sink.send(payload, slot.onSent);
      } else {
        sink.send(payload);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Sending
  // -------------------------------------------------------------------------

  private sendTo(conn: ClientConnection, data: Uint8Array): void {
    const sink = conn.sink;
    if (conn.closed || sink.readyState !== WS_OPEN || sink.bufferedAmount > MAX_BUFFERED_BYTES) return;
    sink.send(data);
  }

  /** Send to every joined human except `except`. */
  private broadcast(data: Uint8Array, except: Actor | null): void {
    const list = this.actorList;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      if (a === except || !a.conn) continue;
      this.sendTo(a.conn, data);
    }
  }
}
