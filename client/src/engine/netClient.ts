import { CURSOR_COLORS, SERVER_TICK_MS } from '../../../shared/constants.js';
import {
  MSG_ATTACK_FX,
  MSG_BLOCKS_BATCH,
  MSG_BLOCK_UPDATE,
  MSG_DESTRUCTIBLES_FULL,
  MSG_HIT,
  MSG_KILL,
  MSG_PICKUPS_FULL,
  MSG_PICKUP_UPDATE,
  MSG_PONG,
  MSG_ROSTER_ADD,
  MSG_ROSTER_REMOVE,
  MSG_SNAPSHOT,
  MSG_WELCOME,
  decodeAttackFx,
  decodeBlockUpdate,
  decodeBlocksBatch,
  decodeDestructiblesFull,
  decodeHit,
  decodeKill,
  decodePickupUpdate,
  decodePickupsFull,
  decodePong,
  decodeRosterAdd,
  decodeRosterRemove,
  decodeSnapshot,
  decodeWelcome,
  encodeClientAttack,
  encodeClientState,
  encodeJoin,
  encodePing,
  encodeRespawn,
  wrapAngle,
  type AttackFxMsg,
  type BlockUpdateMsg,
  type ClientAttackMsg,
  type ClientStateMsg,
  type DestructiblesFullMsg,
  type HitMsg,
  type KillMsg,
  type PickupUpdateMsg,
  type PickupsFullMsg,
  type SnapshotActorRead,
  type WelcomeMsg,
} from '../../../shared/protocol.js';
import type { LeaderboardEntry, RemotePlayerView } from '../types.js';

export type ConnectionStatus = 'connecting' | 'connected' | 'offline';

export interface RosterEntry {
  id: number;
  name: string;
  colorIndex: number;
  isBot: boolean;
  cursorStyle: number;
}

export interface NetClientCallbacks {
  onWelcome?: (msg: WelcomeMsg) => void;
  onDestructiblesFull?: (msg: DestructiblesFullMsg) => void;
  onBlockUpdate?: (msg: BlockUpdateMsg) => void;
  onBlocksBatch?: (updates: BlockUpdateMsg[]) => void;
  onPickupsFull?: (msg: PickupsFullMsg) => void;
  onPickupUpdate?: (msg: PickupUpdateMsg) => void;
  onAttackFx?: (msg: AttackFxMsg) => void;
  onHit?: (msg: HitMsg) => void;
  onKill?: (msg: KillMsg) => void;
  onPong?: (pingMs: number) => void;
  onConnectionChange?: (status: ConnectionStatus) => void;
}

interface ActorSample {
  serverTimeMs: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  hp: number;
  flags: number;
  kills: number;
  streak: number;
}

const INTERP_DELAY_MS = 100;
const MAX_EXTRAPOLATION_MS = 80;
const MAX_SAMPLES_PER_ACTOR = 14;
const PING_INTERVAL_MS = 2000;
const INITIAL_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 12000;
const TELEPORT_SNAP_DIST_SQ = 144; // 12m in one snapshot -> snap rather than lerp across arena

function shortestAngleDiff(from: number, to: number): number {
  return wrapAngle(to - from);
}

export class NetClient {
  private readonly callbacks: NetClientCallbacks;
  private ws: WebSocket | null = null;
  private status: ConnectionStatus = 'offline';
  private disposed = false;

  private playerName = 'PIXEL';
  private localCursorStyle = 0;
  private assignedColorIndex = 0;

  private selfId = 0;
  private pingMs = 0;
  private lastStateSentMs = 0;

  // Clock offset maps local performance.now() to approximate serverTimeMs:
  // estimatedServerNow = localNowMs - clockOffsetMs
  private hasClockOffset = false;
  private clockOffsetMs = 0;

  private readonly roster = new Map<number, RosterEntry>();
  private readonly sampleBuffers = new Map<number, ActorSample[]>();
  private readonly latestActors = new Map<number, SnapshotActorRead>();
  private readonly remoteViewsScratch: RemotePlayerView[] = [];
  private pickupStates: boolean[] = [];

  private pingTimer: number | null = null;
  private reconnectTimer: number | null = null;
  private reconnectDelayMs = INITIAL_RECONNECT_MS;

  constructor(callbacks: NetClientCallbacks = {}) {
    this.callbacks = callbacks;
  }

  public connect(name: string, cursorStyle = 0): void {
    this.playerName = name;
    this.localCursorStyle = Math.max(0, cursorStyle | 0);
    this.disposed = false;
    this.openSocket();
  }

  public updateProfile(name: string, cursorStyle = this.localCursorStyle): void {
    this.playerName = name;
    this.localCursorStyle = Math.max(0, cursorStyle | 0);
    if (this.selfId > 0) {
      this.roster.set(this.selfId, {
        id: this.selfId,
        name: this.playerName,
        colorIndex: this.assignedColorIndex,
        isBot: false,
        cursorStyle: this.localCursorStyle,
      });
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(encodeJoin(this.playerName, this.localCursorStyle));
    }
  }

  public getPickupStates(): readonly boolean[] {
    return this.pickupStates;
  }

  public getAssignedColorIndex(): number {
    return this.assignedColorIndex;
  }

  public getActorStreak(id: number): number {
    return this.latestActors.get(id)?.streak ?? 0;
  }

  public getSelfId(): number {
    return this.selfId;
  }

  public isConnected(): boolean {
    return this.status === 'connected' && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  public getConnectionStatus(): ConnectionStatus {
    return this.status;
  }

  public getPingMs(): number {
    return this.pingMs;
  }

  public getRosterEntry(id: number): RosterEntry | undefined {
    return this.roster.get(id);
  }

  public getPlayerCount(): number {
    if (!this.isConnected()) return 1;
    return Math.max(1, this.roster.size);
  }

  public getSelfSnapshotStats(): { kills: number; streak: number; hp: number; flags: number } | null {
    if (!this.selfId) return null;
    const actor = this.latestActors.get(this.selfId);
    if (!actor) return null;
    return {
      kills: actor.kills,
      streak: actor.streak,
      hp: actor.hp,
      flags: actor.flags,
    };
  }

  public getSelfSnapshotActor(): SnapshotActorRead | null {
    if (!this.selfId) return null;
    return this.latestActors.get(this.selfId) ?? null;
  }

  public getActorPosition(id: number): { x: number; y: number; z: number } | null {
    const actor = this.latestActors.get(id);
    if (!actor) return null;
    return { x: actor.x, y: actor.y, z: actor.z };
  }

  public sendState(msg: ClientStateMsg, nowMs: number, force = false): void {
    if (!this.isConnected() || !this.ws) return;
    if (!force && nowMs - this.lastStateSentMs < SERVER_TICK_MS) return;
    this.lastStateSentMs = nowMs;
    this.ws.send(encodeClientState(msg));
  }

  public sendAttack(msg: ClientAttackMsg): void {
    if (!this.isConnected() || !this.ws) return;
    this.ws.send(encodeClientAttack(msg));
  }

  public sendRespawn(): void {
    if (!this.isConnected() || !this.ws) return;
    this.ws.send(encodeRespawn());
  }

  public getInterpolatedRemotes(nowMs: number): readonly RemotePlayerView[] {
    this.remoteViewsScratch.length = 0;
    if (!this.hasClockOffset) return this.remoteViewsScratch;

    const renderServerTime = nowMs - this.clockOffsetMs - INTERP_DELAY_MS;

    for (const [id, samples] of this.sampleBuffers) {
      if (id === this.selfId || samples.length === 0) continue;

      const latest = samples[samples.length - 1];
      let x = latest.x;
      let y = latest.y;
      let z = latest.z;
      let vx = latest.vx;
      let vy = latest.vy;
      let vz = latest.vz;
      let yaw = latest.yaw;
      let pitch = latest.pitch;
      let hp = latest.hp;
      let flags = latest.flags;
      let kills = latest.kills;
      let streak = latest.streak;

      if (samples.length === 1 || renderServerTime >= latest.serverTimeMs) {
        // Brief linear extrapolation up to MAX_EXTRAPOLATION_MS
        const extrapMs = Math.max(0, Math.min(MAX_EXTRAPOLATION_MS, renderServerTime - latest.serverTimeMs));
        const dtSec = extrapMs / 1000;
        x = latest.x + latest.vx * dtSec;
        y = latest.y + latest.vy * dtSec;
        z = latest.z + latest.vz * dtSec;
      } else if (renderServerTime <= samples[0].serverTimeMs) {
        const first = samples[0];
        x = first.x;
        y = first.y;
        z = first.z;
        vx = first.vx;
        vy = first.vy;
        vz = first.vz;
        yaw = first.yaw;
        pitch = first.pitch;
        hp = first.hp;
        flags = first.flags;
        kills = first.kills;
        streak = first.streak;
      } else {
        // Find bracketing pair [a, b] where a.t <= renderServerTime <= b.t
        let idx = samples.length - 2;
        while (idx > 0 && samples[idx].serverTimeMs > renderServerTime) {
          idx--;
        }
        const a = samples[idx];
        const b = samples[idx + 1];
        const span = b.serverTimeMs - a.serverTimeMs;
        const alpha = span > 0 ? Math.max(0, Math.min(1, (renderServerTime - a.serverTimeMs) / span)) : 1;

        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dz = b.z - a.z;
        if (dx * dx + dy * dy + dz * dz > TELEPORT_SNAP_DIST_SQ) {
          x = b.x;
          y = b.y;
          z = b.z;
          vx = b.vx;
          vy = b.vy;
          vz = b.vz;
          yaw = b.yaw;
          pitch = b.pitch;
        } else {
          x = a.x + dx * alpha;
          y = a.y + dy * alpha;
          z = a.z + dz * alpha;
          vx = a.vx + (b.vx - a.vx) * alpha;
          vy = a.vy + (b.vy - a.vy) * alpha;
          vz = a.vz + (b.vz - a.vz) * alpha;
          yaw = wrapAngle(a.yaw + shortestAngleDiff(a.yaw, b.yaw) * alpha);
          pitch = a.pitch + (b.pitch - a.pitch) * alpha;
        }
        hp = b.hp;
        flags = b.flags;
        kills = b.kills;
        streak = b.streak;
      }

      const meta = this.roster.get(id);
      const colorIdx = meta ? meta.colorIndex : id % CURSOR_COLORS.length;
      const colorHex = CURSOR_COLORS[colorIdx] ?? CURSOR_COLORS[0];

      this.remoteViewsScratch.push({
        id,
        name: meta ? meta.name : `RUNNER_${id}`,
        colorHex,
        x,
        y,
        z,
        vx,
        vy,
        vz,
        yaw,
        pitch,
        hp,
        flags,
        kills,
        streak,
        isBot: meta ? meta.isBot : false,
        cursorStyle: meta ? meta.cursorStyle : 0,
      });
    }

    return this.remoteViewsScratch;
  }

  public buildLeaderboard(
    localName: string,
    localColorIndex: number,
    localKills: number,
    localStreak: number
  ): LeaderboardEntry[] {
    if (!this.isConnected() || this.roster.size === 0) {
      return [
        {
          id: this.selfId || 1,
          name: localName,
          kills: localKills,
          streak: localStreak,
          colorHex: CURSOR_COLORS[localColorIndex] ?? CURSOR_COLORS[0],
          isBot: false,
          isSelf: true,
        },
      ];
    }

    const entries: LeaderboardEntry[] = [];
    for (const [id, meta] of this.roster) {
      const snap = this.latestActors.get(id);
      const isSelf = id === this.selfId;
      entries.push({
        id,
        name: isSelf ? localName : meta.name,
        kills: snap ? snap.kills : isSelf ? localKills : 0,
        streak: snap ? snap.streak : isSelf ? localStreak : 0,
        colorHex: CURSOR_COLORS[isSelf ? localColorIndex : meta.colorIndex] ?? CURSOR_COLORS[0],
        isBot: meta.isBot,
        isSelf,
      });
    }

    entries.sort((a, b) => {
      if (b.kills !== a.kills) return b.kills - a.kills;
      if (b.streak !== a.streak) return b.streak - a.streak;
      return a.id - b.id;
    });

    return entries.slice(0, 5);
  }

  public dispose(): void {
    this.disposed = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }
    this.setStatus('offline');
  }

  private setStatus(status: ConnectionStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.callbacks.onConnectionChange?.(status);
  }

  private openSocket(): void {
    if (this.disposed) return;
    this.clearTimers();

    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      try {
        this.ws.close();
      } catch {
        // Ignore
      }
      this.ws = null;
    }

    this.setStatus('connecting');
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${window.location.host}/ws`;

    let socket: WebSocket;
    try {
      socket = new WebSocket(url);
    } catch {
      this.setStatus('offline');
      this.scheduleReconnect();
      return;
    }

    socket.binaryType = 'arraybuffer';
    this.ws = socket;

    socket.onopen = () => {
      if (this.ws !== socket || this.disposed) return;
      this.reconnectDelayMs = INITIAL_RECONNECT_MS;
      this.selfId = 0;
      this.hasClockOffset = false;
      this.roster.clear();
      this.sampleBuffers.clear();
      this.latestActors.clear();

      this.setStatus('connected');
      this.pickupStates = [];
      socket.send(encodeJoin(this.playerName, this.localCursorStyle));
      this.sendPing();
      this.pingTimer = window.setInterval(() => this.sendPing(), PING_INTERVAL_MS);
    };

    socket.onmessage = (event: MessageEvent) => {
      if (this.ws !== socket || this.disposed) return;
      if (!(event.data instanceof ArrayBuffer)) return;
      this.handlePacket(new Uint8Array(event.data));
    };

    socket.onclose = () => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearTimers();
      this.selfId = 0;
      this.roster.clear();
      this.sampleBuffers.clear();
      this.latestActors.clear();
      this.setStatus('offline');
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      // onclose will handle cleanup and reconnect scheduling
    };
  }

  private sendPing(): void {
    if (!this.isConnected() || !this.ws) return;
    const nowMs = Math.round(performance.now()) >>> 0;
    this.ws.send(encodePing(nowMs));
  }

  private scheduleReconnect(): void {
    if (this.disposed || this.reconnectTimer !== null) return;
    const jitter = Math.round(Math.random() * 400);
    const delay = Math.min(MAX_RECONNECT_MS, this.reconnectDelayMs + jitter);
    this.reconnectDelayMs = Math.min(MAX_RECONNECT_MS, Math.round(this.reconnectDelayMs * 1.7));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delay);
  }

  private clearTimers(): void {
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private updateClockOffset(serverTimeMs: number, localNowMs: number): void {
    const measuredOffset = localNowMs - serverTimeMs;
    if (!this.hasClockOffset) {
      this.clockOffsetMs = measuredOffset;
      this.hasClockOffset = true;
    } else {
      const diff = measuredOffset - this.clockOffsetMs;
      if (Math.abs(diff) > 1000) {
        // Big jump (e.g., tab slept) -> snap immediately
        this.clockOffsetMs = measuredOffset;
      } else {
        this.clockOffsetMs += diff * 0.1;
      }
    }
  }

  private handlePacket(buf: Uint8Array): void {
    if (buf.byteLength === 0) return;
    const msgType = buf[0];
    const nowMs = performance.now();

    switch (msgType) {
      case MSG_WELCOME: {
        const msg = decodeWelcome(buf);
        if (!msg) return;
        this.selfId = msg.selfId;
        this.assignedColorIndex = msg.colorIndex;
        this.roster.set(msg.selfId, {
          id: msg.selfId,
          name: this.playerName,
          colorIndex: msg.colorIndex,
          isBot: false,
          cursorStyle: this.localCursorStyle,
        });
        this.updateClockOffset(msg.serverTimeMs, nowMs);
        this.callbacks.onWelcome?.(msg);
        break;
      }
      case MSG_SNAPSHOT: {
        const msg = decodeSnapshot(buf);
        if (!msg) return;
        this.updateClockOffset(msg.serverTimeMs, nowMs);

        const seenIds = new Set<number>();
        for (let i = 0; i < msg.actors.length; i++) {
          const a = msg.actors[i];
          seenIds.add(a.id);
          this.latestActors.set(a.id, a);

          if (a.id === this.selfId) continue;

          let samples = this.sampleBuffers.get(a.id);
          if (!samples) {
            samples = [];
            this.sampleBuffers.set(a.id, samples);
          }

          // Ignore out-of-order older packets
          if (samples.length > 0 && msg.serverTimeMs <= samples[samples.length - 1].serverTimeMs) {
            continue;
          }

          samples.push({
            serverTimeMs: msg.serverTimeMs,
            x: a.x,
            y: a.y,
            z: a.z,
            vx: a.vx,
            vy: a.vy,
            vz: a.vz,
            yaw: a.yaw,
            pitch: a.pitch,
            hp: a.hp,
            flags: a.flags,
            kills: a.kills,
            streak: a.streak,
          });
          if (samples.length > MAX_SAMPLES_PER_ACTOR) {
            samples.shift();
          }
        }

        // Prune any stale buffers not present in snapshot and not in roster
        for (const id of this.sampleBuffers.keys()) {
          if (!seenIds.has(id) && !this.roster.has(id)) {
            this.sampleBuffers.delete(id);
            this.latestActors.delete(id);
          }
        }
        break;
      }
      case MSG_ROSTER_ADD: {
        const msg = decodeRosterAdd(buf);
        if (!msg) return;
        if (msg.id === this.selfId) {
          this.assignedColorIndex = msg.colorIndex;
        }
        this.roster.set(msg.id, {
          id: msg.id,
          name: msg.name,
          colorIndex: msg.colorIndex,
          isBot: msg.isBot,
          cursorStyle: msg.cursorStyle ?? 0,
        });
        break;
      }
      case MSG_ROSTER_REMOVE: {
        const id = decodeRosterRemove(buf);
        if (id === null) return;
        this.roster.delete(id);
        this.sampleBuffers.delete(id);
        this.latestActors.delete(id);
        break;
      }
      case MSG_ATTACK_FX: {
        const msg = decodeAttackFx(buf);
        if (!msg) return;
        this.callbacks.onAttackFx?.(msg);
        break;
      }
      case MSG_HIT: {
        const msg = decodeHit(buf);
        if (!msg) return;
        this.callbacks.onHit?.(msg);
        break;
      }
      case MSG_KILL: {
        const msg = decodeKill(buf);
        if (!msg) return;
        this.callbacks.onKill?.(msg);
        break;
      }
      case MSG_BLOCK_UPDATE: {
        const msg = decodeBlockUpdate(buf);
        if (!msg) return;
        this.callbacks.onBlockUpdate?.(msg);
        break;
      }
      case MSG_BLOCKS_BATCH: {
        const updates = decodeBlocksBatch(buf);
        if (!updates) return;
        if (this.callbacks.onBlocksBatch) {
          this.callbacks.onBlocksBatch(updates);
        } else if (this.callbacks.onBlockUpdate) {
          for (let i = 0; i < updates.length; i++) {
            this.callbacks.onBlockUpdate(updates[i]);
          }
        }
        break;
      }
      case MSG_DESTRUCTIBLES_FULL: {
        const msg = decodeDestructiblesFull(buf);
        if (!msg) return;
        this.callbacks.onDestructiblesFull?.(msg);
        break;
      }
      case MSG_PICKUPS_FULL: {
        const msg = decodePickupsFull(buf);
        if (!msg) return;
        this.pickupStates = msg.states.slice();
        this.callbacks.onPickupsFull?.(msg);
        break;
      }
      case MSG_PICKUP_UPDATE: {
        const msg = decodePickupUpdate(buf);
        if (!msg) return;
        while (this.pickupStates.length <= msg.pickupId) {
          this.pickupStates.push(true);
        }
        this.pickupStates[msg.pickupId] = msg.active;
        this.callbacks.onPickupUpdate?.(msg);
        break;
      }
      case MSG_PONG: {
        const msg = decodePong(buf);
        if (!msg) return;
        const rtt = Math.max(0, Math.min(999, Math.round(nowMs - msg.clientTimeMs)));
        this.pingMs = this.pingMs === 0 ? rtt : Math.round(this.pingMs * 0.7 + rtt * 0.3);
        this.callbacks.onPong?.(this.pingMs);
        break;
      }
      default:
        break;
    }
  }
}
