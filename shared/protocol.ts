import { CURSOR_COLORS, MAX_NAME_LENGTH } from './constants.js';

export const MSG_JOIN = 0x01;
export const MSG_STATE = 0x02;
export const MSG_ATTACK = 0x03;
export const MSG_PING = 0x04;
export const MSG_RESPAWN = 0x05;

export const MSG_WELCOME = 0x10;
export const MSG_SNAPSHOT = 0x11;
export const MSG_ROSTER_ADD = 0x12;
export const MSG_ROSTER_REMOVE = 0x13;
export const MSG_ATTACK_FX = 0x14;
export const MSG_HIT = 0x15;
export const MSG_KILL = 0x16;
export const MSG_BLOCK_UPDATE = 0x17;
export const MSG_DESTRUCTIBLES_FULL = 0x18;
export const MSG_PONG = 0x19;
export const MSG_PICKUPS_FULL = 0x1a;
export const MSG_PICKUP_UPDATE = 0x1b;
export const MSG_BLOCKS_BATCH = 0x1c;

export const SNAPSHOT_HEADER_BYTES = 7;
export const SNAPSHOT_ENTRY_BYTES = 24;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function clampI16(v: number): number {
  const r = Math.round(v);
  if (r < -32768) return -32768;
  if (r > 32767) return 32767;
  return r;
}

export function wrapAngle(rad: number): number {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function quantizePos(v: number): number {
  return clampI16(v * 50);
}

function dequantizePos(v: number): number {
  return v / 50;
}

function quantizeAngle(rad: number): number {
  return clampI16(wrapAngle(rad) * 10000);
}

function dequantizeAngle(v: number): number {
  return v / 10000;
}

function quantizeDir(v: number): number {
  return clampI16(Math.max(-1, Math.min(1, v)) * 10000);
}

function dequantizeDir(v: number): number {
  return v / 10000;
}

export interface JoinMsg {
  colorIndex: number;
  name: string;
}

export interface ClientStateMsg {
  clientTimeMs: number;
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  yaw: number;
  pitch: number;
  flags: number;
}

export interface ClientAttackMsg {
  kind: number;
  charge: number;
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
  speed: number;
  clientTimeMs: number;
}

export interface WelcomeMsg {
  selfId: number;
  serverTimeMs: number;
  tickHz: number;
  arenaBlockCount: number;
  colorIndex: number;
}

export interface SnapshotActorWrite {
  id: number;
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

export interface SnapshotActorRead {
  id: number;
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

export interface SnapshotMsg {
  serverTimeMs: number;
  actors: SnapshotActorRead[];
}

export interface RosterAddMsg {
  id: number;
  colorIndex: number;
  isBot: boolean;
  name: string;
  cursorStyle?: number;
}

export interface AttackFxMsg {
  attackerId: number;
  kind: number;
  charge: number;
  ox: number;
  oy: number;
  oz: number;
  dx: number;
  dy: number;
  dz: number;
}

export interface HitMsg {
  targetId: number;
  attackerId: number;
  damage: number;
  killed: boolean;
  kvx: number;
  kvy: number;
  kvz: number;
  newHp: number;
  attackKind: number;
}

export interface KillMsg {
  killerId: number;
  victimId: number;
  attackKind: number;
  killerStreak: number;
}

export interface BlockUpdateMsg {
  blockId: number;
  hp: number;
  broken: boolean;
  regenPct: number;
}

export interface DestructiblesFullMsg {
  states: { hp: number; broken: boolean }[];
}

export interface PickupUpdateMsg {
  pickupId: number;
  active: boolean;
}

export interface PickupsFullMsg {
  states: boolean[];
}

export function encodeJoin(name: string, colorIndex: number): Uint8Array {
  const safeName = (name || 'PIXEL').trim().slice(0, MAX_NAME_LENGTH) || 'PIXEL';
  const nameBytes = textEncoder.encode(safeName).subarray(0, 32);
  const out = new Uint8Array(3 + nameBytes.length);
  out[0] = MSG_JOIN;
  out[1] = Math.max(0, Math.min(CURSOR_COLORS.length - 1, colorIndex | 0));
  out[2] = nameBytes.length;
  out.set(nameBytes, 3);
  return out;
}

export function decodeJoin(buf: Uint8Array): JoinMsg | null {
  if (buf.byteLength < 3 || buf[0] !== MSG_JOIN) return null;
  const colorIndex = Math.min(CURSOR_COLORS.length - 1, buf[1]);
  const nameLen = buf[2];
  if (buf.byteLength < 3 + nameLen || nameLen > 48) return null;
  const rawName = textDecoder.decode(buf.subarray(3, 3 + nameLen));
  const cleanName = rawName.replace(/[^\x20-\x7E\u00C0-\u017F]/g, '').trim().slice(0, MAX_NAME_LENGTH) || 'PLAYER';
  return { colorIndex, name: cleanName };
}

export function encodeClientState(msg: ClientStateMsg): Uint8Array {
  const buf = new Uint8Array(23);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_STATE;
  dv.setUint32(1, msg.clientTimeMs >>> 0, true);
  dv.setInt16(5, quantizePos(msg.x), true);
  dv.setInt16(7, quantizePos(msg.y), true);
  dv.setInt16(9, quantizePos(msg.z), true);
  dv.setInt16(11, quantizePos(msg.vx), true);
  dv.setInt16(13, quantizePos(msg.vy), true);
  dv.setInt16(15, quantizePos(msg.vz), true);
  dv.setInt16(17, quantizeAngle(msg.yaw), true);
  dv.setInt16(19, quantizeAngle(msg.pitch), true);
  dv.setUint16(21, msg.flags & 0xffff, true);
  return buf;
}

export function decodeClientState(buf: Uint8Array): ClientStateMsg | null {
  if (buf.byteLength < 23 || buf[0] !== MSG_STATE) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    clientTimeMs: dv.getUint32(1, true),
    x: dequantizePos(dv.getInt16(5, true)),
    y: dequantizePos(dv.getInt16(7, true)),
    z: dequantizePos(dv.getInt16(9, true)),
    vx: dequantizePos(dv.getInt16(11, true)),
    vy: dequantizePos(dv.getInt16(13, true)),
    vz: dequantizePos(dv.getInt16(15, true)),
    yaw: dequantizeAngle(dv.getInt16(17, true)),
    pitch: dequantizeAngle(dv.getInt16(19, true)),
    flags: dv.getUint16(21, true),
  };
}

export function encodeClientAttack(msg: ClientAttackMsg): Uint8Array {
  const buf = new Uint8Array(21);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_ATTACK;
  buf[1] = msg.kind & 0xff;
  buf[2] = Math.max(0, Math.min(255, Math.round(msg.charge * 255)));
  dv.setInt16(3, quantizePos(msg.ox), true);
  dv.setInt16(5, quantizePos(msg.oy), true);
  dv.setInt16(7, quantizePos(msg.oz), true);
  dv.setInt16(9, quantizeDir(msg.dx), true);
  dv.setInt16(11, quantizeDir(msg.dy), true);
  dv.setInt16(13, quantizeDir(msg.dz), true);
  dv.setUint16(15, Math.max(0, Math.min(65535, Math.round(msg.speed * 50))), true);
  dv.setUint32(17, msg.clientTimeMs >>> 0, true);
  return buf;
}

export function decodeClientAttack(buf: Uint8Array): ClientAttackMsg | null {
  if (buf.byteLength < 21 || buf[0] !== MSG_ATTACK) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    kind: buf[1],
    charge: buf[2] / 255,
    ox: dequantizePos(dv.getInt16(3, true)),
    oy: dequantizePos(dv.getInt16(5, true)),
    oz: dequantizePos(dv.getInt16(7, true)),
    dx: dequantizeDir(dv.getInt16(9, true)),
    dy: dequantizeDir(dv.getInt16(11, true)),
    dz: dequantizeDir(dv.getInt16(13, true)),
    speed: dv.getUint16(15, true) / 50,
    clientTimeMs: dv.getUint32(17, true),
  };
}

export function encodePing(clientTimeMs: number): Uint8Array {
  const buf = new Uint8Array(5);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_PING;
  dv.setUint32(1, clientTimeMs >>> 0, true);
  return buf;
}

export function decodePing(buf: Uint8Array): number | null {
  if (buf.byteLength < 5 || buf[0] !== MSG_PING) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return dv.getUint32(1, true);
}

export function encodePong(clientTimeMs: number, serverTimeMs: number): Uint8Array {
  const buf = new Uint8Array(9);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_PONG;
  dv.setUint32(1, clientTimeMs >>> 0, true);
  dv.setUint32(5, serverTimeMs >>> 0, true);
  return buf;
}

export function decodePong(buf: Uint8Array): { clientTimeMs: number; serverTimeMs: number } | null {
  if (buf.byteLength < 9 || buf[0] !== MSG_PONG) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    clientTimeMs: dv.getUint32(1, true),
    serverTimeMs: dv.getUint32(5, true),
  };
}

export function encodeRespawn(): Uint8Array {
  return new Uint8Array([MSG_RESPAWN]);
}

export function encodeWelcome(msg: WelcomeMsg): Uint8Array {
  const buf = new Uint8Array(11);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_WELCOME;
  dv.setUint16(1, msg.selfId & 0xffff, true);
  dv.setUint32(3, msg.serverTimeMs >>> 0, true);
  buf[7] = msg.tickHz & 0xff;
  dv.setUint16(8, msg.arenaBlockCount & 0xffff, true);
  buf[10] = Math.max(0, Math.min(CURSOR_COLORS.length - 1, msg.colorIndex | 0));
  return buf;
}

export function decodeWelcome(buf: Uint8Array): WelcomeMsg | null {
  if (buf.byteLength < 11 || buf[0] !== MSG_WELCOME) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    selfId: dv.getUint16(1, true),
    serverTimeMs: dv.getUint32(3, true),
    tickHz: buf[7],
    arenaBlockCount: dv.getUint16(8, true),
    colorIndex: Math.min(CURSOR_COLORS.length - 1, buf[10]),
  };
}

/**
 * Zero-allocation snapshot writer into a pre-allocated Uint8Array buffer.
 * Returns exact byte length written.
 */
export function writeSnapshot(
  targetBuf: Uint8Array,
  actors: readonly SnapshotActorWrite[],
  serverTimeMs: number
): number {
  const count = Math.min(actors.length, Math.floor((targetBuf.byteLength - SNAPSHOT_HEADER_BYTES) / SNAPSHOT_ENTRY_BYTES));
  const dv = new DataView(targetBuf.buffer, targetBuf.byteOffset, targetBuf.byteLength);
  targetBuf[0] = MSG_SNAPSHOT;
  dv.setUint32(1, serverTimeMs >>> 0, true);
  dv.setUint16(5, count, true);

  let offset = SNAPSHOT_HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    const a = actors[i];
    dv.setUint16(offset, a.id & 0xffff, true);
    dv.setInt16(offset + 2, quantizePos(a.x), true);
    dv.setInt16(offset + 4, quantizePos(a.y), true);
    dv.setInt16(offset + 6, quantizePos(a.z), true);
    dv.setInt16(offset + 8, quantizePos(a.vx), true);
    dv.setInt16(offset + 10, quantizePos(a.vy), true);
    dv.setInt16(offset + 12, quantizePos(a.vz), true);
    dv.setInt16(offset + 14, quantizeAngle(a.yaw), true);
    dv.setInt16(offset + 16, quantizeAngle(a.pitch), true);
    targetBuf[offset + 18] = Math.max(0, Math.min(255, Math.round(a.hp)));
    dv.setUint16(offset + 19, a.flags & 0xffff, true);
    dv.setUint16(offset + 21, a.kills & 0xffff, true);
    targetBuf[offset + 23] = Math.max(0, Math.min(255, a.streak));
    offset += SNAPSHOT_ENTRY_BYTES;
  }
  return offset;
}

export function decodeSnapshot(buf: Uint8Array): SnapshotMsg | null {
  if (buf.byteLength < SNAPSHOT_HEADER_BYTES || buf[0] !== MSG_SNAPSHOT) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const serverTimeMs = dv.getUint32(1, true);
  const count = dv.getUint16(5, true);
  const expected = SNAPSHOT_HEADER_BYTES + count * SNAPSHOT_ENTRY_BYTES;
  if (buf.byteLength < expected) return null;

  const actors: SnapshotActorRead[] = new Array(count);
  let offset = SNAPSHOT_HEADER_BYTES;
  for (let i = 0; i < count; i++) {
    actors[i] = {
      id: dv.getUint16(offset, true),
      x: dequantizePos(dv.getInt16(offset + 2, true)),
      y: dequantizePos(dv.getInt16(offset + 4, true)),
      z: dequantizePos(dv.getInt16(offset + 6, true)),
      vx: dequantizePos(dv.getInt16(offset + 8, true)),
      vy: dequantizePos(dv.getInt16(offset + 10, true)),
      vz: dequantizePos(dv.getInt16(offset + 12, true)),
      yaw: dequantizeAngle(dv.getInt16(offset + 14, true)),
      pitch: dequantizeAngle(dv.getInt16(offset + 16, true)),
      hp: buf[offset + 18],
      flags: dv.getUint16(offset + 19, true),
      kills: dv.getUint16(offset + 21, true),
      streak: buf[offset + 23],
    };
    offset += SNAPSHOT_ENTRY_BYTES;
  }
  return { serverTimeMs, actors };
}

export function encodeRosterAdd(msg: RosterAddMsg): Uint8Array {
  const safeName = msg.name.slice(0, MAX_NAME_LENGTH);
  const nameBytes = textEncoder.encode(safeName);
  const buf = new Uint8Array(6 + nameBytes.length);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_ROSTER_ADD;
  dv.setUint16(1, msg.id & 0xffff, true);
  buf[3] = msg.colorIndex & 0xff;
  const styleBits = ((msg.cursorStyle ?? 0) & 0x1f) << 1;
  buf[4] = styleBits | (msg.isBot ? 1 : 0);
  buf[5] = nameBytes.length;
  buf.set(nameBytes, 6);
  return buf;
}

export function decodeRosterAdd(buf: Uint8Array): RosterAddMsg | null {
  if (buf.byteLength < 6 || buf[0] !== MSG_ROSTER_ADD) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const id = dv.getUint16(1, true);
  const colorIndex = Math.min(CURSOR_COLORS.length - 1, buf[3]);
  const isBot = (buf[4] & 1) !== 0;
  const cursorStyle = (buf[4] >> 1) & 0x1f;
  const nameLen = buf[5];
  if (buf.byteLength < 6 + nameLen) return null;
  const name = textDecoder.decode(buf.subarray(6, 6 + nameLen));
  return { id, colorIndex, isBot, name, cursorStyle };
}

export function encodeRosterRemove(id: number): Uint8Array {
  const buf = new Uint8Array(3);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_ROSTER_REMOVE;
  dv.setUint16(1, id & 0xffff, true);
  return buf;
}

export function decodeRosterRemove(buf: Uint8Array): number | null {
  if (buf.byteLength < 3 || buf[0] !== MSG_ROSTER_REMOVE) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return dv.getUint16(1, true);
}

export function encodeAttackFx(msg: AttackFxMsg): Uint8Array {
  const buf = new Uint8Array(17);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_ATTACK_FX;
  dv.setUint16(1, msg.attackerId & 0xffff, true);
  buf[3] = msg.kind & 0xff;
  buf[4] = Math.max(0, Math.min(255, Math.round(msg.charge * 255)));
  dv.setInt16(5, quantizePos(msg.ox), true);
  dv.setInt16(7, quantizePos(msg.oy), true);
  dv.setInt16(9, quantizePos(msg.oz), true);
  dv.setInt16(11, quantizeDir(msg.dx), true);
  dv.setInt16(13, quantizeDir(msg.dy), true);
  dv.setInt16(15, quantizeDir(msg.dz), true);
  return buf;
}

export function decodeAttackFx(buf: Uint8Array): AttackFxMsg | null {
  if (buf.byteLength < 17 || buf[0] !== MSG_ATTACK_FX) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    attackerId: dv.getUint16(1, true),
    kind: buf[3],
    charge: buf[4] / 255,
    ox: dequantizePos(dv.getInt16(5, true)),
    oy: dequantizePos(dv.getInt16(7, true)),
    oz: dequantizePos(dv.getInt16(9, true)),
    dx: dequantizeDir(dv.getInt16(11, true)),
    dy: dequantizeDir(dv.getInt16(13, true)),
    dz: dequantizeDir(dv.getInt16(15, true)),
  };
}

export function encodeHit(msg: HitMsg): Uint8Array {
  const buf = new Uint8Array(15);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_HIT;
  dv.setUint16(1, msg.targetId & 0xffff, true);
  dv.setUint16(3, msg.attackerId & 0xffff, true);
  buf[5] = Math.max(0, Math.min(255, Math.round(msg.damage)));
  buf[6] = msg.killed ? 1 : 0;
  dv.setInt16(7, quantizePos(msg.kvx), true);
  dv.setInt16(9, quantizePos(msg.kvy), true);
  dv.setInt16(11, quantizePos(msg.kvz), true);
  buf[13] = Math.max(0, Math.min(255, Math.round(msg.newHp)));
  buf[14] = msg.attackKind & 0xff;
  return buf;
}

export function decodeHit(buf: Uint8Array): HitMsg | null {
  if (buf.byteLength < 15 || buf[0] !== MSG_HIT) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    targetId: dv.getUint16(1, true),
    attackerId: dv.getUint16(3, true),
    damage: buf[5],
    killed: buf[6] !== 0,
    kvx: dequantizePos(dv.getInt16(7, true)),
    kvy: dequantizePos(dv.getInt16(9, true)),
    kvz: dequantizePos(dv.getInt16(11, true)),
    newHp: buf[13],
    attackKind: buf[14],
  };
}

export function encodeKill(msg: KillMsg): Uint8Array {
  const buf = new Uint8Array(7);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_KILL;
  dv.setUint16(1, msg.killerId & 0xffff, true);
  dv.setUint16(3, msg.victimId & 0xffff, true);
  buf[5] = msg.attackKind & 0xff;
  buf[6] = Math.max(0, Math.min(255, msg.killerStreak));
  return buf;
}

export function decodeKill(buf: Uint8Array): KillMsg | null {
  if (buf.byteLength < 7 || buf[0] !== MSG_KILL) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    killerId: dv.getUint16(1, true),
    victimId: dv.getUint16(3, true),
    attackKind: buf[5],
    killerStreak: buf[6],
  };
}

export function encodeBlockUpdate(msg: BlockUpdateMsg): Uint8Array {
  const buf = new Uint8Array(6);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_BLOCK_UPDATE;
  dv.setUint16(1, msg.blockId & 0xffff, true);
  buf[3] = Math.max(0, Math.min(255, Math.round(msg.hp)));
  buf[4] = msg.broken ? 1 : 0;
  buf[5] = Math.max(0, Math.min(255, Math.round(msg.regenPct * 255)));
  return buf;
}

export function decodeBlockUpdate(buf: Uint8Array): BlockUpdateMsg | null {
  if (buf.byteLength < 6 || buf[0] !== MSG_BLOCK_UPDATE) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    blockId: dv.getUint16(1, true),
    hp: buf[3],
    broken: buf[4] !== 0,
    regenPct: buf[5] / 255,
  };
}

export function encodeDestructiblesFull(states: readonly { hp: number; broken: boolean }[]): Uint8Array {
  const buf = new Uint8Array(3 + states.length * 2);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_DESTRUCTIBLES_FULL;
  dv.setUint16(1, states.length & 0xffff, true);
  let off = 3;
  for (let i = 0; i < states.length; i++) {
    buf[off++] = Math.max(0, Math.min(255, Math.round(states[i].hp)));
    buf[off++] = states[i].broken ? 1 : 0;
  }
  return buf;
}

export function decodeDestructiblesFull(buf: Uint8Array): DestructiblesFullMsg | null {
  if (buf.byteLength < 3 || buf[0] !== MSG_DESTRUCTIBLES_FULL) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint16(1, true);
  if (buf.byteLength < 3 + count * 2) return null;
  const states: { hp: number; broken: boolean }[] = new Array(count);
  let off = 3;
  for (let i = 0; i < count; i++) {
    states[i] = {
      hp: buf[off++],
      broken: buf[off++] !== 0,
    };
  }
  return { states };
}

export function encodePickupUpdate(msg: PickupUpdateMsg): Uint8Array {
  const buf = new Uint8Array(4);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_PICKUP_UPDATE;
  dv.setUint16(1, msg.pickupId & 0xffff, true);
  buf[3] = msg.active ? 1 : 0;
  return buf;
}

export function decodePickupUpdate(buf: Uint8Array): PickupUpdateMsg | null {
  if (buf.byteLength < 4 || buf[0] !== MSG_PICKUP_UPDATE) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return {
    pickupId: dv.getUint16(1, true),
    active: buf[3] !== 0,
  };
}

export function encodePickupsFull(states: readonly boolean[]): Uint8Array {
  const buf = new Uint8Array(3 + states.length);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_PICKUPS_FULL;
  dv.setUint16(1, states.length & 0xffff, true);
  for (let i = 0; i < states.length; i++) {
    buf[3 + i] = states[i] ? 1 : 0;
  }
  return buf;
}

export function decodePickupsFull(buf: Uint8Array): PickupsFullMsg | null {
  if (buf.byteLength < 3 || buf[0] !== MSG_PICKUPS_FULL) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint16(1, true);
  if (buf.byteLength < 3 + count) return null;
  const states: boolean[] = new Array(count);
  for (let i = 0; i < count; i++) {
    states[i] = buf[3 + i] !== 0;
  }
  return { states };
}

export function encodeBlocksBatch(updates: readonly BlockUpdateMsg[]): Uint8Array {
  const count = Math.min(updates.length, 65535);
  const buf = new Uint8Array(3 + count * 5);
  const dv = new DataView(buf.buffer);
  buf[0] = MSG_BLOCKS_BATCH;
  dv.setUint16(1, count, true);
  let off = 3;
  for (let i = 0; i < count; i++) {
    const u = updates[i];
    dv.setUint16(off, u.blockId & 0xffff, true);
    buf[off + 2] = Math.max(0, Math.min(255, Math.round(u.hp)));
    buf[off + 3] = u.broken ? 1 : 0;
    buf[off + 4] = Math.max(0, Math.min(255, Math.round(u.regenPct * 255)));
    off += 5;
  }
  return buf;
}

export function decodeBlocksBatch(buf: Uint8Array): BlockUpdateMsg[] | null {
  if (buf.byteLength < 3 || buf[0] !== MSG_BLOCKS_BATCH) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const count = dv.getUint16(1, true);
  if (buf.byteLength < 3 + count * 5) return null;
  const out: BlockUpdateMsg[] = new Array(count);
  let off = 3;
  for (let i = 0; i < count; i++) {
    out[i] = {
      blockId: dv.getUint16(off, true),
      hp: buf[off + 2],
      broken: buf[off + 3] !== 0,
      regenPct: buf[off + 4] / 255,
    };
    off += 5;
  }
  return out;
}
