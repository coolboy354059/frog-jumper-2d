'use strict';

// Regression tests for the Tier 1 bug batch (2026-12-26): #104, #105,
// #106, #107, #116, #119. Worker tests run the real worker code against
// an in-memory KV + gate object, in the same style as
// open-issues.test.cjs; client tests extract the real functions from
// index-game.html.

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
async function post(worker, env, pathName, body, ip) {
  const headers = { ...ORIGIN };
  if (ip) headers['CF-Connecting-IP'] = ip;
  const res = await worker.fetch(new Request('https://worker.test' + pathName, { method: 'POST', headers, body: JSON.stringify(body) }), env);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}
async function get(worker, env, pathName) {
  const res = await worker.fetch(new Request('https://worker.test' + pathName, { headers: ORIGIN }), env);
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

const GRID = Array.from({ length: 15 }, (_, r) => (r === 14 ? '111111111111111111111111' : '000000000000000000000005')).join('\n');

test('#119 a far-future timestamp cannot brick a PIN-less profile', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env, kv } = makeEnv(FrogRoom);
  await post(__worker, env, '/profile', { name: 'Victim', coins: 500, ts: Date.now() });
  await post(__worker, env, '/profile', { name: 'Victim', coins: 0, ts: 9999999999999 }, '6.6.6.6');
  const stored = JSON.parse(kv.get('profile:victim'));
  assert.ok(stored.updatedAt <= Date.now() + 10 * 60 * 1000, 'stored stamp must stay near server time');
  assert.equal(stored.coins, 500, 'the attack must not wipe the balance');
  const legit = await post(__worker, env, '/profile', { name: 'Victim', coins: 550, ts: Date.now() });
  assert.notEqual(legit.body.stale, true, 'a normal write right after the attack must be accepted');
  assert.equal(legit.body.coins, 550);
});

test('#119 an already-bricked profile heals on the next normal write', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env, kv } = makeEnv(FrogRoom);
  kv.set('profile:oldvictim', JSON.stringify({ name: 'OldVictim', coins: 300, shop: null, achievements: null, pinHash: null, updatedAt: 9999999999999 }));
  const healed = await post(__worker, env, '/profile', { name: 'OldVictim', coins: 350, ts: Date.now() });
  assert.notEqual(healed.body.stale, true);
  assert.equal(healed.body.coins, 350);
});

test('#104 spent coins cannot resurrect through a stale device sync', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  const shopBefore = { ownedSkins: ['red'], ownedHats: [], equippedSkin: 'red', equippedHat: 'none' };
  const shopAfter = { ownedSkins: ['red', 'gold'], ownedHats: [], equippedSkin: 'gold', equippedHat: 'none' };
  await post(__worker, env, '/profile', { name: 'Buyer', coins: 1001, shop: shopBefore, ts: Date.now() });
  // Device A buys the 300-coin Golden Froggy skin.
  await post(__worker, env, '/profile', { name: 'Buyer', coins: 701, coinsSpent: 300, shop: shopAfter, ts: Date.now() });
  // Stale device B syncs its pre-purchase state.
  const stale = await post(__worker, env, '/profile', { name: 'Buyer', coins: 1001, coinsSpent: 0, shop: shopBefore, ts: Date.now() });
  assert.equal(stale.body.coins, 701, 'the purchase must stay paid');
  assert.ok(stale.body.shop.ownedSkins.includes('gold'), 'the purchased skin must survive');
  // B earns 50 more coins (its local balance was 1001, so it syncs 1051).
  const earned = await post(__worker, env, '/profile', { name: 'Buyer', coins: 1051, coinsSpent: 0, shop: shopBefore, ts: Date.now() });
  assert.equal(earned.body.coins, 751, 'new earnings still add on top of the merged counters');
});

test('#105 a PIN can be removed with the current PIN, and only with it', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  await post(__worker, env, '/profile', { name: 'Pinned', coins: 100, newPin: '2468', ts: Date.now() });
  assert.equal((await get(__worker, env, '/profile/Pinned')).status, 403, 'profile starts locked');
  const wrong = await post(__worker, env, '/profile', { name: 'Pinned', coins: 100, pin: '9999', removePin: true, ts: Date.now() });
  assert.equal(wrong.status, 403, 'removal with a wrong PIN is refused');
  const removed = await post(__worker, env, '/profile', { name: 'Pinned', coins: 100, pin: '2468', removePin: true, ts: Date.now() });
  assert.equal(removed.status, 200);
  assert.equal(removed.body.pinSet, false, 'the lock is cleared');
  const open = await get(__worker, env, '/profile/Pinned');
  assert.equal(open.status, 200, 'profile loads with no PIN after removal');
  assert.equal(open.body.coins, 100);
});

test('#116 level publishing is rate-limited per network and author', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env } = makeEnv(FrogRoom);
  assert.equal((await post(__worker, env, '/levels', { name: 'Real Level', author: 'RealKid', g: GRID }, '1.1.1.1')).status, 201);
  let blocked = false;
  for (let i = 0; i < 20 && !blocked; i++) {
    blocked = (await post(__worker, env, '/levels', { name: 'Spam ' + i, author: 'Spammer', g: GRID }, '6.6.6.6')).status === 429;
  }
  assert.ok(blocked, 'a spam burst must hit the rate limit');
  assert.equal((await post(__worker, env, '/levels', { name: 'Another Real', author: 'OtherKid', g: GRID }, '2.2.2.2')).status, 201, 'other players can still publish');
  const list = await get(__worker, env, '/levels');
  assert.ok(list.body.levels.some(l => l.name === 'Real Level'), 'the real level stays in the Finder index');
});

test('#107 a future-dated cloud stamp does not swallow a normal write', async () => {
  const { __worker, FrogRoom } = loadWorker();
  const { env, kv } = makeEnv(FrogRoom);
  kv.set('profile:skewed', JSON.stringify({ name: 'Skewed', coins: 200, shop: null, achievements: null, pinHash: null, updatedAt: Date.now() + 24 * 3600 * 1000 }));
  const res = await post(__worker, env, '/profile', { name: 'Skewed', coins: 260, ts: Date.now() });
  assert.notEqual(res.body.stale, true);
  assert.equal(res.body.coins, 260);
});

test('#106 cleanFrogName never splits an emoji surrogate pair', () => {
  const start = html.indexOf('function cleanFrogName');
  const code = html.slice(start, html.indexOf('function getFrogName', start));
  const cleanFrogName = Function(code + ';return cleanFrogName')();
  const cleaned = cleanFrogName('A'.repeat(15) + '\uD83D\uDC38');
  assert.doesNotThrow(() => encodeURIComponent(cleaned));
  assert.ok([...cleaned].length <= 16);
});

test('#107 the client does not count a stale:true reply as synced', async () => {
  const start = html.indexOf('let lastCloudSyncJson');
  const code = html.slice(start, html.indexOf('function applyCloudShop', start));
  let fetchCalls = 0;
  const api = Function('fetchImpl', `
    let walletCoins = 700;
    const MULTIPLAYER_API = 'https://worker.test';
    const getFrogName = () => 'SyncFrog';
    const getFrogPin = () => '';
    const getCoinsSpent = () => 0;
    const saveWallet = () => true;
    const applyCloudShop = () => {};
    const applyCloudAchievements = () => {};
    const cloudShopSnapshot = () => ({ ownedSkins: ['red'], ownedHats: [], equippedSkin: 'red', equippedHat: 'none' });
    const cloudAchievementSnapshot = () => ({ earned: [], coinsCollected: 0, platformsLanded: 0, visitedPlatforms: [] });
    const fetch = (...args) => fetchImpl(...args);
    ${code}
    return { syncProfileToCloud, getLastCloudSyncJson: () => lastCloudSyncJson };
  `)(async () => {
    fetchCalls++;
    return { ok: true, status: 200, json: async () => ({ name: 'SyncFrog', coins: 700, shop: null, achievements: null, pinSet: false, stale: true }) };
  });
  await api.syncProfileToCloud();
  assert.equal(api.getLastCloudSyncJson(), '', 'a stale reply must leave the sync dirty');
  await api.syncProfileToCloud();
  assert.equal(fetchCalls, 2, 'the next sync retries the same changes');
});
