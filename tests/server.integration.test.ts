import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { getArenaData } from '../shared/arena.js';
import { ATTACK_SPECS } from '../shared/combat.js';
import {
  AttackKind,
  CURSOR_COLORS,
  CURSOR_COSMETICS,
  CursorStyleId,
  DESTRUCTIBLE_REGEN_MS,
  FLAG_BOT,
  FLAG_DEAD,
  FLAG_GROUNDED,
  FLAG_WORLD_SLASH,
  FLAG_WS_CHARGING,
  MAX_HP,
  MAX_OVERHEALTH_HP,
  MIN_POPULATED_ACTORS,
  PickupKind,
  RESPAWN_TIME_S,
  SHIELD_BONUS_HP,
  SHIELD_RESPAWN_MS,
  VOID_OUT_OF_BOUNDS_XZ,
  VOID_RESPAWN_TIME_S,
} from '../shared/constants.js';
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
  SNAPSHOT_ENTRY_BYTES,
  SNAPSHOT_HEADER_BYTES,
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
  type BlockUpdateMsg,
  type SnapshotMsg,
} from '../shared/protocol.js';
import { BOT_NAMES } from '../server/bots.js';
import {
  KILL_KIND_AURA,
  KILL_KIND_CHAIN,
  KILL_KIND_VOID,
  PixelSlashServer,
  STATE_RATE_LIMIT,
  type ClientConnection,
  type ClientSink,
} from '../server/gameServer.js';
import { createAppServer, parseRange, resolveStaticPath, type AppServer } from '../server/index.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface HttpResult {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

function httpGet(port: number, path: string, headers: Record<string, string> = {}, method = 'GET'): Promise<HttpResult> {
  return new Promise((resolveReq, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => resolveReq({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

type Decoder<T> = (buf: Uint8Array) => T | null;

class TestClient {
  readonly msgs: Uint8Array[] = [];
  private waiters: (() => void)[] = [];
  selfId = 0;

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data: Buffer) => {
      // Copy into a zero-offset buffer (decodeRosterAdd slices relative to byteOffset).
      this.msgs.push(new Uint8Array(data));
      const w = this.waiters;
      this.waiters = [];
      for (const fn of w) fn();
    });
  }

  static connect(port: number): Promise<TestClient> {
    return new Promise((res, rej) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
      ws.binaryType = 'nodebuffer';
      const client = new TestClient(ws);
      ws.once('open', () => res(client));
      ws.once('error', rej);
    });
  }

  send(buf: Uint8Array): void {
    this.ws.send(buf);
  }

  mark(): number {
    return this.msgs.length;
  }

  all<T>(type: number, decode: Decoder<T>, since = 0): T[] {
    const out: T[] = [];
    for (let i = since; i < this.msgs.length; i++) {
      if (this.msgs[i][0] !== type) continue;
      const v = decode(this.msgs[i]);
      if (v !== null) out.push(v);
    }
    return out;
  }

  waitFor<T>(type: number, decode: Decoder<T>, pred: (v: T) => boolean = () => true, since = 0, timeoutMs = 4000): Promise<T> {
    return new Promise((res, rej) => {
      let idx = since;
      const timer = setTimeout(() => rej(new Error(`timeout waiting for message 0x${type.toString(16)}`)), timeoutMs);
      const check = () => {
        for (; idx < this.msgs.length; idx++) {
          const m = this.msgs[idx];
          if (m[0] !== type) continue;
          const v = decode(m);
          if (v !== null && pred(v)) {
            clearTimeout(timer);
            res(v);
            return;
          }
        }
        this.waiters.push(check);
      };
      check();
    });
  }

  async join(name: string, color = 0): Promise<number> {
    this.send(encodeJoin(name, color));
    const w = await this.waitFor(MSG_WELCOME, decodeWelcome);
    this.selfId = w.selfId;
    return w.selfId;
  }

  welcomeColor(): number {
    return this.all(MSG_WELCOME, decodeWelcome)[0].colorIndex;
  }

  sendState(x: number, y: number, z: number, vx = 0, vy = 0, vz = 0, yaw = 0): void {
    this.send(
      encodeClientState({ clientTimeMs: Date.now() >>> 0, x, y, z, vx, vy, vz, yaw, pitch: 0, flags: FLAG_GROUNDED })
    );
  }

  close(): Promise<void> {
    return new Promise((res) => {
      if (this.ws.readyState === WebSocket.CLOSED) return res();
      this.ws.once('close', () => res());
      this.ws.close();
    });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function collectBlockUpdates(msgs: readonly Uint8Array[], since = 0): BlockUpdateMsg[] {
  const out: BlockUpdateMsg[] = [];
  for (let i = since; i < msgs.length; i++) {
    const m = msgs[i];
    if (m[0] === MSG_BLOCK_UPDATE) {
      const u = decodeBlockUpdate(m);
      if (u) out.push(u);
    } else if (m[0] === MSG_BLOCKS_BATCH) {
      const list = decodeBlocksBatch(m);
      if (list) out.push(...list);
    }
  }
  return out;
}

function waitForBlockUpdate(
  client: TestClient,
  pred: (u: BlockUpdateMsg) => boolean,
  since = 0,
  timeoutMs = 4000
): Promise<BlockUpdateMsg> {
  return new Promise((res, rej) => {
    const timer = setTimeout(() => rej(new Error('timeout waiting for block update')), timeoutMs);
    const scan = () => {
      const updates = collectBlockUpdates(client.msgs, since);
      const match = updates.find(pred);
      if (match) {
        clearTimeout(timer);
        res(match);
        return true;
      }
      return false;
    };
    if (scan()) return;
    const poll = () => {
      if (!scan()) {
        client.waitFor(MSG_PONG, () => null, () => false, client.msgs.length, 50).catch(() => {}).then(() => {
          if (scan()) return;
        });
      }
    };
    const origInterval = setInterval(() => {
      if (scan()) clearInterval(origInterval);
    }, 15);
    setTimeout(() => clearInterval(origInterval), timeoutMs + 50);
    void poll;
  });
}

function actorIn(snap: SnapshotMsg, id: number) {
  return snap.actors.find((a) => a.id === id);
}

/** In-process transport for driving PixelSlashServer without sockets. */
class FakeSink implements ClientSink {
  readyState = 1;
  bufferedAmount = 0;
  readonly messages: Uint8Array[] = [];
  snapshotCount = 0;
  lastSnapshot: Uint8Array | null = null;
  closedWith: { code?: number; reason?: string } | null = null;

  constructor(private readonly keepSnapshots = false) {}

  send(data: Uint8Array, cb?: (err?: Error) => void): void {
    if (data[0] === MSG_SNAPSHOT) {
      this.snapshotCount++;
      this.lastSnapshot = data;
      if (this.keepSnapshots) this.messages.push(new Uint8Array(data));
    } else {
      this.messages.push(new Uint8Array(data));
    }
    cb?.();
  }

  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.closedWith = { code, reason };
  }

  of<T>(type: number, decode: Decoder<T>): T[] {
    const out: T[] = [];
    for (const m of this.messages) {
      if (m[0] !== type) continue;
      const v = decode(m);
      if (v !== null) out.push(v);
    }
    return out;
  }
}

function makeSim(opts: { enableBots?: boolean } = {}) {
  let now = 1000;
  const server = new PixelSlashServer({ autoTick: false, enableBots: opts.enableBots ?? false, clock: () => now });
  const join = (name: string, color = 0, keepSnapshots = false) => {
    const sink = new FakeSink(keepSnapshots);
    const conn = server.connect(sink);
    conn.receive(encodeJoin(name, color));
    const welcome = sink.of(MSG_WELCOME, decodeWelcome)[0];
    return { sink, conn, id: welcome.selfId };
  };
  return {
    server,
    join,
    get now() {
      return now;
    },
    advance(ms: number) {
      now += ms;
    },
    tick() {
      now += 50;
      server.tick(now);
    },
  };
}

function sendState(conn: ClientConnection, x: number, y: number, z: number, vx = 0, vy = 0, vz = 0): void {
  conn.receive(encodeClientState({ clientTimeMs: 0, x, y, z, vx, vy, vz, yaw: 0, pitch: 0, flags: FLAG_GROUNDED }));
}

function sendAttack(
  conn: ClientConnection,
  kind: AttackKind,
  o: [number, number, number],
  d: [number, number, number],
  charge = 0,
  speed = 0
): void {
  conn.receive(
    encodeClientAttack({
      kind,
      charge,
      ox: o[0],
      oy: o[1],
      oz: o[2],
      dx: d[0],
      dy: d[1],
      dz: d[2],
      speed,
      clientTimeMs: 0,
    })
  );
}

// ---------------------------------------------------------------------------
// Static assets for Range tests: prefer the real client/public bgm.
// ---------------------------------------------------------------------------

const realPublic = resolve(__dirname, '../client/public');
let staticDir = realPublic;
let tempDir: string | null = null;
if (!existsSync(join(realPublic, 'audio', 'bgm.mp3'))) {
  tempDir = mkdtempSync(join(tmpdir(), 'pixelslash-static-'));
  mkdirSync(join(tempDir, 'audio'));
  const fake = Buffer.alloc(64 * 1024);
  for (let i = 0; i < fake.length; i++) fake[i] = (i * 31) & 0xff;
  writeFileSync(join(tempDir, 'audio', 'bgm.mp3'), fake);
  staticDir = tempDir;
}
const bgmPath = join(staticDir, 'audio', 'bgm.mp3');

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

describe('http server', () => {
  let app: AppServer;
  let port: number;

  beforeAll(async () => {
    app = createAppServer({ staticDir, enableBots: false });
    const addr: AddressInfo = await app.listen(0, '127.0.0.1');
    port = addr.port;
  });

  afterAll(async () => {
    await app.close();
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it('GET /health returns 200 JSON', async () => {
    const res = await httpGet(port, '/health');
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/application\/json/);
    const body = JSON.parse(res.body.toString('utf8'));
    expect(body.ok).toBe(true);
    expect(body.players).toBe(0);
    expect(body.bots).toBe(0);
    expect(typeof body.tickMs).toBe('number');
    expect(typeof body.uptimeS).toBe('number');
  });

  it('serves Range: bytes=0-511 of /audio/bgm.mp3 as 206 Partial Content', async () => {
    const size = statSync(bgmPath).size;
    const res = await httpGet(port, '/audio/bgm.mp3', { Range: 'bytes=0-511' });
    expect(res.status).toBe(206);
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['content-type']).toBe('audio/mpeg');
    expect(res.headers['content-length']).toBe('512');
    expect(res.headers['content-range']).toBe(`bytes 0-511/${size}`);
    expect(res.body.length).toBe(512);
    expect(res.body.equals(readFileSync(bgmPath).subarray(0, 512))).toBe(true);
  });

  it('supports open-ended and suffix ranges, and 416 for unsatisfiable ones', async () => {
    const file = readFileSync(bgmPath);
    const size = file.length;

    const tail = await httpGet(port, '/audio/bgm.mp3', { Range: `bytes=${size - 100}-` });
    expect(tail.status).toBe(206);
    expect(tail.headers['content-range']).toBe(`bytes ${size - 100}-${size - 1}/${size}`);
    expect(tail.body.equals(file.subarray(size - 100))).toBe(true);

    const suffix = await httpGet(port, '/audio/bgm.mp3', { Range: 'bytes=-256' });
    expect(suffix.status).toBe(206);
    expect(suffix.body.equals(file.subarray(size - 256))).toBe(true);

    const bad = await httpGet(port, '/audio/bgm.mp3', { Range: `bytes=${size + 10}-${size + 20}` });
    expect(bad.status).toBe(416);
    expect(bad.headers['content-range']).toBe(`bytes */${size}`);
  });

  it('HEAD returns headers only (with Content-Length) and full GET streams the file', async () => {
    const size = statSync(bgmPath).size;
    const head = await httpGet(port, '/audio/bgm.mp3', {}, 'HEAD');
    expect(head.status).toBe(200);
    expect(head.headers['content-length']).toBe(String(size));
    expect(head.headers['accept-ranges']).toBe('bytes');
    expect(head.body.length).toBe(0);

    const headRange = await httpGet(port, '/audio/bgm.mp3', { Range: 'bytes=10-19' }, 'HEAD');
    expect(headRange.status).toBe(206);
    expect(headRange.headers['content-length']).toBe('10');
    expect(headRange.body.length).toBe(0);
  });

  it('rejects path traversal and unknown assets', async () => {
    const encoded = await httpGet(port, '/%2e%2e%2f%2e%2e%2fpackage.json');
    expect([400, 404]).toContain(encoded.status);
    expect(encoded.body.toString()).not.toContain('"name"');
    const missing = await httpGet(port, '/audio/nope.mp3');
    expect(missing.status).toBe(404);
    const post = await httpGet(port, '/audio/bgm.mp3', {}, 'POST');
    expect(post.status).toBe(405);
  });

  it('parseRange / resolveStaticPath unit behaviour', () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange('bytes=90-200', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseRange('bytes=0-1,5-6', 100)).toBeNull(); // multi-range -> full entity
    expect(parseRange('items=0-1', 100)).toBeNull();
    const root = resolve('/srv/static');
    expect(resolveStaticPath(root, '/a/b.js')).toBe(join(root, 'a', 'b.js'));
    expect(resolveStaticPath(root, '/../secret')).toBeNull();
    expect(resolveStaticPath(root, '/%2e%2e/secret')).toBeNull();
    expect(resolveStaticPath(root, '/..%5csecret')).toBeNull();
    expect(resolveStaticPath(root, '/bad%zz')).toBeNull();
    expect(resolveStaticPath(root, '/nul%00byte')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// WebSocket gameplay over real sockets
// ---------------------------------------------------------------------------

describe('websocket gameplay (2 real clients)', () => {
  let app: AppServer;
  let port: number;
  let c1: TestClient;
  let c2: TestClient;

  beforeAll(async () => {
    app = createAppServer({ staticDir, enableBots: false });
    port = (await app.listen(0, '127.0.0.1')).port;
  });

  afterAll(async () => {
    await c1?.close();
    await c2?.close();
    await app.close();
  });

  it('joins: WELCOME, DESTRUCTIBLES_FULL, ROSTER_ADD both ways, SNAPSHOT, unique assigned colors', async () => {
    c1 = await TestClient.connect(port);
    const id1 = await c1.join('Alpha', 0);
    expect(id1).toBeGreaterThan(0);
    const welcome = c1.all(MSG_WELCOME, decodeWelcome)[0];
    expect(welcome.tickHz).toBe(20);
    expect(welcome.arenaBlockCount).toBe(getArenaData().destructibles.length);
    expect(welcome.colorIndex).toBeGreaterThanOrEqual(0);
    expect(welcome.colorIndex).toBeLessThan(CURSOR_COLORS.length);
    const full = await c1.waitFor(MSG_DESTRUCTIBLES_FULL, decodeDestructiblesFull);
    expect(full.states).toHaveLength(getArenaData().destructibles.length);
    expect(full.states.every((s, i) => !s.broken && s.hp === getArenaData().destructibles[i].maxHp)).toBe(true);

    const mark1 = c1.mark();
    c2 = await TestClient.connect(port);
    const id2 = await c2.join('Bravo', 0);
    expect(id2).not.toBe(id1);
    const color1 = c1.welcomeColor();
    const color2 = c2.welcomeColor();
    expect(color2).not.toBe(color1);

    const rosterForC2 = await c2.waitFor(MSG_ROSTER_ADD, decodeRosterAdd, (r) => r.id === id1);
    expect(rosterForC2).toEqual({
      id: id1,
      colorIndex: color1,
      isBot: false,
      cursorStyle: 0,
      name: 'Alpha',
    });
    const rosterForC1 = await c1.waitFor(MSG_ROSTER_ADD, decodeRosterAdd, (r) => r.id === id2, mark1);
    expect(rosterForC1).toEqual({
      id: id2,
      colorIndex: color2,
      isBot: false,
      cursorStyle: 0,
      name: 'Bravo',
    });

    const snap = await c2.waitFor(MSG_SNAPSHOT, decodeSnapshot, (s) => s.actors.length === 2);
    expect(actorIn(snap, id1)?.hp).toBe(MAX_HP);
    expect(actorIn(snap, id2)?.hp).toBe(MAX_HP);
    expect(app.game.getStats().players).toBe(2);
    expect(app.game.getStats().bots).toBe(0);
  });

  it('PING -> PONG', async () => {
    c1.send(encodePing(123456));
    const pong = await c1.waitFor(MSG_PONG, decodePong, (p) => p.clientTimeMs === 123456);
    expect(pong.serverTimeMs).toBeGreaterThanOrEqual(0);
  });

  it('client 1 FlashWaves client 2: ATTACK_FX, HIT to both, KILL, then respawn', async () => {
    const id1 = c1.selfId;
    const id2 = c2.selfId;
    app.game.teleportActor(id1, 10, 0, -44);
    app.game.teleportActor(id2, 10, 0, -47);
    c1.sendState(10, 0, -44);
    c2.sendState(10, 0, -47);
    await sleep(60);
    expect(app.game.getActor(id1)?.z).toBeCloseTo(-44, 1);
    expect(app.game.getActor(id2)?.z).toBeCloseTo(-47, 1);

    const m1 = c1.mark();
    const m2 = c2.mark();
    const wave = (t: number) =>
      encodeClientAttack({
        kind: AttackKind.FlashWave,
        charge: 1,
        ox: 10,
        oy: 1.55,
        oz: -44,
        dx: 0,
        dy: -0.2,
        dz: -0.98,
        speed: 0,
        clientTimeMs: t,
      });
    c1.send(wave(1));

    const fx = await c2.waitFor(MSG_ATTACK_FX, decodeAttackFx, (f) => f.attackerId === id1, m2);
    expect(fx.kind).toBe(AttackKind.FlashWave);
    const hitVictim = await c2.waitFor(MSG_HIT, decodeHit, (h) => h.targetId === id2, m2);
    const hitAttacker = await c1.waitFor(MSG_HIT, decodeHit, (h) => h.targetId === id2, m1);
    expect(hitVictim).toEqual(hitAttacker);
    expect(hitVictim.attackerId).toBe(id1);
    expect(hitVictim.damage).toBe(78);
    expect(hitVictim.newHp).toBe(MAX_HP - 78);
    expect(hitVictim.killed).toBe(false);
    expect(hitVictim.kvz).toBeLessThan(-5); // knocked away from the attacker
    expect(hitVictim.kvy).toBeGreaterThan(0);
    // The attacker never gets its own FX echoed back.
    expect(c1.all(MSG_ATTACK_FX, decodeAttackFx, m1).filter((f) => f.attackerId === id1)).toHaveLength(0);

    // Too soon: cooldown rejects (no second HIT)
    c1.send(wave(2));
    await sleep(120);
    expect(c2.all(MSG_HIT, decodeHit, m2)).toHaveLength(1);

    await sleep(ATTACK_SPECS[AttackKind.FlashWave].cooldownMs);
    c1.send(wave(3));
    const kill = await c2.waitFor(MSG_KILL, decodeKill, (k) => k.victimId === id2, m2);
    expect(kill).toEqual({ killerId: id1, victimId: id2, attackKind: AttackKind.FlashWave, killerStreak: 1 });
    await c1.waitFor(MSG_KILL, decodeKill, (k) => k.victimId === id2, m1);
    const lethal = c2.all(MSG_HIT, decodeHit, m2).find((h) => h.killed);
    expect(lethal?.newHp).toBe(0);

    const deadSnap = await c1.waitFor(MSG_SNAPSHOT, decodeSnapshot, (s) => !!actorIn(s, id2) && (actorIn(s, id2)!.flags & FLAG_DEAD) !== 0, m1);
    expect(actorIn(deadSnap, id2)?.hp).toBe(0);
    expect(actorIn(deadSnap, id1)?.kills).toBe(1);
    expect(actorIn(deadSnap, id1)?.streak).toBe(1);

    // Dead players cannot attack
    const mDead = c1.mark();
    c2.send(
      encodeClientAttack({ kind: AttackKind.Slash1, charge: 0, ox: 10, oy: 1.5, oz: -47, dx: 0, dy: 0, dz: 1, speed: 0, clientTimeMs: 0 })
    );
    await sleep(80);
    expect(c1.all(MSG_ATTACK_FX, decodeAttackFx, mDead)).toHaveLength(0);

    // Early respawn request is ignored; after RESPAWN_TIME_S the victim is back at full HP.
    c2.send(encodeRespawn());
    await sleep(100);
    expect(app.game.getActor(id2)?.dead).toBe(true);
    await sleep(RESPAWN_TIME_S * 1000);
    c2.send(encodeRespawn());
    const alive = await c2.waitFor(
      MSG_SNAPSHOT,
      decodeSnapshot,
      (s) => {
        const a = actorIn(s, id2);
        return !!a && (a.flags & FLAG_DEAD) === 0 && a.hp === MAX_HP;
      },
      m2,
      3000
    );
    expect(actorIn(alive, id2)?.streak).toBe(0);
  });

  it('slashing an explosive core breaks it and chain-reacts through nearby cores', async () => {
    const id1 = c1.selfId;
    const arena = getArenaData();
    const coreIds = [0, 9, 12];
    for (const id of coreIds) expect(arena.destructibles[id].kind).toBe('core');

    app.game.teleportActor(id1, 0, 1.6, 3.2);
    c1.sendState(0, 1.6, 3.2);
    await sleep(60);

    const m1 = c1.mark();
    const m2 = c2.mark();
    // Eye at (0, 3.15, 3.2) aiming up at the floating monument core (0, 5, 0).
    const dir = [0, 1.85, -3.2];
    const len = Math.hypot(dir[0], dir[1], dir[2]);
    c1.send(
      encodeClientAttack({
        kind: AttackKind.Slash3,
        charge: 0,
        ox: 0,
        oy: 3.15,
        oz: 3.2,
        dx: dir[0] / len,
        dy: dir[1] / len,
        dz: dir[2] / len,
        speed: 0,
        clientTimeMs: 0,
      })
    );

    for (const id of coreIds) {
      const upd = await waitForBlockUpdate(c2, (u) => u.blockId === id && u.broken, m2);
      expect(upd.hp).toBe(0);
      await waitForBlockUpdate(c1, (u) => u.blockId === id && u.broken, m1);
      expect(app.game.getBlockState(id)?.broken).toBe(true);
    }
    // Core 12 (on the halo) is out of reach of core 0's blast: only the chain via core 9 breaks it.
    const c0 = arena.destructibles[0];
    const c12 = arena.destructibles[12];
    expect(Math.max(0, Math.abs(c0.y - c12.y) - c12.hy)).toBeGreaterThan(6.5);
    // Collateral: the glass ring around the core shatters too.
    const glass = collectBlockUpdates(c2.msgs, m2).filter((u) => arena.destructibles[u.blockId].kind === 'glass' && u.broken);
    expect(glass.length).toBeGreaterThanOrEqual(1);

    // A late joiner sees the broken state in DESTRUCTIBLES_FULL.
    const c3 = await TestClient.connect(port);
    await c3.join('Charlie');
    const full = await c3.waitFor(MSG_DESTRUCTIBLES_FULL, decodeDestructiblesFull);
    for (const id of coreIds) expect(full.states[id].broken).toBe(true);
    const m1b = c1.mark();
    await c3.close();
    const removed = await c1.waitFor(MSG_ROSTER_REMOVE, decodeRosterRemove, (id) => id === c3.selfId, m1b);
    expect(removed).toBe(c3.selfId);
  });
});

// ---------------------------------------------------------------------------
// Server logic with an injected clock (no sockets)
// ---------------------------------------------------------------------------

describe('PixelSlashServer: validation, destructibles & bots', () => {
  it('regenerates broken blocks after DESTRUCTIBLE_REGEN_MS (queue-driven, no timers)', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const crate = getArenaData().destructibles.find((d) => d.kind === 'crate' && d.y < 1.5)!;
    sim.server.teleportActor(a.id, crate.x + 2.5, 0, crate.z);
    sendState(a.conn, crate.x + 2.5, 0, crate.z);
    sendAttack(a.conn, AttackKind.Slash3, [crate.x + 2.5, 1.5, crate.z], [-1, 0, 0]);
    // 45 block damage vs 40 hp crate
    expect(sim.server.getBlockState(crate.id)?.broken).toBe(true);
    const brokenMsg = collectBlockUpdates(a.sink.messages).find((u) => u.blockId === crate.id && u.broken);
    expect(brokenMsg?.broken).toBe(true);

    sim.advance(DESTRUCTIBLE_REGEN_MS - 100);
    sim.tick();
    expect(sim.server.getBlockState(crate.id)?.broken).toBe(true);
    sim.advance(200);
    sim.tick();
    expect(sim.server.getBlockState(crate.id)).toMatchObject({ broken: false, hp: crate.maxHp });
    const updates = collectBlockUpdates(a.sink.messages).filter((u) => u.blockId === crate.id);
    expect(updates.at(-1)).toEqual({ blockId: crate.id, hp: crate.maxHp, broken: false, regenPct: 1 });
  });

  it('core explosions damage nearby players (not the trigger) and credit kills', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const b = sim.join('B');
    const core = getArenaData().destructibles.find((d) => d.kind === 'core' && d.y < 2)!;
    expect(core.kind).toBe('core');
    sim.server.teleportActor(a.id, core.x + 3, 0, core.z);
    sim.server.teleportActor(b.id, core.x - 1.5, 0, core.z);
    sendState(a.conn, core.x + 3, 0, core.z);
    sendState(b.conn, core.x - 1.5, 0, core.z);
    sendAttack(a.conn, AttackKind.Slash3, [core.x + 3, 1.5, core.z], [-1, -0.1, 0]);
    expect(sim.server.getBlockState(core.id)?.broken).toBe(true);
    const bHits = b.sink.of(MSG_HIT, decodeHit).filter((h) => h.targetId === b.id);
    expect(bHits.length).toBeGreaterThanOrEqual(1);
    expect(bHits.some((h) => h.attackerId === a.id && h.attackKind === 200)).toBe(true);
    expect(sim.server.getActor(a.id)?.hp).toBe(MAX_HP);
    expect(sim.server.getActor(b.id)?.hp).toBeLessThan(MAX_HP);
  });

  it('rate-limits MSG_STATE with a sliding 1s window', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const spawn = sim.server.getActor(a.id)!;
    for (let i = 0; i < 100; i++) sendState(a.conn, spawn.x + i * 0.001, spawn.y, spawn.z);
    expect(a.conn.droppedStates).toBe(100 - STATE_RATE_LIMIT);
    sim.advance(1001);
    sendState(a.conn, spawn.x + 0.5, spawn.y, spawn.z);
    expect(sim.server.getActor(a.id)?.x).toBeCloseTo(spawn.x + 0.5, 1);
  });

  it('accepts legit max-speed movement but clamps teleports and NaN-free bounds', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const s = sim.server.getActor(a.id)!;
    sendState(a.conn, s.x, s.y, s.z); // sync
    // 58 m/s dash-slide-wallkick for 50ms = 2.9m: must be accepted exactly.
    sim.advance(50);
    sendState(a.conn, s.x + 2.9, s.y + 0.6, s.z, 58, 11.8, 0);
    expect(sim.server.getActor(a.id)?.x).toBeCloseTo(s.x + 2.9, 1);
    expect(a.conn.clampedStates).toBe(0);
    // Jump pad launch: 22 m/s up for 50ms.
    sim.advance(50);
    sendState(a.conn, s.x + 4, s.y + 1.7, s.z, 20, 22, 0);
    expect(a.conn.clampedStates).toBe(0);
    // Teleport across the map in 50ms: clamped to the envelope.
    sim.advance(50);
    const before = sim.server.getActor(a.id)!;
    sendState(a.conn, before.x - 80, before.y, before.z);
    const after = sim.server.getActor(a.id)!;
    expect(a.conn.clampedStates).toBe(1);
    expect(Math.abs(after.x - before.x)).toBeLessThan(10);
  });

  it('void falls kill the player (suicide) or credit the last attacker', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const b = sim.join('B');
    // B falls alone
    const sb = sim.server.getActor(b.id)!;
    sendState(b.conn, sb.x, sb.y, sb.z);
    sim.advance(400);
    sendState(b.conn, sb.x, -19, sb.z, 0, -30, 0);
    let kill = a.sink.of(MSG_KILL, decodeKill).at(-1)!;
    expect(kill).toEqual({ killerId: b.id, victimId: b.id, attackKind: KILL_KIND_VOID, killerStreak: 0 });
    expect(sim.server.getActor(b.id)?.dead).toBe(true);

    // Respawn B, have A knock B, then B falls -> A gets the kill.
    sim.advance(RESPAWN_TIME_S * 1000 + 10);
    sim.tick();
    expect(sim.server.getActor(b.id)?.dead).toBe(false);
    sim.server.teleportActor(a.id, 10, 0, -44);
    sim.server.teleportActor(b.id, 10, 0, -46);
    sendState(a.conn, 10, 0, -44);
    sendState(b.conn, 10, 0, -46);
    sendAttack(a.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(b.id)?.hp).toBe(MAX_HP - 24);
    sim.advance(300);
    sendState(b.conn, 10, -19, -50, 0, -30, 0);
    kill = a.sink.of(MSG_KILL, decodeKill).at(-1)!;
    expect(kill).toEqual({ killerId: a.id, victimId: b.id, attackKind: AttackKind.Slash1, killerStreak: 1 });
    expect(sim.server.getActor(a.id)?.kills).toBe(1);
  });

  it('enforces per-kind cooldowns with ~40ms jitter tolerance and rejects invalid kinds', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const b = sim.join('B');
    sim.server.teleportActor(a.id, 10, 0, -44);
    sim.server.teleportActor(b.id, 10, 0, -46);
    sendState(a.conn, 10, 0, -44);
    sendState(b.conn, 10, 0, -46);
    const fxCount = () => b.sink.of(MSG_ATTACK_FX, decodeAttackFx).length;
    sendAttack(a.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(fxCount()).toBe(1);
    sim.advance(ATTACK_SPECS[AttackKind.Slash1].cooldownMs - 60);
    sendAttack(a.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(fxCount()).toBe(1); // too early
    sim.advance(25); // now cooldown - 35ms: inside jitter tolerance
    sendAttack(a.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(fxCount()).toBe(2);
    // A different kind has its own cooldown
    sendAttack(a.conn, AttackKind.Slash2, [10, 1.5, -44], [0, 0, -1]);
    expect(fxCount()).toBe(3);
    // Invalid kind
    sim.advance(5000);
    sendAttack(a.conn, 42 as AttackKind, [10, 1.5, -44], [0, 0, -1]);
    expect(fxCount()).toBe(3);
  });

  it('clamps spoofed attack origins and blocks hits through walls', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const b = sim.join('B');
    sim.server.teleportActor(a.id, 10, 0, -44);
    sim.server.teleportActor(b.id, -30, 0, 30);
    sendState(a.conn, 10, 0, -44);
    sendState(b.conn, -30, 0, 30);
    // Claims to swing right next to B from across the map
    sendAttack(a.conn, AttackKind.Slash3, [-30, 1.5, 31], [0, 0, -1]);
    expect(sim.server.getActor(b.id)?.hp).toBe(MAX_HP);

    // Wallrun billboard x in [-21.5, -20.1], z in [-28, -12]: A on +X side, B on -X side.
    sim.advance(1000);
    sim.server.teleportActor(a.id, -19.2, 0, -16);
    sim.server.teleportActor(b.id, -22.6, 0, -16);
    sendState(a.conn, -19.2, 0, -16);
    sendState(b.conn, -22.6, 0, -16);
    sendAttack(a.conn, AttackKind.Slash3, [-19.2, 1.5, -16], [-1, 0, 0]);
    expect(sim.server.getActor(b.id)?.hp).toBe(MAX_HP);
  });

  it('lag-tolerant hits use the target position history (<=100ms)', () => {
    const sim = makeSim();
    const a = sim.join('A');
    const b = sim.join('B');
    sim.server.teleportActor(a.id, 10, 0, -44);
    sim.server.teleportActor(b.id, 10, 0, -47);
    sendState(a.conn, 10, 0, -44);
    sendState(b.conn, 10, 0, -47);
    sim.tick(); // record history with B in range
    sim.advance(10);
    sendState(b.conn, 14, 0, -48); // B dashed out of the cone
    sendAttack(a.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(b.id)?.hp).toBe(MAX_HP - 24);

    // Old history (>100ms) does not count.
    sim.advance(400);
    sim.tick();
    sim.tick();
    sim.tick();
    sendAttack(a.conn, AttackKind.Slash2, [10, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(b.id)?.hp).toBe(MAX_HP - 24);
  });

  it('closes connections that send garbage joins and ignores pre-join gameplay messages', () => {
    const sim = makeSim();
    const sink = new FakeSink();
    const conn = sim.server.connect(sink);
    sendState(conn, 0, 0, 0);
    expect(sim.server.getStats().players).toBe(0);
    conn.receive(new Uint8Array([0x01, 0xff])); // truncated JOIN
    expect(sink.closedWith?.code).toBe(1008);
  });

  it('decodes JOIN from a pooled Buffer with a non-zero byteOffset', () => {
    const sim = makeSim();
    const sink = new FakeSink();
    const conn = sim.server.connect(sink);
    const join = encodeJoin('Offset', 4);
    const pool = Buffer.alloc(join.length + 37);
    pool.set(join, 37);
    conn.receive(pool.subarray(37));
    const id = sink.of(MSG_WELCOME, decodeWelcome)[0].selfId;
    expect(sim.server.getActor(id)?.name).toBe('Offset');
  });

  it('defaults to zero bots, assigns unique colors until all colors are used, and keeps color on rename', () => {
    const defServer = new PixelSlashServer({ autoTick: false });
    expect(defServer.enableBots).toBe(false);
    expect(defServer.getStats().bots).toBe(0);

    const sim = makeSim();
    const joined = Array.from({ length: CURSOR_COLORS.length }, (_, i) => sim.join(`P${i}`, 0));
    const colors = joined.map((j) => j.sink.of(MSG_WELCOME, decodeWelcome)[0].colorIndex);
    expect(new Set(colors).size).toBe(CURSOR_COLORS.length);

    // 9th player wraps smoothly to a valid color index
    const extra = sim.join('P_extra', 0);
    const extraColor = extra.sink.of(MSG_WELCOME, decodeWelcome)[0].colorIndex;
    expect(extraColor).toBeGreaterThanOrEqual(0);
    expect(extraColor).toBeLessThan(CURSOR_COLORS.length);

    // Renaming via MSG_JOIN keeps assigned color and updates others
    joined[0].conn.receive(encodeJoin('RenamedAlpha', 7));
    expect(sim.server.getActor(joined[0].id)?.name).toBe('RenamedAlpha');
    expect(sim.server.getActor(joined[0].id)?.colorIndex).toBe(colors[0]);
  });

  it('killstreak bonuses heal killer, boost damage, reduce cooldowns, and use 5s PvP vs 1.8s void respawn', () => {
    const sim = makeSim();
    const killer = sim.join('Killer');
    const victim = sim.join('Victim');

    // Give killer 3 kills (BLAZING tier: +22% dmg, 0.85x cd, +35 heal)
    for (let k = 0; k < 3; k++) {
      sim.server.teleportActor(killer.id, 10, 0, -44);
      sim.server.teleportActor(victim.id, 10, 0, -46);
      sendState(killer.conn, 10, 0, -44);
      sendState(victim.conn, 10, 0, -46);
      sendAttack(killer.conn, AttackKind.FlashSlam, [10, 0.5, -45], [0, 0, -1], 1);
      sim.advance(ATTACK_SPECS[AttackKind.FlashWave].cooldownMs + 50);
      sendAttack(killer.conn, AttackKind.FlashWave, [10, 1.5, -44], [0, 0, -1], 1);
      expect(sim.server.getActor(victim.id)?.dead).toBe(true);

      // PvP kill requires RESPAWN_TIME_S (5.0s) for killcam, not 1.8s
      sim.advance(VOID_RESPAWN_TIME_S * 1000 + 50);
      sim.tick();
      expect(sim.server.getActor(victim.id)?.dead).toBe(true);

      sim.advance((RESPAWN_TIME_S - VOID_RESPAWN_TIME_S) * 1000 + 50);
      sim.tick();
      expect(sim.server.getActor(victim.id)?.dead).toBe(false);
    }

    expect(sim.server.getActor(killer.id)?.streak).toBe(3);

    // Damage victim with victim hitting killer once first so we also test kill heal next
    sim.server.teleportActor(killer.id, 10, 0, -44);
    sim.server.teleportActor(victim.id, 10, 0, -46);
    sendState(killer.conn, 10, 0, -44);
    sendState(victim.conn, 10, 0, -46);
    sendAttack(victim.conn, AttackKind.Slash1, [10, 1.5, -46], [0, 0, 1]);
    expect(sim.server.getActor(killer.id)?.hp).toBe(MAX_HP - 24);

    // Killer (streak 3) Slash1 deals round(24 * 1.22) = 29 instead of 24!
    sendAttack(killer.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(victim.id)?.hp).toBe(MAX_HP - 29);

    // Reduced cooldown: 210 * 0.85 = 178.5ms (-40ms jitter = 138.5ms); 150ms passes!
    sim.advance(155);
    sendAttack(killer.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(victim.id)?.hp).toBe(MAX_HP - 58);

    // Finish off victim -> killer gets healed on streak 4 (BLAZING heals +35)
    sim.advance(ATTACK_SPECS[AttackKind.FlashWave].cooldownMs);
    sendAttack(killer.conn, AttackKind.FlashWave, [10, 1.5, -44], [0, 0, -1], 1);
    expect(sim.server.getActor(victim.id)?.dead).toBe(true);
    expect(sim.server.getActor(killer.id)?.hp).toBe(MAX_HP);
  });

  it('enforces all 6 cursor kits authoritatively on the server', () => {
    const sim = makeSim();

    // 1. Mecha Overlord: spawns with 125 HP, -10% LMB (22), +10% RMB
    const mecha = sim.join('Mecha', CursorStyleId.Robot);
    const dummy = sim.join('Dummy', CursorStyleId.Classic);
    expect(sim.server.getActor(mecha.id)?.hp).toBe(MAX_HP + 25);
    expect(sim.server.getActor(dummy.id)?.hp).toBe(MAX_HP);

    sim.server.teleportActor(mecha.id, 10, 0, -44);
    sim.server.teleportActor(dummy.id, 10, 0, -46);
    sendState(mecha.conn, 10, 0, -44);
    sendState(dummy.conn, 10, 0, -46);
    sendAttack(mecha.conn, AttackKind.Slash1, [10, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(dummy.id)?.hp).toBe(MAX_HP - Math.round(24 * 0.9));

    sim.advance(ATTACK_SPECS[AttackKind.FlashWave].cooldownMs + 50);
    const hpBeforeWave = sim.server.getActor(dummy.id)!.hp;
    sendAttack(mecha.conn, AttackKind.FlashWave, [10, 1.5, -44], [0, 0, -1], 0);
    expect(sim.server.getActor(dummy.id)?.hp).toBe(hpBeforeWave - Math.round(14 * 1.1));

    // 2. Solar Inferno: +15% LMB (28) + 5 DPS passive fire aura within 6.5m
    const solar = sim.join('Solar', CursorStyleId.Flame);
    const target2 = sim.join('BurnTarget', CursorStyleId.Classic);
    sim.server.teleportActor(solar.id, -10, 0, -44);
    sim.server.teleportActor(target2.id, -10, 0, -47);
    sendState(solar.conn, -10, 0, -44);
    sendState(target2.conn, -10, 0, -47);

    sendAttack(solar.conn, AttackKind.Slash1, [-10, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(target2.id)?.hp).toBe(MAX_HP - Math.round(24 * 1.15));

    const hpBeforeAura = sim.server.getActor(target2.id)!.hp;
    sim.advance(1050);
    sim.tick();
    expect(sim.server.getActor(target2.id)?.hp).toBe(hpBeforeAura - 5);
    const auraHit = target2.sink.of(MSG_HIT, decodeHit).at(-1)!;
    expect(auraHit.attackKind).toBe(KILL_KIND_AURA);
    expect(auraHit.damage).toBe(5);

    // 3. Prism Hyper-Laser: LMB & FlashWave rejected, LaserBeam hits continuously at 10 Hz
    const laser = sim.join('Laser', CursorStyleId.Laser);
    const target3 = sim.join('LaserTarget', CursorStyleId.Classic);
    sim.server.teleportActor(laser.id, 28, 0, -44);
    sim.server.teleportActor(target3.id, 28, 0, -47);
    sendState(laser.conn, 28, 0, -44);
    sendState(target3.conn, 28, 0, -47);

    sendAttack(laser.conn, AttackKind.Slash1, [28, 1.5, -44], [0, 0, -1]);
    sendAttack(laser.conn, AttackKind.FlashWave, [28, 1.5, -44], [0, 0, -1], 1);
    expect(sim.server.getActor(target3.id)?.hp).toBe(MAX_HP);

    sendAttack(laser.conn, AttackKind.LaserBeam, [28, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(target3.id)?.hp).toBe(MAX_HP - 4);
    sim.advance(105);
    sendAttack(laser.conn, AttackKind.LaserBeam, [28, 1.5, -44], [0, 0, -1]);
    expect(sim.server.getActor(target3.id)?.hp).toBe(MAX_HP - 8);

    // Classic cannot spoof LaserBeam
    sendAttack(dummy.conn, AttackKind.LaserBeam, [10, 1.5, -46], [0, 0, 1]);
    expect(sim.server.getActor(mecha.id)?.hp).toBe(MAX_HP + 25);

    // 4. Thunder Volt: -10% direct dmg + 35% chain lightning to nearby enemy within 9m (outside melee reach)
    const volt = sim.join('Volt', CursorStyleId.Electric);
    const v1 = sim.join('VoltPrimary', CursorStyleId.Classic);
    const v2 = sim.join('VoltChained', CursorStyleId.Classic);
    sim.server.teleportActor(volt.id, 0, 0, 44);
    sim.server.teleportActor(v1.id, 0, 0, 41);
    sim.server.teleportActor(v2.id, 6, 0, 41);
    sendState(volt.conn, 0, 0, 44);
    sendState(v1.conn, 0, 0, 41);
    sendState(v2.conn, 6, 0, 41);
    sendAttack(volt.conn, AttackKind.Slash1, [0, 1.5, 44], [0, 0, -1]);
    const directVoltDmg = Math.round(24 * 0.9);
    expect(sim.server.getActor(v1.id)?.hp).toBe(MAX_HP - directVoltDmg);
    expect(sim.server.getActor(v2.id)?.hp).toBe(MAX_HP - Math.round(directVoltDmg * 0.35));
    expect(v2.sink.of(MSG_HIT, decodeHit).at(-1)?.attackKind).toBe(KILL_KIND_CHAIN);

    // 5. Ronin Katana: rejects FlashWave, +25% LMB dmg (30), +25% reach (hits at 6.1m > standard 5.35m), rapid dual-slash cadence
    const ronin = sim.join('Ronin', CursorStyleId.Katana);
    const rTarget = sim.join('RoninTarget', CursorStyleId.Classic);
    sim.server.teleportActor(ronin.id, -28, 0, 44);
    sim.server.teleportActor(rTarget.id, -28, 0, 37.9); // 6.1m away (beyond Classic Slash1 4.8+0.55=5.35m, inside Katana 6.0+0.55=6.55m)
    sendState(ronin.conn, -28, 0, 44);
    sendState(rTarget.conn, -28, 0, 37.9);

    sendAttack(ronin.conn, AttackKind.FlashWave, [-28, 1.5, 44], [0, 0, -1], 1);
    expect(sim.server.getActor(rTarget.id)?.hp).toBe(MAX_HP);

    sendAttack(ronin.conn, AttackKind.Slash1, [-28, 1.5, 44], [0, 0, -1]);
    expect(sim.server.getActor(rTarget.id)?.hp).toBe(MAX_HP - 30);

    // Stackable dual-hand cadence (Slash2 immediately after Slash1, then Slash1 again after 120ms)
    sendAttack(ronin.conn, AttackKind.Slash2, [-28, 1.5, 44], [0, 0, -1]);
    expect(sim.server.getActor(rTarget.id)?.hp).toBe(MAX_HP - 30 - Math.round(26 * 1.25));
    sim.advance(120);
    sendAttack(ronin.conn, AttackKind.Slash1, [-28, 1.5, 44], [0, 0, -1]);
    expect(sim.server.getActor(rTarget.id)?.hp).toBe(MAX_HP - 30 - Math.round(26 * 1.25) - 30);
  });

  it('Shield orb grants +150 overhealth (up to MAX_OVERHEALTH_HP), respawns, and is preserved on kill', () => {
    const sim = makeSim();
    const shieldPickup = getArenaData().pickups.find((p) => p.kind === PickupKind.Shield)!;
    expect(shieldPickup).toBeDefined();

    const p1 = sim.join('ShieldOne', 0, true);
    const p2 = sim.join('TargetTwo', 0, true);

    const initialPickups = p1.sink.of(MSG_PICKUPS_FULL, decodePickupsFull)[0];
    expect(initialPickups).toBeDefined();
    expect(initialPickups.states).toHaveLength(getArenaData().pickups.length);
    expect(initialPickups.states.every(Boolean)).toBe(true);

    // Move p1 onto shield pickup
    sim.server.teleportActor(p1.id, shieldPickup.x, shieldPickup.y - 0.5, shieldPickup.z);
    sendState(p1.conn, shieldPickup.x, shieldPickup.y - 0.5, shieldPickup.z);
    sim.tick();

    expect(sim.server.getActor(p1.id)?.hp).toBe(MAX_OVERHEALTH_HP);
    const updates = p1.sink.of(MSG_PICKUP_UPDATE, decodePickupUpdate);
    expect(updates.some((u) => u.pickupId === shieldPickup.id && u.active === false)).toBe(true);
    const snap = decodeSnapshot(p1.sink.lastSnapshot!)!;
    expect(actorIn(snap, p1.id)?.hp).toBe(MAX_OVERHEALTH_HP);

    // Move both to open floor; p2 hits p1 once (250 - 24 = 226), then p1 kills p2 -> 226 stays preserved (> MAX_HP)
    sim.server.teleportActor(p1.id, 10, 0, -44);
    sim.server.teleportActor(p2.id, 10, 0, -46);
    sendState(p1.conn, 10, 0, -44);
    sendState(p2.conn, 10, 0, -46);
    sendAttack(p2.conn, AttackKind.Slash1, [10, 1.5, -46], [0, 0, 1]);
    expect(sim.server.getActor(p1.id)?.hp).toBe(MAX_HP + SHIELD_BONUS_HP - 24);

    sendAttack(p1.conn, AttackKind.FlashSlam, [10, 0.5, -45], [0, 0, -1], 1);
    sim.advance(ATTACK_SPECS[AttackKind.FlashWave].cooldownMs + 50);
    sendAttack(p1.conn, AttackKind.FlashWave, [10, 1.5, -44], [0, 0, -1], 1);
    expect(sim.server.getActor(p2.id)?.dead).toBe(true);
    expect(sim.server.getActor(p1.id)?.hp).toBe(MAX_HP + SHIELD_BONUS_HP - 24);

    // Shield pickup respawns after SHIELD_RESPAWN_MS
    sim.advance(SHIELD_RESPAWN_MS + 100);
    sim.tick();
    const afterRespawn = p1.sink.of(MSG_PICKUP_UPDATE, decodePickupUpdate);
    expect(afterRespawn.some((u) => u.pickupId === shieldPickup.id && u.active === true)).toBe(true);
  });

  it('World Slash orb grants FLAG_WORLD_SLASH, mirrors charging, and wall-piercing cleaves shielded targets', () => {
    const sim = makeSim();
    const wsPickup = getArenaData().pickups.find((p) => p.kind === PickupKind.WorldSlash)!;
    const shieldPickup = getArenaData().pickups.find((p) => p.kind === PickupKind.Shield)!;
    expect(wsPickup).toBeDefined();

    const attacker = sim.join('Vergil', 0, true);
    const shielded = sim.join('Tank', 0, true);

    // Un-orbed World Slash must be rejected by server
    sim.server.teleportActor(attacker.id, -20, 0, 0);
    sim.server.teleportActor(shielded.id, 20, 0, 0);
    sendState(attacker.conn, -20, 0, 0);
    sendState(shielded.conn, 20, 0, 0);
    sendAttack(attacker.conn, AttackKind.WorldSlash, [-20, 1.5, 0], [1, 0, 0], 1);
    expect(sim.server.getActor(shielded.id)?.hp).toBe(MAX_HP);

    // Shielded picks up Shield (+150 = 250 HP)
    sim.server.teleportActor(shielded.id, shieldPickup.x, shieldPickup.y - 0.5, shieldPickup.z);
    sendState(shielded.conn, shieldPickup.x, shieldPickup.y - 0.5, shieldPickup.z);
    sim.tick();
    expect(sim.server.getActor(shielded.id)?.hp).toBe(MAX_OVERHEALTH_HP);

    // Attacker picks up World Slash orb
    sim.server.teleportActor(attacker.id, wsPickup.x, wsPickup.y - 0.5, wsPickup.z);
    sendState(attacker.conn, wsPickup.x, wsPickup.y - 0.5, wsPickup.z);
    sim.tick();
    expect(sim.server.getActor(attacker.id)?.hasWorldSlash).toBe(true);
    let snap = decodeSnapshot(attacker.sink.lastSnapshot!)!;
    expect((actorIn(snap, attacker.id)!.flags & FLAG_WORLD_SLASH) !== 0).toBe(true);

    // Position across the central monolith wall: (-28, 0, 0) vs (28, 0, 0), and verify FLAG_WS_CHARGING
    sim.server.teleportActor(attacker.id, -28, 0, 0);
    sim.server.teleportActor(shielded.id, 28, 0, 0);
    attacker.conn.receive(
      encodeClientState({
        clientTimeMs: sim.now,
        x: -28,
        y: 0,
        z: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        yaw: 0,
        pitch: 0,
        flags: FLAG_GROUNDED | FLAG_WS_CHARGING,
      })
    );
    sendState(shielded.conn, 28, 0, 0);
    sim.tick();
    snap = decodeSnapshot(shielded.sink.lastSnapshot!)!;
    expect((actorIn(snap, attacker.id)!.flags & FLAG_WS_CHARGING) !== 0).toBe(true);

    // Unleash World Slash right through central walls -> one-shots 250 HP shielded victim & consumes orb
    sendAttack(attacker.conn, AttackKind.WorldSlash, [-28, 1.5, 0], [1, 0, 0], 1);
    expect(sim.server.getActor(shielded.id)?.dead).toBe(true);
    expect(sim.server.getActor(shielded.id)?.hp).toBe(0);
    expect(sim.server.getActor(attacker.id)?.hasWorldSlash).toBe(false);
    expect(attacker.sink.of(MSG_KILL, decodeKill).some((k) => k.attackKind === AttackKind.WorldSlash)).toBe(true);
    expect(shielded.sink.of(MSG_ATTACK_FX, decodeAttackFx).some((fx) => fx.kind === AttackKind.WorldSlash)).toBe(true);
  });

  it('kills players going far out-of-bounds and respawns them safely at arena center without death looping', () => {
    const sim = makeSim();
    const runner = sim.join('VoidRunner');
    const viewer = sim.join('Watcher');

    // Fly legally outward beyond horizontal bounds
    sim.server.teleportActor(runner.id, 72, 4, 0);
    sendState(runner.conn, 72, 4, 0);
    sim.advance(200);
    sendState(runner.conn, VOID_OUT_OF_BOUNDS_XZ + 8, 4, 0, 30, 0, 0);

    const deadActor = sim.server.getActor(runner.id)!;
    expect(deadActor.dead).toBe(true);
    const voidKills = viewer.sink.of(MSG_KILL, decodeKill).filter((k) => k.victimId === runner.id && k.attackKind === 255);
    expect(voidKills.length).toBe(1);

    // Advance past void respawn timer -> respawns cleanly on central dais
    sim.advance(VOID_RESPAWN_TIME_S * 1000 + 150);
    sim.tick();
    const respawned = sim.server.getActor(runner.id)!;
    expect(respawned.dead).toBe(false);
    expect(Math.hypot(respawned.x, respawned.z)).toBeLessThanOrEqual(10);
    expect(respawned.y).toBeGreaterThanOrEqual(1.5);

    // Stale pre-respawn OOB state packet must be rejected by syncPending and not re-kill
    sendState(runner.conn, VOID_OUT_OF_BOUNDS_XZ + 40, -25, 0);
    const afterStale = sim.server.getActor(runner.id)!;
    expect(afterStale.dead).toBe(false);
    expect(Math.hypot(afterStale.x, afterStale.z)).toBeLessThanOrEqual(10);
  });

  it('syncs and live-updates cursorStyle in MSG_ROSTER_ADD', () => {
    const sim = makeSim();
    const styleId = CURSOR_COSMETICS[CURSOR_COSMETICS.length - 1].id;

    const sinkA = new FakeSink();
    const connA = sim.server.connect(sinkA);
    connA.receive(encodeJoin('StyledA', styleId));
    const idA = sinkA.of(MSG_WELCOME, decodeWelcome)[0].selfId;

    const sinkB = new FakeSink();
    const connB = sim.server.connect(sinkB);
    connB.receive(encodeJoin('StyledB', 1));

    const seenInitial = sinkB.of(MSG_ROSTER_ADD, decodeRosterAdd).find((r) => r.id === idA);
    expect(seenInitial?.cursorStyle).toBe(styleId);

    // Live style & name update via MSG_JOIN
    const nextStyle = 2;
    connA.receive(encodeJoin('KatanaMain', nextStyle));
    const updates = sinkB.of(MSG_ROSTER_ADD, decodeRosterAdd).filter((r) => r.id === idA);
    const latest = updates[updates.length - 1];
    expect(latest.name).toBe('KatanaMain');
    expect(latest.cursorStyle).toBe(nextStyle);
    expect(sim.server.getActor(idA)?.cursorStyle).toBe(nextStyle);
  });

  it('progressively carves voxel walls: M1 chips, charged RMB shatters, World Slash obliterates in MSG_BLOCKS_BATCH', () => {
    const sim = makeSim();
    const attacker = sim.join('Carver');
    const viewer = sim.join('Viewer');

    // Pick a ground-row inner voxel wall at x = -20.8, y = 0.7, z ~ -19.6
    const wallCube = getArenaData().destructibles.find(
      (d) => d.kind === 'wall' && d.y < 1.5 && d.x < -19 && d.x > -22 && d.z < -15
    )!;
    expect(wallCube).toBeDefined();

    // Stand 2.5m east of the cube facing -X
    sim.server.teleportActor(attacker.id, wallCube.x + 2.5, 0, wallCube.z);
    sendState(attacker.conn, wallCube.x + 2.5, 0, wallCube.z);

    // M1 Slash1 deals small damage (22 vs 55 maxHp) -> chips cube without breaking it
    sendAttack(attacker.conn, AttackKind.Slash1, [wallCube.x + 2.5, 1.4, wallCube.z], [-1, 0, 0]);
    const afterM1 = sim.server.getBlockState(wallCube.id)!;
    expect(afterM1.broken).toBe(false);
    expect(afterM1.hp).toBeLessThan(wallCube.maxHp);
    expect(afterM1.hp).toBeGreaterThan(0);

    // Charged RMB FlashWave (charge = 1 -> ~114 block dmg) shatters wall cubes in 1 hit & emits MSG_BLOCKS_BATCH
    sim.advance(ATTACK_SPECS[AttackKind.FlashWave].cooldownMs + 50);
    sendAttack(attacker.conn, AttackKind.FlashWave, [wallCube.x + 2.5, 1.4, wallCube.z], [-1, 0, 0], 1);
    expect(sim.server.getBlockState(wallCube.id)?.broken).toBe(true);
    expect(viewer.sink.of(MSG_BLOCKS_BATCH, decodeBlocksBatch).length).toBeGreaterThanOrEqual(1);

    // World Slash clears a huge corridor of voxel cubes in a single MSG_BLOCKS_BATCH packet
    const wsPickup = getArenaData().pickups.find((p) => p.kind === PickupKind.WorldSlash)!;
    sim.server.teleportActor(attacker.id, wsPickup.x, wsPickup.y - 0.5, wsPickup.z);
    sendState(attacker.conn, wsPickup.x, wsPickup.y - 0.5, wsPickup.z);
    sim.tick();
    expect(sim.server.getActor(attacker.id)?.hasWorldSlash).toBe(true);

    const beforeWsBatches = viewer.sink.of(MSG_BLOCKS_BATCH, decodeBlocksBatch).length;
    sim.server.teleportActor(attacker.id, -50, 0, 20);
    sendState(attacker.conn, -50, 0, 20);
    sim.advance(ATTACK_SPECS[AttackKind.WorldSlash].cooldownMs + 50);
    sendAttack(attacker.conn, AttackKind.WorldSlash, [-50, 1.5, 20], [1, 0, 0], 1);
    const batchesAfterWs = viewer.sink.of(MSG_BLOCKS_BATCH, decodeBlocksBatch).slice(beforeWsBatches);
    expect(batchesAfterWs.length).toBe(1);
    expect(batchesAfterWs[0].filter((u) => u.broken).length).toBeGreaterThanOrEqual(15);
  });

  it('keeps >= MIN_POPULATED_ACTORS with Holo-Bots and despawns them as humans join', () => {
    const sim = makeSim({ enableBots: true });
    expect(sim.server.getStats().bots).toBe(MIN_POPULATED_ACTORS);

    const h1 = sim.join('H1', 0, true);
    expect(sim.server.getStats()).toMatchObject({ players: 1, bots: MIN_POPULATED_ACTORS - 1 });
    const botRoster = h1.sink.of(MSG_ROSTER_ADD, decodeRosterAdd).filter((r) => r.isBot);
    expect(botRoster).toHaveLength(MIN_POPULATED_ACTORS - 1);
    for (const r of botRoster) expect(BOT_NAMES).toContain(r.name);
    expect(new Set(botRoster.map((r) => r.colorIndex)).size).toBe(botRoster.length);

    // Bots move, carry FLAG_BOT, and fight while a human is online.
    const startPos = sim.server.listActors().filter((a) => a.isBot).map((a) => [a.x, a.z]);
    for (let i = 0; i < 200; i++) sim.tick();
    const bots = sim.server.listActors().filter((a) => a.isBot);
    const moved = bots.filter((b, i) => Math.hypot(b.x - startPos[i][0], b.z - startPos[i][1]) > 2);
    expect(moved.length).toBeGreaterThanOrEqual(2);
    const snap = decodeSnapshot(h1.sink.lastSnapshot!)!;
    expect(snap.actors).toHaveLength(MIN_POPULATED_ACTORS);
    for (const b of bots) expect(actorIn(snap, b.id)!.flags & FLAG_BOT).toBe(FLAG_BOT);
    expect(actorIn(snap, h1.id)!.flags & FLAG_BOT).toBe(0);

    const h2 = sim.join('H2');
    const h3 = sim.join('H3');
    expect(sim.server.getStats().bots).toBe(1);
    const h4 = sim.join('H4');
    expect(sim.server.getStats()).toMatchObject({ players: 4, bots: 0 });
    const removed = h1.sink.of(MSG_ROSTER_REMOVE, decodeRosterRemove);
    expect(removed).toHaveLength(MIN_POPULATED_ACTORS - 1);
    // H4 never hears about bots that were removed to make room for it.
    expect(h4.sink.of(MSG_ROSTER_ADD, decodeRosterAdd).filter((r) => r.isBot)).toHaveLength(0);

    h2.conn.disconnect();
    h3.conn.disconnect();
    expect(sim.server.getStats()).toMatchObject({ players: 2, bots: 2 });
    const readded = h1.sink.of(MSG_ROSTER_ADD, decodeRosterAdd).filter((r) => r.isBot);
    expect(readded.length).toBeGreaterThan(botRoster.length);
  });

  it('bot CPU stays tiny (3 bots + 1 human)', () => {
    const sim = makeSim({ enableBots: true });
    sim.join('Solo');
    for (let i = 0; i < 300; i++) sim.tick(); // warm up JIT
    const t0 = performance.now();
    const N = 1000;
    for (let i = 0; i < N; i++) sim.tick();
    const avg = (performance.now() - t0) / N;
    console.log(`[bench] 3 bots + 1 human: avg tick ${avg.toFixed(4)} ms`);
    expect(avg).toBeLessThan(0.5);
  });
});

// ---------------------------------------------------------------------------
// 40-player CPU benchmark
// ---------------------------------------------------------------------------

describe('40-player CPU benchmark', () => {
  it('100 ticks with 40 active clients average < 3.0 ms per tick', () => {
    const sim = makeSim({ enableBots: true });
    const players = Array.from({ length: 40 }, (_, i) => sim.join(`P${i}`, i % 8));
    expect(sim.server.getStats()).toMatchObject({ players: 40, bots: 0 });

    // Spread players around a ring so attacks find targets.
    const pos = players.map((p, i) => {
      const ang = (i / players.length) * Math.PI * 2;
      const r = 12 + (i % 4) * 7;
      const x = Math.cos(ang) * r;
      const z = Math.sin(ang) * r;
      sim.server.teleportActor(p.id, x, 0, z);
      sendState(p.conn, x, 0, z);
      return { x, z, ang };
    });

    const run = (ticks: number, measure: boolean) => {
      let tickTotal = 0;
      let msgTotal = 0;
      let maxTick = 0;
      for (let t = 0; t < ticks; t++) {
        const m0 = performance.now();
        for (let i = 0; i < players.length; i++) {
          const p = players[i];
          const q = pos[i];
          q.ang += 0.02;
          const nx = q.x + Math.cos(q.ang) * 0.6;
          const nz = q.z + Math.sin(q.ang) * 0.6;
          q.x = nx;
          q.z = nz;
          sendState(p.conn, nx, 0, nz, Math.cos(q.ang) * 12, 0, Math.sin(q.ang) * 12);
          if ((t + i) % 8 === 0) {
            sendAttack(p.conn, (t + i) % 16 === 0 ? AttackKind.FlashWave : AttackKind.Slash1, [nx, 1.5, nz], [
              -Math.sin(q.ang),
              0,
              Math.cos(q.ang),
            ], 0.5, 12);
          }
        }
        const t0 = performance.now();
        sim.tick();
        const dt = performance.now() - t0;
        if (measure) {
          msgTotal += t0 - m0;
          tickTotal += dt;
          if (dt > maxTick) maxTick = dt;
        }
      }
      return { tickAvg: tickTotal / ticks, msgAvg: msgTotal / ticks, maxTick };
    };

    run(30, false); // JIT warm-up
    const res = run(100, true);
    console.log(
      `[bench] 40 players x 100 ticks: avg tick ${res.tickAvg.toFixed(3)} ms (max ${res.maxTick.toFixed(3)} ms), ` +
        `inbound msg handling ${res.msgAvg.toFixed(3)} ms/tick`
    );
    expect(res.tickAvg).toBeLessThan(3.0);

    // Every player received full 40-actor snapshots, sharing one immutable pooled buffer.
    const snap = decodeSnapshot(players[0].sink.lastSnapshot!)!;
    expect(snap.actors).toHaveLength(40);
    expect(players[0].sink.lastSnapshot!.byteLength).toBe(SNAPSHOT_HEADER_BYTES + 40 * SNAPSHOT_ENTRY_BYTES);
    expect(players[0].sink.snapshotCount).toBeGreaterThanOrEqual(130);
    const shared = players[0].sink.lastSnapshot;
    expect(players.every((p) => p.sink.lastSnapshot === shared)).toBe(true);
    sim.tick();
    expect(players[0].sink.lastSnapshot!.buffer).toBe(shared!.buffer); // no per-tick reallocation
  });
});
