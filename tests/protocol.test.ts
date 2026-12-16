import { describe, expect, it } from 'vitest';
import { CURSOR_COLORS, FLAG_BOT, FLAG_GROUNDED, FLAG_SLIDING, MAX_NAME_LENGTH } from '../shared/constants.js';
import {
  MSG_ATTACK,
  MSG_ATTACK_FX,
  MSG_BLOCKS_BATCH,
  MSG_BLOCK_UPDATE,
  MSG_DESTRUCTIBLES_FULL,
  MSG_HIT,
  MSG_JOIN,
  MSG_KILL,
  MSG_PICKUPS_FULL,
  MSG_PICKUP_UPDATE,
  MSG_PING,
  MSG_PONG,
  MSG_RESPAWN,
  MSG_ROSTER_ADD,
  MSG_ROSTER_REMOVE,
  MSG_SNAPSHOT,
  MSG_STATE,
  MSG_WELCOME,
  SNAPSHOT_ENTRY_BYTES,
  SNAPSHOT_HEADER_BYTES,
  clampI16,
  decodeAttackFx,
  decodeBlockUpdate,
  decodeBlocksBatch,
  decodeClientAttack,
  decodeClientState,
  decodeDestructiblesFull,
  decodeHit,
  decodeJoin,
  decodeKill,
  decodePickupUpdate,
  decodePickupsFull,
  decodePing,
  decodePong,
  decodeRosterAdd,
  decodeRosterRemove,
  decodeSnapshot,
  decodeWelcome,
  encodeAttackFx,
  encodeBlockUpdate,
  encodeBlocksBatch,
  encodeClientAttack,
  encodeClientState,
  encodeDestructiblesFull,
  encodeHit,
  encodeJoin,
  encodeKill,
  encodePickupUpdate,
  encodePickupsFull,
  encodePing,
  encodePong,
  encodeRespawn,
  encodeRosterAdd,
  encodeRosterRemove,
  encodeWelcome,
  wrapAngle,
  writeSnapshot,
  type SnapshotActorWrite,
} from '../shared/protocol.js';

const POS_EPS = 1 / 50; // position quantum
const ANG_EPS = 1 / 10000 + 1e-9;
const DIR_EPS = 1 / 10000 + 1e-9;

function angleDiff(a: number, b: number): number {
  return Math.abs(wrapAngle(a - b));
}

/** Deterministic PRNG so fuzz failures are reproducible. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('protocol: helpers', () => {
  it('clampI16 rounds and saturates', () => {
    expect(clampI16(1.4)).toBe(1);
    expect(clampI16(1.6)).toBe(2);
    expect(clampI16(40000)).toBe(32767);
    expect(clampI16(-40000)).toBe(-32768);
  });

  it('wrapAngle maps any angle into [-PI, PI]', () => {
    for (const a of [0, 1, -1, Math.PI, -Math.PI, 3.5, -3.5, 7, -7, 100, -100, Math.PI * 6 + 0.25]) {
      const w = wrapAngle(a);
      expect(w).toBeGreaterThanOrEqual(-Math.PI - 1e-12);
      expect(w).toBeLessThanOrEqual(Math.PI + 1e-12);
      expect(Math.abs(Math.sin(w) - Math.sin(a))).toBeLessThan(1e-9);
      expect(Math.abs(Math.cos(w) - Math.cos(a))).toBeLessThan(1e-9);
    }
  });
});

describe('protocol: client -> server roundtrips', () => {
  it('JOIN', () => {
    const buf = encodeJoin('  Neo_Runner  ', 3);
    expect(buf[0]).toBe(MSG_JOIN);
    expect(decodeJoin(buf)).toEqual({ colorIndex: 3, name: 'Neo_Runner' });
  });

  it('JOIN clamps colour, truncates names and falls back for empty names', () => {
    const long = decodeJoin(encodeJoin('X'.repeat(40), 999));
    expect(long?.colorIndex).toBe(CURSOR_COLORS.length - 1);
    expect(long?.name.length).toBe(MAX_NAME_LENGTH);
    expect(decodeJoin(encodeJoin('', -5))).toEqual({ colorIndex: 0, name: 'PIXEL' });
  });

  it('JOIN strips control characters', () => {
    const bytes = new TextEncoder().encode('ab\u0007c\u0000d');
    const buf = new Uint8Array(3 + bytes.length);
    buf[0] = MSG_JOIN;
    buf[1] = 1;
    buf[2] = bytes.length;
    buf.set(bytes, 3);
    expect(decodeJoin(buf)?.name).toBe('abcd');
  });

  it('STATE', () => {
    const msg = {
      clientTimeMs: 123456789,
      x: -41.37,
      y: 6.52,
      z: 33.33,
      vx: 51.2,
      vy: -34.9,
      vz: 0.07,
      yaw: 2.9,
      pitch: -1.2,
      flags: FLAG_GROUNDED | FLAG_SLIDING,
    };
    const buf = encodeClientState(msg);
    expect(buf.byteLength).toBe(23);
    expect(buf[0]).toBe(MSG_STATE);
    const out = decodeClientState(buf)!;
    expect(out.clientTimeMs).toBe(msg.clientTimeMs);
    for (const k of ['x', 'y', 'z', 'vx', 'vy', 'vz'] as const) {
      expect(Math.abs(out[k] - msg[k])).toBeLessThanOrEqual(POS_EPS);
    }
    expect(angleDiff(out.yaw, msg.yaw)).toBeLessThanOrEqual(ANG_EPS);
    expect(angleDiff(out.pitch, msg.pitch)).toBeLessThanOrEqual(ANG_EPS);
    expect(out.flags).toBe(msg.flags);
  });

  it('STATE wraps clientTimeMs to uint32', () => {
    const out = decodeClientState(
      encodeClientState({ clientTimeMs: 2 ** 32 + 5, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, flags: 0 })
    );
    expect(out?.clientTimeMs).toBe(5);
  });

  it('ATTACK', () => {
    const msg = {
      kind: 3,
      charge: 0.75,
      ox: 12.5,
      oy: 3.1,
      oz: -7.25,
      dx: 0.6,
      dy: -0.0,
      dz: -0.8,
      speed: 42.42,
      clientTimeMs: 987654,
    };
    const buf = encodeClientAttack(msg);
    expect(buf[0]).toBe(MSG_ATTACK);
    const out = decodeClientAttack(buf)!;
    expect(out.kind).toBe(3);
    expect(Math.abs(out.charge - 0.75)).toBeLessThanOrEqual(1 / 255);
    expect(Math.abs(out.ox - msg.ox)).toBeLessThanOrEqual(POS_EPS);
    expect(Math.abs(out.oy - msg.oy)).toBeLessThanOrEqual(POS_EPS);
    expect(Math.abs(out.oz - msg.oz)).toBeLessThanOrEqual(POS_EPS);
    expect(Math.abs(out.dx - msg.dx)).toBeLessThanOrEqual(DIR_EPS);
    expect(Math.abs(out.dz - msg.dz)).toBeLessThanOrEqual(DIR_EPS);
    expect(Math.abs(out.speed - msg.speed)).toBeLessThanOrEqual(1 / 50);
    expect(out.clientTimeMs).toBe(msg.clientTimeMs);
  });

  it('ATTACK clamps charge and direction components', () => {
    const out = decodeClientAttack(
      encodeClientAttack({ kind: 0, charge: 9, ox: 0, oy: 0, oz: 0, dx: 5, dy: -5, dz: 0, speed: -3, clientTimeMs: 0 })
    )!;
    expect(out.charge).toBe(1);
    expect(out.dx).toBe(1);
    expect(out.dy).toBe(-1);
    expect(out.speed).toBe(0);
  });

  it('PING / PONG / RESPAWN', () => {
    const ping = encodePing(4242);
    expect(ping[0]).toBe(MSG_PING);
    expect(decodePing(ping)).toBe(4242);
    const pong = encodePong(4242, 99999);
    expect(pong[0]).toBe(MSG_PONG);
    expect(decodePong(pong)).toEqual({ clientTimeMs: 4242, serverTimeMs: 99999 });
    const respawn = encodeRespawn();
    expect(respawn.byteLength).toBe(1);
    expect(respawn[0]).toBe(MSG_RESPAWN);
  });
});

describe('protocol: server -> client roundtrips', () => {
  it('WELCOME', () => {
    const msg = { selfId: 65535, serverTimeMs: 3_000_000_000, tickHz: 20, arenaBlockCount: 157, colorIndex: 6 };
    const buf = encodeWelcome(msg);
    expect(buf[0]).toBe(MSG_WELCOME);
    expect(buf.byteLength).toBe(11);
    expect(decodeWelcome(buf)).toEqual(msg);
  });

  it('ROSTER_ADD / ROSTER_REMOVE', () => {
    const add = { id: 777, colorIndex: 5, isBot: true, name: 'HOLO-BLADE', cursorStyle: 4 };
    const buf = encodeRosterAdd(add);
    expect(buf[0]).toBe(MSG_ROSTER_ADD);
    expect(decodeRosterAdd(buf)).toEqual(add);
    const human = decodeRosterAdd(encodeRosterAdd({ id: 1, colorIndex: 0, isBot: false, name: 'Ünïcødé' }));
    expect(human).toEqual({ id: 1, colorIndex: 0, isBot: false, name: 'Ünïcødé', cursorStyle: 0 });
    const rm = encodeRosterRemove(777);
    expect(rm[0]).toBe(MSG_ROSTER_REMOVE);
    expect(decodeRosterRemove(rm)).toBe(777);
  });

  it('ATTACK_FX', () => {
    const msg = { attackerId: 9, kind: 5, charge: 1, ox: -1.5, oy: 2.25, oz: 3, dx: 0, dy: -1, dz: 0 };
    const buf = encodeAttackFx(msg);
    expect(buf[0]).toBe(MSG_ATTACK_FX);
    const out = decodeAttackFx(buf)!;
    expect(out.attackerId).toBe(9);
    expect(out.kind).toBe(5);
    expect(out.charge).toBe(1);
    expect(Math.abs(out.ox - msg.ox)).toBeLessThanOrEqual(POS_EPS);
    expect(Math.abs(out.oy - msg.oy)).toBeLessThanOrEqual(POS_EPS);
    expect(Math.abs(out.oz - msg.oz)).toBeLessThanOrEqual(POS_EPS);
    expect(out.dy).toBe(-1);
  });

  it('HIT', () => {
    const msg = {
      targetId: 4,
      attackerId: 2,
      damage: 38,
      killed: true,
      kvx: -14.5,
      kvy: 6.5,
      kvz: 3.02,
      newHp: 0,
      attackKind: 2,
    };
    const buf = encodeHit(msg);
    expect(buf[0]).toBe(MSG_HIT);
    const out = decodeHit(buf)!;
    expect(out).toMatchObject({ targetId: 4, attackerId: 2, damage: 38, killed: true, newHp: 0, attackKind: 2 });
    expect(Math.abs(out.kvx - msg.kvx)).toBeLessThanOrEqual(POS_EPS);
    expect(Math.abs(out.kvy - msg.kvy)).toBeLessThanOrEqual(POS_EPS);
    expect(Math.abs(out.kvz - msg.kvz)).toBeLessThanOrEqual(POS_EPS);
  });

  it('KILL (streak saturates at 255)', () => {
    const buf = encodeKill({ killerId: 1, victimId: 2, attackKind: 6, killerStreak: 7 });
    expect(buf[0]).toBe(MSG_KILL);
    expect(decodeKill(buf)).toEqual({ killerId: 1, victimId: 2, attackKind: 6, killerStreak: 7 });
    expect(decodeKill(encodeKill({ killerId: 1, victimId: 2, attackKind: 0, killerStreak: 999 }))?.killerStreak).toBe(255);
  });

  it('BLOCK_UPDATE', () => {
    const buf = encodeBlockUpdate({ blockId: 128, hp: 0, broken: true, regenPct: 0 });
    expect(buf[0]).toBe(MSG_BLOCK_UPDATE);
    expect(decodeBlockUpdate(buf)).toEqual({ blockId: 128, hp: 0, broken: true, regenPct: 0 });
    const healed = decodeBlockUpdate(encodeBlockUpdate({ blockId: 3, hp: 25, broken: false, regenPct: 1 }))!;
    expect(healed).toEqual({ blockId: 3, hp: 25, broken: false, regenPct: 1 });
    const partial = decodeBlockUpdate(encodeBlockUpdate({ blockId: 3, hp: 10, broken: false, regenPct: 0.5 }))!;
    expect(Math.abs(partial.regenPct - 0.5)).toBeLessThanOrEqual(1 / 255);
  });

  it('DESTRUCTIBLES_FULL', () => {
    const states = Array.from({ length: 129 }, (_, i) => ({ hp: (i * 7) % 80, broken: i % 3 === 0 }));
    const buf = encodeDestructiblesFull(states);
    expect(buf[0]).toBe(MSG_DESTRUCTIBLES_FULL);
    expect(buf.byteLength).toBe(3 + 129 * 2);
    expect(decodeDestructiblesFull(buf)).toEqual({ states });
    expect(decodeDestructiblesFull(encodeDestructiblesFull([]))).toEqual({ states: [] });
  });

  it('PICKUPS_FULL / PICKUP_UPDATE', () => {
    const states = [true, false, true, false, true];
    const full = encodePickupsFull(states);
    expect(full[0]).toBe(MSG_PICKUPS_FULL);
    expect(decodePickupsFull(full)).toEqual({ states });

    const upd = encodePickupUpdate({ pickupId: 3, active: false });
    expect(upd[0]).toBe(MSG_PICKUP_UPDATE);
    expect(decodePickupUpdate(upd)).toEqual({ pickupId: 3, active: false });
  });

  it('BLOCKS_BATCH', () => {
    const updates = [
      { blockId: 0, hp: 0, broken: true, regenPct: 0 },
      { blockId: 420, hp: 33, broken: false, regenPct: 0.5 },
      { blockId: 711, hp: 55, broken: false, regenPct: 1 },
    ];
    const buf = encodeBlocksBatch(updates);
    expect(buf[0]).toBe(MSG_BLOCKS_BATCH);
    expect(buf.byteLength).toBe(3 + updates.length * 5);
    const decoded = decodeBlocksBatch(buf)!;
    expect(decoded).toHaveLength(3);
    expect(decoded[0]).toEqual(updates[0]);
    expect(decoded[1].blockId).toBe(420);
    expect(decoded[1].hp).toBe(33);
    expect(decoded[1].broken).toBe(false);
    expect(Math.abs(decoded[1].regenPct - 0.5)).toBeLessThanOrEqual(1 / 255);
    expect(decoded[2]).toEqual(updates[2]);
    expect(decodeBlocksBatch(encodeBlocksBatch([]))).toEqual([]);
  });
});

describe('protocol: snapshots', () => {
  function actor(id: number, overrides: Partial<SnapshotActorWrite> = {}): SnapshotActorWrite {
    return {
      id,
      x: id * 1.5,
      y: 2,
      z: -id,
      vx: 10,
      vy: -3,
      vz: 0.5,
      yaw: 0.25 * id,
      pitch: -0.1,
      hp: 100 - id,
      flags: FLAG_GROUNDED,
      kills: id * 3,
      streak: id,
      ...overrides,
    };
  }

  it('writeSnapshot -> decodeSnapshot roundtrip', () => {
    const actors = [actor(1), actor(2, { flags: FLAG_BOT | FLAG_SLIDING }), actor(65535, { x: -12.34, z: 56.78, hp: 0, kills: 65535, streak: 300 })];
    const buf = new Uint8Array(SNAPSHOT_HEADER_BYTES + 64 * SNAPSHOT_ENTRY_BYTES);
    const len = writeSnapshot(buf, actors, 123456);
    expect(len).toBe(SNAPSHOT_HEADER_BYTES + 3 * SNAPSHOT_ENTRY_BYTES);
    expect(buf[0]).toBe(MSG_SNAPSHOT);
    const snap = decodeSnapshot(buf.subarray(0, len))!;
    expect(snap.serverTimeMs).toBe(123456);
    expect(snap.actors).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const a = actors[i];
      const b = snap.actors[i];
      expect(b.id).toBe(a.id);
      for (const k of ['x', 'y', 'z', 'vx', 'vy', 'vz'] as const) expect(Math.abs(b[k] - a[k])).toBeLessThanOrEqual(POS_EPS);
      expect(angleDiff(b.yaw, a.yaw)).toBeLessThanOrEqual(ANG_EPS);
      expect(b.hp).toBe(a.hp);
      expect(b.flags).toBe(a.flags);
      expect(b.kills).toBe(a.kills & 0xffff);
      expect(b.streak).toBe(Math.min(255, a.streak));
    }
  });

  it('reuses one pre-allocated buffer across writes (no reallocation, exact lengths)', () => {
    const buf = new Uint8Array(SNAPSHOT_HEADER_BYTES + 64 * SNAPSHOT_ENTRY_BYTES);
    const backing = buf.buffer;
    const many = Array.from({ length: 40 }, (_, i) => actor(i + 1));
    const len40 = writeSnapshot(buf, many, 1);
    expect(len40).toBe(SNAPSHOT_HEADER_BYTES + 40 * SNAPSHOT_ENTRY_BYTES);
    expect(decodeSnapshot(buf.subarray(0, len40))?.actors).toHaveLength(40);

    // Shrink: a later, smaller write is self-describing via the count header.
    const len2 = writeSnapshot(buf, many.slice(0, 2), 2);
    expect(len2).toBe(SNAPSHOT_HEADER_BYTES + 2 * SNAPSHOT_ENTRY_BYTES);
    const snap = decodeSnapshot(buf)!; // trailing stale bytes are ignored
    expect(snap.serverTimeMs).toBe(2);
    expect(snap.actors.map((a) => a.id)).toEqual([1, 2]);
    expect(buf.buffer).toBe(backing);

    // Repeated writes are stable (no hidden growth / allocation per entry).
    for (let i = 0; i < 1000; i++) writeSnapshot(buf, many, i);
    expect(buf.buffer).toBe(backing);
  });

  it('writeSnapshot never overflows a small target buffer', () => {
    const buf = new Uint8Array(SNAPSHOT_HEADER_BYTES + 2 * SNAPSHOT_ENTRY_BYTES + 5);
    const len = writeSnapshot(buf, [actor(1), actor(2), actor(3), actor(4)], 9);
    expect(len).toBe(SNAPSHOT_HEADER_BYTES + 2 * SNAPSHOT_ENTRY_BYTES);
    expect(decodeSnapshot(buf)?.actors).toHaveLength(2);
  });

  it('writes into a subarray view with a non-zero byteOffset', () => {
    const backing = new Uint8Array(16 + SNAPSHOT_HEADER_BYTES + SNAPSHOT_ENTRY_BYTES);
    const view = backing.subarray(16);
    const len = writeSnapshot(view, [actor(7)], 77);
    expect(backing.subarray(0, 16).every((b) => b === 0)).toBe(true);
    expect(decodeSnapshot(view.subarray(0, len))?.actors[0].id).toBe(7);
  });

  it('wraps yaw across +/-PI without overflow', () => {
    const buf = new Uint8Array(SNAPSHOT_HEADER_BYTES + 4 * SNAPSHOT_ENTRY_BYTES);
    const yaws = [Math.PI - 1e-4, -Math.PI + 1e-4, Math.PI + 0.3, -Math.PI - 0.3];
    writeSnapshot(
      buf,
      yaws.map((yaw, i) => actor(i + 1, { yaw })),
      0
    );
    const snap = decodeSnapshot(buf)!;
    snap.actors.forEach((a, i) => {
      expect(a.yaw).toBeGreaterThanOrEqual(-Math.PI - ANG_EPS);
      expect(a.yaw).toBeLessThanOrEqual(Math.PI + ANG_EPS);
      expect(angleDiff(a.yaw, yaws[i])).toBeLessThanOrEqual(ANG_EPS);
    });
    // PI + 0.3 wraps to the negative side
    expect(snap.actors[2].yaw).toBeLessThan(0);
    expect(snap.actors[3].yaw).toBeGreaterThan(0);

    const st = decodeClientState(
      encodeClientState({ clientTimeMs: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yaw: 3 * Math.PI, pitch: 0, flags: 0 })
    )!;
    expect(angleDiff(st.yaw, Math.PI)).toBeLessThanOrEqual(ANG_EPS);
  });

  it('clamps far-out positions to int16 range instead of wrapping', () => {
    const buf = new Uint8Array(SNAPSHOT_HEADER_BYTES + SNAPSHOT_ENTRY_BYTES);
    writeSnapshot(buf, [actor(1, { x: 5000, y: -5000, hp: 400 })], 0);
    const a = decodeSnapshot(buf)!.actors[0];
    expect(a.x).toBeCloseTo(32767 / 50, 5);
    expect(a.y).toBeCloseTo(-32768 / 50, 5);
    expect(a.hp).toBe(255);
  });
});

describe('protocol: robustness', () => {
  type Decoder = (buf: Uint8Array) => unknown;
  const decoders: [string, Decoder][] = [
    ['join', decodeJoin],
    ['state', decodeClientState],
    ['attack', decodeClientAttack],
    ['ping', decodePing],
    ['pong', decodePong],
    ['welcome', decodeWelcome],
    ['snapshot', decodeSnapshot],
    ['rosterAdd', decodeRosterAdd],
    ['rosterRemove', decodeRosterRemove],
    ['attackFx', decodeAttackFx],
    ['hit', decodeHit],
    ['kill', decodeKill],
    ['blockUpdate', decodeBlockUpdate],
    ['destructiblesFull', decodeDestructiblesFull],
    ['pickupUpdate', decodePickupUpdate],
    ['pickupsFull', decodePickupsFull],
    ['blocksBatch', decodeBlocksBatch],
  ];

  const valid: [string, Uint8Array][] = [
    ['join', encodeJoin('Runner', 2)],
    ['state', encodeClientState({ clientTimeMs: 1, x: 1, y: 2, z: 3, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, flags: 1 })],
    [
      'attack',
      encodeClientAttack({ kind: 0, charge: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: -1, speed: 0, clientTimeMs: 0 }),
    ],
    ['ping', encodePing(5)],
    ['pong', encodePong(5, 6)],
    ['welcome', encodeWelcome({ selfId: 1, serverTimeMs: 2, tickHz: 20, arenaBlockCount: 3, colorIndex: 5 })],
    [
      'snapshot',
      (() => {
        const b = new Uint8Array(SNAPSHOT_HEADER_BYTES + 2 * SNAPSHOT_ENTRY_BYTES);
        writeSnapshot(
          b,
          [1, 2].map((id) => ({ id, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, hp: 1, flags: 0, kills: 0, streak: 0 })),
          1
        );
        return b;
      })(),
    ],
    ['rosterAdd', encodeRosterAdd({ id: 1, colorIndex: 1, isBot: false, name: 'abc' })],
    ['rosterRemove', encodeRosterRemove(1)],
    ['attackFx', encodeAttackFx({ attackerId: 1, kind: 0, charge: 0, ox: 0, oy: 0, oz: 0, dx: 0, dy: 0, dz: 1 })],
    [
      'hit',
      encodeHit({ targetId: 1, attackerId: 2, damage: 3, killed: false, kvx: 0, kvy: 0, kvz: 0, newHp: 4, attackKind: 0 }),
    ],
    ['kill', encodeKill({ killerId: 1, victimId: 2, attackKind: 0, killerStreak: 1 })],
    ['blockUpdate', encodeBlockUpdate({ blockId: 1, hp: 1, broken: false, regenPct: 1 })],
    ['destructiblesFull', encodeDestructiblesFull([{ hp: 1, broken: false }, { hp: 0, broken: true }])],
    ['pickupUpdate', encodePickupUpdate({ pickupId: 2, active: true })],
    ['pickupsFull', encodePickupsFull([true, false, true])],
    ['blocksBatch', encodeBlocksBatch([{ blockId: 1, hp: 0, broken: true, regenPct: 0 }, { blockId: 9, hp: 30, broken: false, regenPct: 0.5 }])],
  ];

  it('every decoder returns null for an empty buffer and for the wrong message type', () => {
    for (const [name, decode] of decoders) {
      expect(decode(new Uint8Array(0)), name).toBeNull();
      const wrong = new Uint8Array(64);
      wrong[0] = 0xee;
      expect(decode(wrong), name).toBeNull();
    }
  });

  it('every truncated prefix of a valid message decodes to null', () => {
    const byName = new Map(decoders);
    for (const [name, full] of valid) {
      const decode = byName.get(name)!;
      expect(decode(full), `${name} full`).not.toBeNull();
      for (let len = 0; len < full.byteLength; len++) {
        expect(decode(full.slice(0, len)), `${name} truncated to ${len}`).toBeNull();
      }
    }
  });

  it('fuzz: random bytes never throw in any decoder', () => {
    const rnd = mulberry32(0xc0ffee);
    const typeBytes = [
      MSG_JOIN,
      MSG_STATE,
      MSG_ATTACK,
      MSG_PING,
      MSG_WELCOME,
      MSG_SNAPSHOT,
      MSG_ROSTER_ADD,
      MSG_ROSTER_REMOVE,
      MSG_ATTACK_FX,
      MSG_HIT,
      MSG_KILL,
      MSG_BLOCK_UPDATE,
      MSG_BLOCKS_BATCH,
      MSG_DESTRUCTIBLES_FULL,
      MSG_PONG,
    ];
    for (let iter = 0; iter < 1500; iter++) {
      const len = Math.floor(rnd() * 80);
      const buf = new Uint8Array(len);
      for (let i = 0; i < len; i++) buf[i] = Math.floor(rnd() * 256);
      if (len > 0 && rnd() < 0.8) buf[0] = typeBytes[Math.floor(rnd() * typeBytes.length)];
      for (const [name, decode] of decoders) {
        expect(() => decode(buf), name).not.toThrow();
      }
    }
  });

  it('snapshot with an inflated count header is rejected', () => {
    const buf = new Uint8Array(SNAPSHOT_HEADER_BYTES + SNAPSHOT_ENTRY_BYTES);
    writeSnapshot(
      buf,
      [{ id: 1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, yaw: 0, pitch: 0, hp: 1, flags: 0, kills: 0, streak: 0 }],
      0
    );
    new DataView(buf.buffer).setUint16(5, 500, true);
    expect(decodeSnapshot(buf)).toBeNull();
  });

  it('destructibles-full with an inflated count is rejected', () => {
    const buf = encodeDestructiblesFull([{ hp: 1, broken: false }]);
    new DataView(buf.buffer).setUint16(1, 50, true);
    expect(decodeDestructiblesFull(buf)).toBeNull();
  });

  it('decoders that read with DataView honour a non-zero byteOffset', () => {
    const msg = encodeClientState({ clientTimeMs: 9, x: 4, y: 5, z: 6, vx: 0, vy: 0, vz: 0, yaw: 1, pitch: 0, flags: 2 });
    const backing = new Uint8Array(msg.byteLength + 13);
    backing.set(msg, 13);
    const out = decodeClientState(backing.subarray(13))!;
    expect(out.clientTimeMs).toBe(9);
    expect(out.x).toBeCloseTo(4, 5);
    expect(out.flags).toBe(2);
  });

  it('decodeJoin and decodeRosterAdd honour a non-zero byteOffset', () => {
    const join = encodeJoin('CYBER_AZERTY', 3);
    const joinBacking = new Uint8Array(join.byteLength + 17);
    joinBacking.set(join, 17);
    expect(decodeJoin(joinBacking.subarray(17, 17 + join.byteLength))).toEqual({
      colorIndex: 3,
      name: 'CYBER_AZERTY',
    });

    const roster = encodeRosterAdd({ id: 42, colorIndex: 5, isBot: true, name: 'HOLO-BLADE', cursorStyle: 3 });
    const rosterBacking = new Uint8Array(roster.byteLength + 17);
    rosterBacking.set(roster, 17);
    expect(decodeRosterAdd(rosterBacking.subarray(17, 17 + roster.byteLength))).toEqual({
      id: 42,
      colorIndex: 5,
      isBot: true,
      name: 'HOLO-BLADE',
      cursorStyle: 3,
    });
  });
});
