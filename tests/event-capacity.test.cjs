'use strict';

// Tests for the Big Frog Drop room-capacity change (2026-12-29): outside
// the event window the room cap stays exactly 10, and inside the window
// there is NO cap at all — joins are never rejected for fullness, and the
// worker reports capacity 0 ("no limit", rendered as ∞ by the client)
// because an infinite value cannot travel in JSON. The window is checked
// against worker time (UTC), so these tests freeze Date.now to stand
// inside and outside the window deterministically. Worker code runs for
// real against an in-memory KV + gate object, in the same style as
// devices.test.cjs.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const workerSrc = read('worker/index.js');
const html = read('index-game.html');

function loadWorker() {
  const deps = workerSrc.slice(0, workerSrc.indexOf('export default'));
  const def = workerSrc.slice(workerSrc.indexOf('export default'), workerSrc.indexOf('export class FrogRoom')).replace('export default', 'const __worker =');
  const roomClass = workerSrc.slice(workerSrc.indexOf('export class FrogRoom')).replace('export class FrogRoom', 'class FrogRoom');
  return Function(deps + def + roomClass + ';return {__worker, FrogRoom, roomCapacity, reportedCapacity, frogDropEventActive, frogDropWaitingOpen, frogDropWaitingOnly}')();
}

function makeEnv(FrogRoom) {
  const kv = new Map();
  const env = {
    ALLOWED_ORIGINS: 'https://coolboy354059.github.io',
    LEVELS: {
      async get(k) { return kv.has(k) ? kv.get(k) : null; },
      async put(k, v) { kv.set(k, v); },
      async delete(k) { kv.delete(k); },
    },
  };
  const store = new Map();
  const ctx = {
    storage: {
      async get(k) { return store.get(k); },
      async put(k, v) { if (typeof k === 'object') { for (const [key, value] of Object.entries(k)) store.set(key, value); } else store.set(k, v); },
      async delete(k) { store.delete(k); },
      async list({ prefix }) { const out = new Map(); for (const [k, v] of store) if (k.startsWith(prefix)) out.set(k, v); return out; },
      async setAlarm() {},
    },
    blockConcurrencyWhile(fn) { return fn(); },
    getWebSockets() { return []; },
  };
  const gateRoom = new FrogRoom(ctx, env);
  env.ROOMS = { idFromName: n => n, get() { return { fetch: (u, init) => gateRoom.fetch(new Request(u, init)) }; } };
  return { env, kv, room: gateRoom, ctx };
}

const ORIGIN = { Origin: 'https://coolboy354059.github.io', 'content-type': 'application/json' };
async function call(worker, env, method, pathName, { body, headers = {}, ip } = {}) {
  const h = { ...ORIGIN, ...headers };
  if (ip) h['CF-Connecting-IP'] = ip;
  const init = { method, headers: h };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await worker.fetch(new Request('https://worker.test' + pathName, init), env);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

// The event window is 2027-01-01T03:00:00Z -> 2027-01-01T05:45:00Z.
// The waiting room opens earlier, at 2026-12-31T21:00:00Z (4 PM ET).
const BEFORE_WINDOW = Date.parse('2026-12-29T00:00:00Z');
const IN_WINDOW = Date.parse('2027-01-01T04:00:00Z');
const AFTER_WINDOW = Date.parse('2027-01-01T06:00:00Z');
const JUST_BEFORE_WAITING = Date.parse('2026-12-31T20:59:00Z');
const IN_WAITING = Date.parse('2027-01-01T02:00:00Z');

function freezeNow(ms) {
  const real = Date.now;
  Date.now = () => ms;
  return () => { Date.now = real; };
}

async function createRoom(worker, env, ip) {
  const res = await call(worker, env, 'POST', '/api/rooms', { body: { mode: 'level' }, ip });
  assert.equal(res.status, 201);
  return res.body;
}

async function join(worker, env, code, i) {
  // A fresh IP per join keeps the per-IP join limiter (10/min, max 3
  // pending tickets) out of this test — capacity is what is on trial.
  const ip = '10.1.' + (i >> 8) + '.' + (i & 255);
  return call(worker, env, 'POST', '/api/rooms/' + code + '/join', {
    body: { name: 'Guest' + i, mode: 'level' },
    ip,
  });
}

test('capacity function: 10 outside the window, unlimited inside', () => {
  const { roomCapacity, reportedCapacity, frogDropEventActive } = loadWorker();
  assert.equal(frogDropEventActive(BEFORE_WINDOW), false);
  assert.equal(frogDropEventActive(IN_WINDOW), true);
  assert.equal(frogDropEventActive(AFTER_WINDOW), false);
  // Window edges: start is inclusive, end is exclusive.
  assert.equal(frogDropEventActive(Date.parse('2027-01-01T03:00:00Z')), true);
  assert.equal(frogDropEventActive(Date.parse('2027-01-01T05:45:00Z')), false);
  assert.equal(roomCapacity(BEFORE_WINDOW), 10);
  assert.equal(roomCapacity(IN_WINDOW), Infinity);
  assert.equal(roomCapacity(AFTER_WINDOW), 10);
  // Responses report the finite cap, or 0 for "no limit".
  assert.equal(reportedCapacity(BEFORE_WINDOW), 10);
  assert.equal(reportedCapacity(IN_WINDOW), 0);
});

test('outside the window the 11th join is rejected as full', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  const unfreeze = freezeNow(BEFORE_WINDOW);
  try {
    const room = await createRoom(__worker, env, '10.0.0.1');
    assert.equal(room.capacity, 10);
    for (let i = 1; i <= 10; i++) {
      const res = await join(__worker, env, room.code, i);
      assert.equal(res.status, 200, 'join ' + i + ' should succeed');
      assert.equal(res.body.capacity, 10);
    }
    const eleventh = await join(__worker, env, room.code, 11);
    assert.equal(eleventh.status, 409);
    assert.match(eleventh.body.error, /room is full/i);
  } finally {
    unfreeze();
  }
});

test('inside the window joins past 999 are accepted and report no limit', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  const unfreeze = freezeNow(IN_WINDOW);
  try {
    const room = await createRoom(__worker, env, '10.0.0.1');
    assert.equal(room.capacity, 0, 'create response reports 0 = no limit during the event');
    let last = null;
    for (let i = 1; i <= 1005; i++) {
      last = await join(__worker, env, room.code, i);
      assert.equal(last.status, 200, 'join ' + i + ' inside the window should succeed');
    }
    assert.equal(last.body.capacity, 0, 'join response reports 0 = no limit during the event');
  } finally {
    unfreeze();
  }
});

test('waiting room: cap lifts at 4 PM ET but the event itself stays off until 10 PM', () => {
  const { roomCapacity, reportedCapacity, frogDropEventActive, frogDropWaitingOpen, frogDropWaitingOnly } = loadWorker();
  // One minute before the waiting open, everything is still normal.
  assert.equal(frogDropWaitingOpen(JUST_BEFORE_WAITING), false);
  assert.equal(roomCapacity(JUST_BEFORE_WAITING), 10);
  // From 4 PM ET the waiting is open: no room cap through the event end.
  assert.equal(frogDropWaitingOpen(Date.parse('2026-12-31T21:00:00Z')), true);
  assert.equal(frogDropWaitingOpen(IN_WAITING), true);
  assert.equal(frogDropWaitingOpen(IN_WINDOW), true);
  assert.equal(frogDropWaitingOpen(AFTER_WINDOW), false);
  assert.equal(roomCapacity(IN_WAITING), Infinity);
  assert.equal(reportedCapacity(IN_WAITING), 0);
  // Waiting-only is exactly the span before the party starts.
  assert.equal(frogDropWaitingOnly(IN_WAITING), true);
  assert.equal(frogDropWaitingOnly(IN_WINDOW), false);
  assert.equal(frogDropWaitingOnly(BEFORE_WINDOW), false);
  // The event itself (stomp, skin, race rewards) is still off while waiting.
  assert.equal(frogDropEventActive(IN_WAITING), false);
  assert.equal(frogDropEventActive(IN_WINDOW), true);
});

test('during the waiting period joins past 10 are accepted and report no limit', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  const unfreeze = freezeNow(IN_WAITING);
  try {
    const room = await createRoom(__worker, env, '10.0.0.1');
    assert.equal(room.capacity, 0, 'create response reports 0 = no limit while waiting');
    for (let i = 1; i <= 15; i++) {
      const res = await join(__worker, env, room.code, i);
      assert.equal(res.status, 200, 'waiting join ' + i + ' should succeed');
      assert.equal(res.body.capacity, 0);
    }
  } finally {
    unfreeze();
  }
});

test('during the waiting period the host cannot start the race early', async () => {
  const { FrogRoom } = loadWorker();
  const { room, ctx } = makeEnv(FrogRoom);
  const sent = [];
  const player = { joined: true, host: true, playerId: 'p1', name: 'HostFrog' };
  const ws = {
    serializeAttachment(v) { this._att = v; },
    deserializeAttachment() { return player; },
    send(s) { sent.push(JSON.parse(s)); },
  };
  ctx.getWebSockets = () => [ws];
  const unfreeze = freezeNow(IN_WAITING);
  try {
    await room.webSocketMessage(ws, JSON.stringify({ type: 'start-race' }));
    assert.equal(room.raceStart, null, 'race must not start during the waiting period');
    assert.ok(sent.some(m => m.type === 'race-waiting'), 'host is told the room is still waiting');
    assert.ok(!sent.some(m => m.type === 'race-start'), 'no race-start broadcast while waiting');
  } finally {
    unfreeze();
  }
  // Once the party starts, the same host start goes through.
  const unfreeze2 = freezeNow(IN_WINDOW);
  try {
    sent.length = 0;
    await room.webSocketMessage(ws, JSON.stringify({ type: 'start-race' }));
    assert.ok(Number.isFinite(room.raceStart), 'race starts once the event window opens');
    assert.ok(sent.some(m => m.type === 'race-start'), 'race-start broadcast at the party');
  } finally {
    unfreeze2();
  }
});

test('client renders the unlimited sentinel as an infinity sign', () => {
  assert.ok(html.includes("message.capacity>=0"), 'client accepts capacity 0 in the welcome message');
  assert.ok(html.includes("multiplayerCapacity>0?multiplayerCapacity:'∞'"), 'HUD shows ∞ when capacity is 0');
});
