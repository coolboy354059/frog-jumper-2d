'use strict';

// Tests for Frog Name devices + Frog Jumper Security (2026-12-27):
// linked devices on PIN-locked profiles, the device cap, PIN-only
// unlink, the OS-change security challenge, and the security-answer
// endpoint. Worker tests run the real worker code against an in-memory
// KV + gate object, in the same style as tier1-fixes.test.cjs; client
// tests extract the real functions from index-game.html.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');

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
      async delete(k) { store.delete(k); },
      async list({ prefix }) { const out = new Map(); for (const [k, v] of store) if (k.startsWith(prefix)) out.set(k, v); return out; },
      async setAlarm() {},
    },
    blockConcurrencyWhile(fn) { return fn(); },
    getWebSockets() { return []; },
  };
  const gateRoom = new FrogRoom(ctx, env);
  env.ROOMS = { idFromName: n => n, get() { return { fetch: (u, init) => gateRoom.fetch(new Request(u, init)) }; } };
  return { env, kv };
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

const PIN = '2468';
const DEV1 = { id: 'dev-laptop01', secret: 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6' };
const DEV2 = { id: 'dev-phone002', secret: '00112233445566778899aabbccddeeff' };
function devHeaders(dev, os, label, screen, ram) {
  const h = { 'x-frog-device': dev.id + ':' + dev.secret };
  if (os) h['x-frog-device-os'] = os;
  if (label) h['x-frog-device-label'] = label;
  if (screen !== undefined) h['x-frog-device-screen'] = screen;
  if (ram !== undefined) h['x-frog-device-ram'] = ram;
  return h;
}
function sha256hex(text) {
  return createHash('sha256').update(text).digest('hex');
}
async function makeLockedProfile(worker, env, name = 'DeviceFrog') {
  const res = await call(worker, env, 'POST', '/profile', { body: { name, pin: PIN, newPin: PIN, coins: 100, ts: Date.now() } });
  assert.equal(res.status, 200);
  return res;
}
async function registerDevice(worker, env, name, dev, os, label, screen, ram) {
  const res = await call(worker, env, 'GET', '/profile/' + encodeURIComponent(name), { headers: { 'x-frog-pin': PIN, ...devHeaders(dev, os, label, screen, ram) } });
  assert.equal(res.status, 200);
  return res;
}
async function setSecurity(worker, env, name = 'DeviceFrog') {
  const res = await call(worker, env, 'POST', '/profile', {
    body: {
      name, pin: PIN, coins: 100, ts: Date.now(),
      security: { q1: 'What is your favorite color?', a1: 'Blue', q2: "What is your pet's name?", a2: 'Froggy' },
    },
  });
  assert.equal(res.status, 200);
  return res;
}

test('devices: a PIN-proven request registers the presented device, secret stored hashed only', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env, kv } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  const res = await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows');
  assert.equal(res.body.devices.length, 1);
  assert.equal(res.body.devices[0].id, DEV1.id);
  assert.equal(res.body.devices[0].label, 'Edge on Windows');
  assert.equal(res.body.devices[0].os, 'Windows');
  assert.ok(!('secretHash' in res.body.devices[0]), 'the public device entry must not carry the secret hash');
  assert.ok(!JSON.stringify(res.body).includes(DEV1.secret), 'the raw secret must never be returned');
  const stored = JSON.parse(kv.get('profile:devicefrog'));
  assert.equal(stored.devices.length, 1);
  assert.equal(stored.devices[0].secretHash, sha256hex('frogjumper-device:' + DEV1.secret));
  assert.notEqual(stored.devices[0].secretHash, DEV1.secret);
});

test('devices: a linked device can read the locked profile without the PIN', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows');
  const res = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows', 'Edge on Windows') });
  assert.equal(res.status, 200);
  assert.equal(res.body.coins, 100);
  assert.equal(res.body.devices.length, 1);
});

test('devices: a wrong device secret is refused with the plain locked response', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const bad = { id: DEV1.id, secret: 'ffffffffffffffffffffffffffffffff' };
  const res = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(bad, 'Windows') });
  assert.equal(res.status, 403);
  assert.deepEqual(res.body, { name: 'DeviceFrog', pinRequired: true, pinSet: true });
});

test('devices: device auth never satisfies the owner gates', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env, 'coolboy354059');
  await registerDevice(__worker, env, 'coolboy354059', DEV1, 'Windows');
  const bans = await call(__worker, env, 'GET', '/bans?name=coolboy354059', { headers: devHeaders(DEV1, 'Windows') });
  assert.equal(bans.status, 403);
  assert.equal(bans.body.error, 'Owner PIN required.');
  const bansPin = await call(__worker, env, 'GET', '/bans?name=coolboy354059', { headers: { 'x-frog-pin': PIN } });
  assert.equal(bansPin.status, 200);
  const rows = Array(15).fill('0'.repeat(24));
  rows[14] = '5' + '0'.repeat(23);
  const publish = await call(__worker, env, 'POST', '/levels', {
    headers: devHeaders(DEV1, 'Windows'),
    body: { name: 'Sneaky', author: 'coolboy354059', g: rows.join('\n') },
  });
  assert.equal(publish.status, 403);
  assert.equal(publish.body.error, 'That author name is PIN-locked.');
});

test('devices: a device-proven write syncs, but cannot change the PIN or set security questions', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const write = await call(__worker, env, 'POST', '/profile', { headers: devHeaders(DEV1, 'Windows'), body: { name: 'DeviceFrog', coins: 150, ts: Date.now() } });
  assert.equal(write.status, 200);
  assert.equal(write.body.coins, 150);
  const pinGrab = await call(__worker, env, 'POST', '/profile', { headers: devHeaders(DEV1, 'Windows'), body: { name: 'DeviceFrog', coins: 150, ts: Date.now(), newPin: '9876' } });
  assert.equal(pinGrab.status, 200);
  const oldPin = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN } });
  assert.equal(oldPin.status, 200, 'the original PIN must still work');
  const newPin = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': '9876' } });
  assert.equal(newPin.status, 403, 'a device-only write must not have moved the PIN');
  const secGrab = await call(__worker, env, 'POST', '/profile', {
    headers: devHeaders(DEV1, 'Windows'),
    body: { name: 'DeviceFrog', coins: 150, ts: Date.now(), security: { q1: 'Q one?', a1: 'aa', q2: 'Q two?', a2: 'bb' } },
  });
  assert.equal(secGrab.status, 403, 'setting security questions with device auth alone must be refused');
});

test('devices: a stored secret hash is never rotated by presenting a different secret', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const rotated = { id: DEV1.id, secret: 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee' };
  const pinRead = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN, ...devHeaders(rotated, 'Windows') } });
  assert.equal(pinRead.status, 200, 'the PIN read itself still works');
  const withNew = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(rotated, 'Windows') });
  assert.equal(withNew.status, 403, 'the replacement secret must not take over the device slot');
  const withOld = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows') });
  assert.equal(withOld.status, 200, 'the original secret still owns the device slot');
});

test('devices: unlink needs the PIN, and an unlinked secret stops working', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const noPin = await call(__worker, env, 'POST', '/profile/DeviceFrog/devices/unlink', { body: { deviceId: DEV1.id } });
  assert.equal(noPin.status, 403);
  const stillThere = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows') });
  assert.equal(stillThere.status, 200, 'a failed unlink must not remove the device');
  const unlinked = await call(__worker, env, 'POST', '/profile/DeviceFrog/devices/unlink', { headers: { 'x-frog-pin': PIN }, body: { deviceId: DEV1.id } });
  assert.equal(unlinked.status, 200);
  assert.deepEqual(unlinked.body.devices, []);
  const gone = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows') });
  assert.equal(gone.status, 403, 'the unlinked secret must stop working');
});

test('devices: the 11th linked device is refused with 409', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  for (let i = 1; i <= 10; i++) {
    const dev = { id: 'dev-cap' + String(i).padStart(4, '0'), secret: String(i).padStart(32, '0') };
    const res = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN, ...devHeaders(dev, 'Windows') } });
    assert.equal(res.status, 200, 'device ' + i + ' should register');
  }
  const eleventh = { id: 'dev-cap0011', secret: '9'.repeat(32) };
  const res = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN, ...devHeaders(eleventh, 'Windows') } });
  assert.equal(res.status, 409);
  assert.match(res.body.error, /10 linked devices/);
});

test('devices: requests without device headers behave exactly as before', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  const lockedGet = await call(__worker, env, 'GET', '/profile/DeviceFrog');
  assert.equal(lockedGet.status, 403);
  assert.deepEqual(lockedGet.body, { name: 'DeviceFrog', pinRequired: true, pinSet: true });
  const lockedPost = await call(__worker, env, 'POST', '/profile', { body: { name: 'DeviceFrog', coins: 5, ts: Date.now() } });
  assert.equal(lockedPost.status, 403);
  assert.deepEqual(lockedPost.body, { error: 'That frog name is locked with a different PIN.', pinRequired: true });
  const open = await call(__worker, env, 'POST', '/profile', { body: { name: 'OpenFrog', coins: 42, ts: Date.now() } });
  assert.equal(open.status, 200);
  assert.ok(!('devices' in open.body), 'an unauthenticated-shape response gains no device field');
  const openGet = await call(__worker, env, 'GET', '/profile/OpenFrog');
  assert.equal(openGet.status, 200);
  assert.ok(!('devices' in openGet.body), 'an unlocked profile read gains no device field');
});

test('security: questions are set with the PIN, answers stored hashed and never returned', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env, kv } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  const res = await setSecurity(__worker, env);
  assert.deepEqual(res.body.security, { set: true, q1: 'What is your favorite color?', q2: "What is your pet's name?" });
  const read = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN } });
  assert.deepEqual(read.body.security, { set: true, q1: 'What is your favorite color?', q2: "What is your pet's name?" });
  for (const payload of [JSON.stringify(res.body), JSON.stringify(read.body)]) {
    assert.ok(!payload.includes('a1Hash') && !payload.includes('a2Hash'), 'answer hashes must never be returned');
    assert.ok(!payload.includes(sha256hex('frogjumper:devicefrog:answer:blue')), 'the answer hash value must never be returned');
  }
  const stored = JSON.parse(kv.get('profile:devicefrog'));
  assert.equal(stored.security.a1Hash, sha256hex('frogjumper:devicefrog:answer:blue'));
  assert.equal(stored.security.a2Hash, sha256hex('frogjumper:devicefrog:answer:froggy'));
  assert.ok(!JSON.stringify(stored.security).includes('"Blue"'), 'raw answers must not be stored');
});

test('security: an OS change on a linked device triggers a challenge instead of auth', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await setSecurity(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows');
  const res = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Android', 'Chrome on Android') });
  assert.equal(res.status, 403);
  assert.equal(res.body.securityCheck, true);
  assert.ok(['What is your favorite color?', "What is your pet's name?"].includes(res.body.question));
  assert.ok(!('coins' in res.body), 'a challenged read must not hand out the save');
});

test('security: a correct answer re-baselines the device and sync works again', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await setSecurity(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const challenged = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Android') });
  assert.equal(challenged.body.securityCheck, true);
  const answered = await call(__worker, env, 'POST', '/profile/DeviceFrog/security-answer', {
    headers: devHeaders(DEV1, 'Android'),
    body: { deviceId: DEV1.id, answer: 'blue' },
  });
  assert.equal(answered.status, 200);
  assert.equal(answered.body.ok, true);
  const after = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Android') });
  assert.equal(after.status, 200, 'the new OS now auths cleanly');
  assert.equal(after.body.devices[0].os, 'Android');
});

test('security: three wrong answers unlink the device', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await setSecurity(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Android') });
  const wrong1 = await call(__worker, env, 'POST', '/profile/DeviceFrog/security-answer', { headers: devHeaders(DEV1, 'Android'), body: { deviceId: DEV1.id, answer: 'purple' } });
  assert.equal(wrong1.status, 403);
  assert.equal(wrong1.body.triesLeft, 2);
  const wrong2 = await call(__worker, env, 'POST', '/profile/DeviceFrog/security-answer', { headers: devHeaders(DEV1, 'Android'), body: { deviceId: DEV1.id, answer: 'green' } });
  assert.equal(wrong2.body.triesLeft, 1);
  const wrong3 = await call(__worker, env, 'POST', '/profile/DeviceFrog/security-answer', { headers: devHeaders(DEV1, 'Android'), body: { deviceId: DEV1.id, answer: 'yellow' } });
  assert.equal(wrong3.status, 403);
  assert.equal(wrong3.body.unlinked, true);
  const gone = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows') });
  assert.equal(gone.status, 403, 'the unlinked device secret must stop working');
  const list = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN } });
  assert.deepEqual(list.body.devices, []);
});

test('security: an IP change alone never challenges, and the new IP is recorded', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await setSecurity(__worker, env);
  const first = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN, ...devHeaders(DEV1, 'Windows') }, ip: '1.1.1.1' });
  assert.equal(first.body.devices[0].lastIp, '1.1.1.1');
  const moved = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows'), ip: '2.2.2.2' });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.securityCheck, undefined);
  assert.equal(moved.body.devices[0].lastIp, '2.2.2.2');
});

test('security: an OS change with no questions set falls back to requiring the PIN', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const res = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Android') });
  assert.equal(res.status, 403);
  assert.equal(res.body.pinRequired, true);
  assert.equal(res.body.securityCheck, undefined);
});

test('security: PIN auth bypasses the challenge and silently re-baselines the device', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await setSecurity(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const pinRead = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN, ...devHeaders(DEV1, 'Android') } });
  assert.equal(pinRead.status, 200);
  assert.equal(pinRead.body.devices[0].os, 'Android', 'proving the PIN moves the OS baseline');
  const deviceRead = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Android') });
  assert.equal(deviceRead.status, 200);
});

test('security: answering with no live challenge is a 400, and an expired challenge is a 400', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env, kv } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await setSecurity(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows');
  const none = await call(__worker, env, 'POST', '/profile/DeviceFrog/security-answer', { headers: devHeaders(DEV1, 'Windows'), body: { deviceId: DEV1.id, answer: 'blue' } });
  assert.equal(none.status, 400);
  await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Android') });
  const stored = JSON.parse(kv.get('profile:devicefrog'));
  stored.deviceChallenge.expiresAt = Date.now() - 1000;
  kv.set('profile:devicefrog', JSON.stringify(stored));
  const expired = await call(__worker, env, 'POST', '/profile/DeviceFrog/security-answer', { headers: devHeaders(DEV1, 'Android'), body: { deviceId: DEV1.id, answer: 'blue' } });
  assert.equal(expired.status, 400);
});

test('client: the game carries the device identity, devices UI, security UI and challenge flow', () => {
  for (const needle of ['frogJumperDevice', 'x-frog-device', 'x-frog-device-os', 'LINKED DEVICES', 'FROG JUMPER SECURITY', '/devices/unlink', '/security-answer', 'securityCheck']) {
    assert.ok(html.includes(needle), 'index-game.html must include ' + needle);
  }
});

test('client: frogDeviceOs and frogDeviceLabel read the browser user agent', () => {
  const start = html.indexOf('function frogDeviceOs');
  const code = html.slice(start, html.indexOf('function makeFrogDevice', start));
  const build = (userAgent) => Function('navigator', code + ';return { frogDeviceOs, frogDeviceLabel }')({ userAgent });
  const edge = build('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0');
  assert.equal(edge.frogDeviceOs(), 'Windows');
  assert.equal(edge.frogDeviceLabel(), 'Edge on Windows');
  const android = build('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36');
  assert.equal(android.frogDeviceOs(), 'Android');
  assert.equal(android.frogDeviceLabel(), 'Chrome on Android');
  const iphone = build('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1');
  assert.equal(iphone.frogDeviceOs(), 'iOS');
  assert.equal(iphone.frogDeviceLabel(), 'Safari on iOS');
  const cros = build('Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36');
  assert.equal(cros.frogDeviceOs(), 'ChromeOS');
});

// ===== Screen size + RAM on linked devices (2026-12-28): informational
// fields reported by the client, sanitized by the worker, refreshed on
// later auths, and visible only on authenticated profile responses.

test('devices: screen size and RAM are saved at registration and returned in the authed devices list', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env, kv } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  const res = await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows', '1920x1080', '8');
  assert.equal(res.body.devices.length, 1);
  assert.equal(res.body.devices[0].screen, '1920x1080');
  assert.equal(res.body.devices[0].ram, '8');
  const stored = JSON.parse(kv.get('profile:devicefrog'));
  assert.equal(stored.devices[0].screen, '1920x1080');
  assert.equal(stored.devices[0].ram, '8');
});

test('devices: garbage or missing screen/RAM headers sanitize to unknown', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  const garbage = await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows', 'huge!!', 'lots');
  assert.equal(garbage.body.devices[0].screen, 'unknown');
  assert.equal(garbage.body.devices[0].ram, 'unknown');
  const missing = await registerDevice(__worker, env, 'DeviceFrog', DEV2, 'Android', 'Chrome on Android');
  const dev2 = missing.body.devices.find((d) => d.id === DEV2.id);
  assert.equal(dev2.screen, 'unknown');
  assert.equal(dev2.ram, 'unknown');
});

test('devices: screen and RAM refresh on a later auth, and an unknown report never erases a known value', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows', '1920x1080', '8');
  // A later device-secret auth with new hardware info updates the record.
  const moved = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows', 'Edge on Windows', '2560x1440', '16') });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.devices[0].screen, '2560x1440');
  assert.equal(moved.body.devices[0].ram, '16');
  // A later auth that reports nothing (older client) keeps the values.
  const silent = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows', 'Edge on Windows') });
  assert.equal(silent.status, 200);
  assert.equal(silent.body.devices[0].screen, '2560x1440');
  assert.equal(silent.body.devices[0].ram, '16');
  // A PIN-proven auth refreshes them too.
  const pinAuth = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: { 'x-frog-pin': PIN, ...devHeaders(DEV1, 'Windows', 'Edge on Windows', '1366x768', '4') } });
  assert.equal(pinAuth.status, 200);
  assert.equal(pinAuth.body.devices[0].screen, '1366x768');
  assert.equal(pinAuth.body.devices[0].ram, '4');
});

test('devices: unauthed profile responses contain no screen or RAM fields', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows', '1920x1080', '8');
  // Locked profile, no credentials: the plain locked shape, nothing more.
  const locked = await call(__worker, env, 'GET', '/profile/DeviceFrog');
  assert.equal(locked.status, 403);
  assert.deepEqual(locked.body, { name: 'DeviceFrog', pinRequired: true, pinSet: true });
  assert.ok(!JSON.stringify(locked.body).includes('screen'));
  assert.ok(!JSON.stringify(locked.body).includes('1920x1080'));
  // A profile with no PIN at all: public shape, no devices list at all.
  const open = await call(__worker, env, 'POST', '/profile', { body: { name: 'OpenFrog', coins: 5, ts: Date.now() } });
  assert.equal(open.status, 200);
  const openGet = await call(__worker, env, 'GET', '/profile/OpenFrog');
  assert.equal(openGet.status, 200);
  assert.ok(!('devices' in openGet.body));
  assert.ok(!JSON.stringify(openGet.body).includes('screen'));
});

test('security: a screen or RAM change alone never triggers a challenge', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await makeLockedProfile(__worker, env);
  await setSecurity(__worker, env);
  await registerDevice(__worker, env, 'DeviceFrog', DEV1, 'Windows', 'Edge on Windows', '1920x1080', '8');
  // Same OS, different screen + RAM: still a clean device auth.
  const res = await call(__worker, env, 'GET', '/profile/DeviceFrog', { headers: devHeaders(DEV1, 'Windows', 'Edge on Windows', '3840x2160', '32') });
  assert.equal(res.status, 200);
  assert.equal(res.body.securityCheck, undefined);
  assert.equal(res.body.devices[0].screen, '3840x2160');
  assert.equal(res.body.devices[0].ram, '32');
});

test('client: the game sends the screen/RAM device headers and shows them in the devices list', () => {
  for (const needle of ['x-frog-device-screen', 'x-frog-device-ram', 'frogDeviceScreen', 'frogDeviceRam', 'GB RAM', 'RAM unknown', 'Screen unknown', 'navigator.deviceMemory']) {
    assert.ok(html.includes(needle), 'index-game.html must include ' + needle);
  }
});

test('client: frogDeviceScreen and frogDeviceRam read the real browser values', () => {
  const start = html.indexOf('function frogDeviceScreen');
  const code = html.slice(start, html.indexOf('function frogDeviceHeaders', start));
  const build = (screen, navigator) => Function('screen', 'navigator', code + ';return { frogDeviceScreen, frogDeviceRam }')(screen, navigator);
  const full = build({ width: 1920, height: 1080 }, { deviceMemory: 8 });
  assert.equal(full.frogDeviceScreen(), '1920x1080');
  assert.equal(full.frogDeviceRam(), '8');
  const half = build({ width: 1366, height: 768 }, { deviceMemory: 0.5 });
  assert.equal(half.frogDeviceScreen(), '1366x768');
  assert.equal(half.frogDeviceRam(), '0.5');
  const noMem = build({ width: 800, height: 600 }, {});
  assert.equal(noMem.frogDeviceScreen(), '800x600');
  assert.equal(noMem.frogDeviceRam(), 'unknown');
  const broken = build(null, { deviceMemory: 'lots' });
  assert.equal(broken.frogDeviceScreen(), 'unknown');
  assert.equal(broken.frogDeviceRam(), 'unknown');
});
