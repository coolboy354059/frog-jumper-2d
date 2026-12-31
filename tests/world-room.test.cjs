'use strict';

// World room tests (2026-12-31): while the Big Frog Drop window is open,
// a room create that asks for the fixed code PARTY1 always returns that
// same code — the first frog creates the room (201), everyone after gets
// it back (200) — so the whole world lands in ONE room. Outside the
// window the fixed code is ignored and creates stay random, as before.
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
  return Function(deps + def + roomClass + ';return {__worker, FrogRoom}')();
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
      async delete(k) { if (Array.isArray(k)) { for (const key of k) store.delete(key); } else store.delete(k); },
      async list({ prefix }) { const out = new Map(); for (const [k, v] of store) if (k.startsWith(prefix)) out.set(k, v); return out; },
      async setAlarm() {},
    },
    blockConcurrencyWhile(fn) { return fn(); },
    getWebSockets() { return []; },
  };
  const rooms = new Map();
  env.ROOMS = {
    idFromName: n => n,
    get(name) {
      if (!rooms.has(name)) rooms.set(name, new FrogRoom(ctx, env));
      const room = rooms.get(name);
      return { fetch: (u, init) => room.fetch(new Request(u, init)) };
    },
  };
  return { env };
}

const ORIGIN = { Origin: 'https://coolboy354059.github.io', 'content-type': 'application/json' };
async function call(worker, env, method, pathName, { body, ip } = {}) {
  const h = { ...ORIGIN };
  if (ip) h['CF-Connecting-IP'] = ip;
  const init = { method, headers: h };
  if (body !== undefined) init.body = JSON.stringify(body);
  const res = await worker.fetch(new Request('https://worker.test' + pathName, init), env);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const IN_WAITING = Date.parse('2026-12-31T22:30:00Z'); // 5:30 PM ET
const BEFORE = Date.parse('2026-12-29T00:00:00Z');
function freezeNow(ms) { const real = Date.now; Date.now = () => ms; return () => { Date.now = real; }; }

test('in the window, PARTY1 create returns the same code twice and both frogs join it', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  const unfreeze = freezeNow(IN_WAITING);
  try {
    const first = await call(__worker, env, 'POST', '/api/rooms', { body: { mode: 'level', code: 'PARTY1' }, ip: '10.0.0.1' });
    assert.equal(first.status, 201);
    assert.equal(first.body.code, 'PARTY1');
    const second = await call(__worker, env, 'POST', '/api/rooms', { body: { mode: 'level', code: 'PARTY1' }, ip: '10.0.0.2' });
    assert.equal(second.status, 200);
    assert.equal(second.body.code, 'PARTY1');
    const j1 = await call(__worker, env, 'POST', '/api/rooms/PARTY1/join', { body: { name: 'Alpha', mode: 'level' }, ip: '10.0.1.1' });
    assert.equal(j1.status, 200);
    assert.ok(j1.body.token);
    const j2 = await call(__worker, env, 'POST', '/api/rooms/PARTY1/join', { body: { name: 'Bravo', mode: 'level' }, ip: '10.0.1.2' });
    assert.equal(j2.status, 200);
    assert.ok(j2.body.token);
  } finally { unfreeze(); }
});

test('outside the window, asking for PARTY1 just makes a normal random room', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  const unfreeze = freezeNow(BEFORE);
  try {
    const res = await call(__worker, env, 'POST', '/api/rooms', { body: { mode: 'level', code: 'PARTY1' }, ip: '10.0.0.1' });
    assert.equal(res.status, 201);
    assert.notEqual(res.body.code, 'PARTY1');
    assert.match(res.body.code, /^[A-HJ-NP-Z2-9]{6}$/);
  } finally { unfreeze(); }
});

test('client shows the world room button wired to PARTY1', () => {
  assert.ok(html.includes("code:'PARTY1'"));
  assert.ok(html.includes('JOIN THE WORLD ROOM'));
});
