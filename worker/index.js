/**
 * Frog Jumper multiplayer — room-based presence using SQLite Durable Objects.
 * Up to ten players share a room and stream their frog positions over WebSockets.
 */
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PLAYERS = 10;
const MAX_NAME_LENGTH = 16;
const TICKET_TTL_MS = 60_000;
const JOIN_RATE_WINDOW_MS = 60_000;
const JOIN_RATE_MAX_PER_IP = MAX_PLAYERS;
const MAX_PENDING_TICKETS_PER_IP = 3;
const ROOM_IDLE_TTL_MS = 6 * 60 * 60 * 1000;
const ALLOWED_MODES = new Set(["level", "race", "boss", "infinite"]);
const ALLOWED_SKINS = new Set(["red","jupiter","ocean","gold","ninja","car","spiky","longneck","glider","fishbone","bigeyes","mouse","bear","longbeak","bunny","boxbot","kitty","chick","alien","poppy","usflag","rainbow","popcorn","flowerpot","dinosaur","bee","king","baggy","kiera","teo","buff","steve","astronaut","pirate","wizard","superhero","galaxy","snow","lava","axolotl","panda","robot"]);
const ALLOWED_HATS = new Set(["none","black","tv"]);
const CRASH_LOG_NAME = "__crashlog__";
const MAX_CRASHES = 100;
const MAX_CRASH_MESSAGE = 300;
const MAX_CRASH_SOURCE = 200;
const MAX_CRASH_STACK = 1000;
const CRASH_RATE_WINDOW_MS = 60_000;
const CRASH_RATE_MAX = 20;
const CREATE_RATE_WINDOW_MS = 60_000;
const CREATE_RATE_MAX_PER_IP = 10;
function cleanCrash(body) {
  const line = Number(body.line), col = Number(body.col);
  return {
    message: String(body.message || "Unknown error").slice(0, MAX_CRASH_MESSAGE),
    source: String(body.source || "").slice(0, MAX_CRASH_SOURCE),
    line: Number.isFinite(line) ? Math.max(0, Math.floor(line)) : 0,
    col: Number.isFinite(col) ? Math.max(0, Math.floor(col)) : 0,
    stack: String(body.stack || "").slice(0, MAX_CRASH_STACK),
    page: body.page === "index" ? "index" : "index-game",
  };
}
function cleanSkin(value) { return ALLOWED_SKINS.has(value) ? value : "red"; }
function cleanHat(value) { return ALLOWED_HATS.has(value) ? value : "none"; }

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}
function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  if (!origin) return true;
  const allowed = (env.ALLOWED_ORIGINS || "https://coolboy354059.github.io").split(",").map(v => v.trim());
  return allowed.includes(origin);
}
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const allowed = (env.ALLOWED_ORIGINS || "https://coolboy354059.github.io").split(",").map(v => v.trim());
  const headers = {
    "access-control-allow-methods": "GET,POST,OPTIONS",
    // x-frog-pin must be listed or browsers block the PIN-header fetches
    // (profile load + owner ban list) at the CORS preflight (2026-12-15).
    "access-control-allow-headers": "content-type, x-frog-pin",
    "access-control-max-age": "86400",
    "vary": "Origin",
  };
  if (allowed.includes(origin)) headers["access-control-allow-origin"] = origin;
  return headers;
}
function makeCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, byte => ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length]).join("");
}
function cleanName(value) {
  return cleanNameText(value) || "Frog";
}
// Truncate by code points, not UTF-16 units (2026-12-26, #106): slicing
// units can split an emoji's surrogate pair and leave a lone surrogate
// in the stored name, which breaks URL encoding on the client.
function cleanNameText(value) {
  return [...String(value || "").replace(/[<>\u0000-\u001f]/g, "").trim()].slice(0, MAX_NAME_LENGTH).join("");
}
async function readJsonObject(request) {
  const body = await request.json().catch(() => null);
  return body !== null && typeof body === "object" && !Array.isArray(body) ? body : null;
}

// ===== Creator levels (Cloudflare KV storage, binding LEVELS) =====
// Levels are a 24x15 grid string (15 rows of block codes 0-7) plus optional
// trigger programs. Published levels live under "level:<id>"; a newest-first
// index of {id,name,author,createdAt} lives under "levels:index" so the
// in-game level finder needs only one read.
// ===== Owner + bans (2026-12-14): the frog name coolboy354059 is the game
// owner. Ownership is proven with the frog-name PIN: the profile's stored
// PIN hash (see /profile) decides. Bans live in the LEVELS KV namespace:
// "ban:name:<lowercase name>" and "ban:ip:<sha256 of the ip>" records plus
// a "bans:index" list for the owner's panel. The owner can never be banned.
const OWNER_NAME = "coolboy354059";
async function hashFrogPin(name, pin) {
  const data = new TextEncoder().encode("frogjumper:" + name.toLowerCase() + ":" + pin);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function validPinFormat(value) {
  return typeof value === "string" && /^\d{4}$/.test(value);
}
async function ipBanHash(ip) {
  const data = new TextEncoder().encode("frogjumper-ip:" + String(ip || "unknown"));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function isOwnerRequest(env, name, pin, ip) {
  if (!env.LEVELS || !name || name.toLowerCase() !== OWNER_NAME || !validPinFormat(pin)) return false;
  const raw = await env.LEVELS.get("profile:" + OWNER_NAME);
  if (!raw) return false;
  try {
    const profile = JSON.parse(raw);
    const ok = Boolean(profile.pinHash) && (await hashFrogPin(OWNER_NAME, pin)) === profile.pinHash;
    if (!ip) return ok;
    if (ok) {
      // The real owner always gets in, and a correct PIN clears the
      // brute-force counters (even mid-lockout).
      await pinRecordSuccess(env, name, ip);
      return true;
    }
    if ((await pinLocked(env, name, ip)) || (await pinNameLocked(env, name, ip))) return false;
    await pinRecordFail(env, name, ip);
    return false;
  } catch { return false; }
}
async function readBanIndex(env) {
  try {
    const parsed = JSON.parse(await env.LEVELS.get("bans:index"));
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}
async function writeBan(env, entry) {
  await env.LEVELS.put(entry.key, JSON.stringify({ by: OWNER_NAME, at: entry.at, name: entry.name || "" }));
  const index = (await readBanIndex(env)).filter((e) => e.key !== entry.key);
  index.push({ kind: entry.kind, key: entry.key, name: entry.name || "", at: entry.at });
  await env.LEVELS.put("bans:index", JSON.stringify(index.slice(-200)));
}
async function removeBan(env, key) {
  await env.LEVELS.delete(key);
  const index = (await readBanIndex(env)).filter((e) => e.key !== key);
  await env.LEVELS.put("bans:index", JSON.stringify(index));
}

// PIN brute-force gate (2026-12-14): wrong-PIN tries are counted per
// name + network in the singleton Durable Object (see /pin-gate below).
// 8 wrong tries inside 10 minutes locks that name+network out; a correct
// PIN clears the counter. Keyed by network too, so an attacker locks out
// only themselves, never the real owner on another connection.
const PIN_FAIL_WINDOW_MS = 10 * 60 * 1000;
const PIN_FAIL_MAX = 8;
// Second layer: wrong tries counted across ALL networks for one name.
// A rotating-network attacker still hits this wall; the real owner is
// never stopped by it because a correct PIN clears both counters.
const PIN_NAME_FAIL_MAX = 30;
// Profile timestamp trust (2026-12-26, fixes #119): client clocks can be
// wrong, and anyone can POST a made-up ts. A profile stamp is only trusted
// up to this far ahead of the server clock; anything further out is
// clamped (for new writes) or distrusted (for stored stamps), so a
// far-future stamp can never lock a profile into stale:true forever.
const MAX_PROFILE_TS_SKEW_MS = 5 * 60 * 1000;
async function pinGateCall(env, op, name, ip) {
  if (!env.ROOMS) return {};
  try {
    const gate = env.ROOMS.get(env.ROOMS.idFromName(CRASH_LOG_NAME));
    const r = await gate.fetch("https://room.internal/pin-gate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ op, name: String(name || "").toLowerCase(), ip: String(ip || "unknown").slice(0, 64) }),
    });
    return await r.json().catch(() => ({}));
  } catch { return {}; }
}
async function pinLocked(env, name, ip) {
  return (await pinGateCall(env, "check", name, ip)).locked === true;
}
async function pinNameLocked(env, name, ip) {
  return (await pinGateCall(env, "check", name, ip)).nameLocked === true;
}
function pinRecordFail(env, name, ip) { return pinGateCall(env, "fail", name, ip); }
function pinRecordSuccess(env, name, ip) { return pinGateCall(env, "success", name, ip); }

// Level publish rate limit (2026-12-26, fixes #116): POST /levels used
// to be ungated, so 101 spam publishes evicted every real level from
// the 100-entry Finder index. A publisher (counted per network AND per
// author name, in the singleton gate object like the PIN gate) may
// publish at most PUBLISH_RATE_MAX levels per PUBLISH_RATE_WINDOW_MS.
const PUBLISH_RATE_WINDOW_MS = 10 * 60 * 1000;
const PUBLISH_RATE_MAX = 5;
async function publishRateLimited(env, ip, author) {
  if (!env.ROOMS) return false;
  try {
    const gate = env.ROOMS.get(env.ROOMS.idFromName(CRASH_LOG_NAME));
    const r = await gate.fetch("https://room.internal/publish-rate", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ip: String(ip || "unknown").slice(0, 64), name: String(author || "").toLowerCase().slice(0, 32) }),
    });
    return r.status === 429;
  } catch { return false; }
}

const LEVEL_ACTIONS = new Set(["bounce", "coin", "door", "sound", "points"]);
const LEVEL_INDEX_KEY = "levels:index";
const MAX_LEVELS_INDEX = 100;

function cleanLevelText(value, max, fallback) {
  return String(value || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, max) || fallback;
}
function cleanLevelGrid(value) {
  if (typeof value !== "string") return null;
  const rows = value.split("\n");
  if (rows.length !== 15) return null;
  for (const row of rows) {
    if (!/^[0-7]{24}$/.test(row)) return null;
  }
  if (!value.includes("5")) return null; // a level needs a goal flag
  return rows.join("\n");
}
function cleanLevelPrograms(value) {
  const out = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [key, actions] of Object.entries(value)) {
    const m = /^(\d{1,2}),(\d{1,2})$/.exec(key);
    if (!m) continue;
    const r = Number(m[1]), c = Number(m[2]);
    if (r < 0 || r > 14 || c < 0 || c > 23) continue;
    if (!Array.isArray(actions)) continue;
    const cleaned = actions.filter(a => LEVEL_ACTIONS.has(a)).slice(0, 6);
    if (cleaned.length) out[r + "," + c] = cleaned;
  }
  return out;
}
function makeLevelId() {
  const bytes = new Uint8Array(4);
  crypto.getRandomValues(bytes);
  const rand = Array.from(bytes, byte => ROOM_CODE_ALPHABET[byte % ROOM_CODE_ALPHABET.length]).join("");
  return Date.now().toString(36) + "-" + rand;
}
async function readLevelIndex(env) {
  const raw = await env.LEVELS.get(LEVEL_INDEX_KEY);
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch { return []; }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const headers = corsHeaders(request, env);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });
    if (!allowedOrigin(request, env)) return json({ error: "This game origin is not allowed." }, 403, headers);
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "frog-jumper-multiplayer", maxPlayers: MAX_PLAYERS }, 200, headers);
    }

    if (url.pathname === "/levels" && request.method === "POST") {
      if (!env.LEVELS) return json({ error: "Level storage is not set up yet." }, 503, headers);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON level." }, 400, headers);
      const grid = cleanLevelGrid(body.g);
      if (!grid) return json({ error: "That level data is not valid. A level needs 15 rows of blocks and a goal flag." }, 400, headers);
      const author = cleanLevelText(body.author, 16, "Anonymous");
      const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
      // The owner's name is PIN-locked everywhere (2026-12-14): nobody can
      // publish a level under coolboy354059 without proving the PIN.
      if (author.toLowerCase() === OWNER_NAME) {
        if (!(await isOwnerRequest(env, author, typeof body.pin === "string" ? body.pin : "", ip))) {
          return json({ error: "That author name is PIN-locked." }, 403, headers);
        }
      }
      if (await publishRateLimited(env, ip, author)) {
        return json({ error: "You are publishing too fast. Wait a few minutes and try again." }, 429, headers);
      }
      const level = {
        id: makeLevelId(),
        name: cleanLevelText(body.name, 24, "My Level"),
        author,
        g: grid,
        p: cleanLevelPrograms(body.p),
        createdAt: Date.now(),
      };
      await env.LEVELS.put("level:" + level.id, JSON.stringify(level));
      const index = await readLevelIndex(env);
      index.unshift({ id: level.id, name: level.name, author: level.author, createdAt: level.createdAt });
      await env.LEVELS.put(LEVEL_INDEX_KEY, JSON.stringify(index.slice(0, MAX_LEVELS_INDEX)));
      return json({ id: level.id }, 201, headers);
    }

    if (url.pathname === "/levels" && request.method === "GET") {
      if (!env.LEVELS) return json({ levels: [] }, 200, headers);
      return json({ levels: await readLevelIndex(env) }, 200, headers);
    }

    const levelMatch = /^\/levels\/([a-z0-9-]{4,32})$/i.exec(url.pathname);
    if (levelMatch && request.method === "GET") {
      if (!env.LEVELS) return json({ error: "Level storage is not set up yet." }, 503, headers);
      const raw = await env.LEVELS.get("level:" + levelMatch[1]);
      if (!raw) return json({ error: "Level not found." }, 404, headers);
      try {
        return json(JSON.parse(raw), 200, headers);
      } catch {
        return json({ error: "Level data is broken." }, 500, headers);
      }
    }

    // ===== Frog Name profiles v2 (2026-12-14): the persistent name owns the
    // WHOLE save — coins, shop (owned + equipped skins/hats) and
    // achievements — and an optional 4-digit PIN locks the name. Profiles
    // live in the same KV namespace under "profile:<lowercase name>" as
    // {name, coins, shop, achievements, pinHash, updatedAt}. The PIN is
    // never stored raw: pinHash is the SHA-256 hex of
    // "frogjumper:<lowercase name>:<pin>". Once a profile has a PIN, reads
    // and writes must present it. Writes merge into the stored save
    // (lifetime earned/spent coin counters, union of owned items — see
    // mergeShopSave below) so a stale tab cannot rewind a newer save or
    // un-spend a purchase; a write older than the stored save is answered
    // stale:true and changes nothing.
    async function frogPinHash(name, pin) {
      const data = new TextEncoder().encode("frogjumper:" + name.toLowerCase() + ":" + pin);
      const digest = await crypto.subtle.digest("SHA-256", data);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }
    function cleanPin(value) {
      const pin = String(value == null ? "" : value);
      return /^\d{4}$/.test(pin) ? pin : "";
    }
    // Weak PINs can never be set (2026-12-14): repeated digits
    // (0000, 2222, 9999, ...) and the straight sequences 1234 / 4321.
    function isWeakPin(pin) {
      return /^(\d)\1{3}$/.test(pin) || pin === "1234" || pin === "4321";
    }
    function cleanShopSave(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const ids = (list, cap) => Array.isArray(list)
        ? [...new Set(list.filter((v) => typeof v === "string" && /^[a-z0-9_-]{1,32}$/i.test(v)))].slice(0, cap)
        : [];
      const one = (v) => (typeof v === "string" && /^[a-z0-9_-]{1,32}$/i.test(v) ? v : "");
      return {
        ownedSkins: ids(value.ownedSkins, 80),
        ownedHats: ids(value.ownedHats, 40),
        equippedSkin: one(value.equippedSkin) || "red",
        equippedHat: one(value.equippedHat) || "none",
      };
    }
    function cleanAchievementSave(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const known = ["first_jump", "coin_collector", "platform_hopper", "platform_master", "halloween_explorer"];
      const num = (v) => (Number.isSafeInteger(v) && v >= 0 && v <= 100000000 ? v : 0);
      return {
        earned: Array.isArray(value.earned) ? [...new Set(value.earned.filter((id) => known.includes(id)))] : [],
        coinsCollected: num(value.coinsCollected),
        platformsLanded: num(value.platformsLanded),
        visitedPlatforms: Array.isArray(value.visitedPlatforms)
          ? [...new Set(value.visitedPlatforms.filter((id) => typeof id === "string" && id.length <= 120))].slice(0, 100)
          : [],
      };
    }
    // Save merging (2026-12-26, fixes #104): a profile write MERGES with
    // the stored save instead of overwriting it. Coins are tracked as
    // two lifetime counters that only ever grow — coinsEarned and
    // coinsSpent — and the balance is earned - spent. Merging takes the
    // max of each counter, so a stale device can add new earnings but
    // can never un-spend a purchase, and owned items merge as a union
    // so a purchase survives another device's older shop list.
    function mergeShopSave(existingShop, incomingShop) {
      if (incomingShop === undefined) return existingShop || null;
      if (!existingShop) return incomingShop;
      const union = (a, b) => [...new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])])];
      const ownedSkins = union(existingShop.ownedSkins, incomingShop.ownedSkins);
      const ownedHats = union(existingShop.ownedHats, incomingShop.ownedHats);
      return {
        ownedSkins,
        ownedHats,
        equippedSkin: ownedSkins.includes(incomingShop.equippedSkin) ? incomingShop.equippedSkin : (existingShop.equippedSkin || "red"),
        equippedHat: ownedHats.includes(incomingShop.equippedHat) ? incomingShop.equippedHat : (existingShop.equippedHat || "none"),
      };
    }
    function mergeAchievementSave(existingAch, incomingAch) {
      if (incomingAch === undefined) return existingAch || null;
      if (!existingAch) return incomingAch;
      return {
        earned: [...new Set([...(Array.isArray(existingAch.earned) ? existingAch.earned : []), ...(Array.isArray(incomingAch.earned) ? incomingAch.earned : [])])],
        coinsCollected: Math.max(existingAch.coinsCollected || 0, incomingAch.coinsCollected || 0),
        platformsLanded: Math.max(existingAch.platformsLanded || 0, incomingAch.platformsLanded || 0),
        visitedPlatforms: [...new Set([...(Array.isArray(existingAch.visitedPlatforms) ? existingAch.visitedPlatforms : []), ...(Array.isArray(incomingAch.visitedPlatforms) ? incomingAch.visitedPlatforms : [])])].slice(0, 100),
      };
    }
    function publicProfile(profile) {
      return {
        name: profile.name,
        coins: profile.coins,
        coinsEarned: Number.isSafeInteger(profile.coinsEarned) ? profile.coinsEarned : profile.coins,
        coinsSpent: Number.isSafeInteger(profile.coinsSpent) ? profile.coinsSpent : 0,
        shop: profile.shop || null,
        achievements: profile.achievements || null,
        pinSet: Boolean(profile.pinHash),
        updatedAt: profile.updatedAt,
      };
    }
    if (url.pathname === "/profile" && request.method === "POST") {
      if (!env.LEVELS) return json({ error: "Profile storage is not set up yet." }, 503, headers);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON profile." }, 400, headers);
      const rawName = cleanNameText(body.name);
      if (!rawName) return json({ error: "Choose a frog name first." }, 400, headers);
      const coins = Number(body.coins);
      if (!Number.isSafeInteger(coins) || coins < 0 || coins > 100000000) {
        return json({ error: "Coin balance is not valid." }, 400, headers);
      }
      const shop = body.shop === undefined ? undefined : cleanShopSave(body.shop);
      if (body.shop !== undefined && !shop) return json({ error: "Shop save is not valid." }, 400, headers);
      const achievements = body.achievements === undefined ? undefined : cleanAchievementSave(body.achievements);
      if (body.achievements !== undefined && !achievements) return json({ error: "Achievement save is not valid." }, 400, headers);
      const pin = cleanPin(body.pin);
      const newPin = cleanPin(body.newPin);
      if ((body.pin !== undefined && body.pin !== "" && !pin) || (body.newPin !== undefined && body.newPin !== "" && !newPin)) {
        return json({ error: "PIN must be exactly 4 digits." }, 400, headers);
      }
      if (newPin && isWeakPin(newPin)) {
        return json({ error: "That PIN is too easy to guess — pick another one." }, 400, headers);
      }
      const serverNow = Date.now();
      let ts = Number.isSafeInteger(Number(body.ts)) && Number(body.ts) > 0 ? Number(body.ts) : serverNow;
      ts = Math.min(ts, serverNow + MAX_PROFILE_TS_SKEW_MS);
      const key = "profile:" + rawName.toLowerCase();
      let existing = null;
      const existingRaw = await env.LEVELS.get(key);
      if (existingRaw) { try { existing = JSON.parse(existingRaw); } catch { existing = null; } }
      // PIN gate: a locked profile only accepts writes that present its PIN.
      let pinVerified = false;
      if (existing && existing.pinHash) {
        const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
        const pinOk = pin !== "" && (await frogPinHash(rawName, pin)) === existing.pinHash;
        if (pinOk) {
          pinVerified = true;
          await pinRecordSuccess(env, rawName, ip);
        } else if ((await pinLocked(env, rawName, ip)) || (await pinNameLocked(env, rawName, ip))) {
          return json({ error: "Too many wrong PIN tries. Wait a few minutes and try again." }, 429, headers);
        } else {
          if (pin) await pinRecordFail(env, rawName, ip);
          return json({ error: "That frog name is locked with a different PIN.", pinRequired: true }, 403, headers);
        }
      }
      // A stored stamp further than the skew window ahead of the server
      // clock cannot be a real save time (a fast clock, or the old
      // brick attack), so it does not get to reject writes: treat it as
      // no stamp at all and let this write heal the profile (#119/#107).
      const existingTs = existing && Number.isSafeInteger(existing.updatedAt) && existing.updatedAt <= serverNow + MAX_PROFILE_TS_SKEW_MS ? existing.updatedAt : 0;
      if (existing && ts < existingTs) {
        return json({ ...publicProfile(existing), stale: true }, 200, headers);
      }
      // Coin counters (#104): the writer's implied lifetime earnings are
      // its balance + its lifetime spend. Writers that predate the
      // counters send no coinsSpent; fold them in against the stored
      // spend so their earnings still count but a stored purchase can
      // never be un-spent by an old copy either.
      const inSpentRaw = Number(body.coinsSpent);
      const inSpent = Number.isSafeInteger(inSpentRaw) && inSpentRaw >= 0 ? Math.min(inSpentRaw, 100000000) : null;
      const exSpent = existing && Number.isSafeInteger(existing.coinsSpent) ? existing.coinsSpent : 0;
      const exEarned = existing
        ? (Number.isSafeInteger(existing.coinsEarned) ? existing.coinsEarned : (Number.isSafeInteger(existing.coins) ? existing.coins : 0) + exSpent)
        : 0;
      const mergedSpent = Math.max(exSpent, inSpent === null ? exSpent : inSpent);
      const mergedEarned = Math.max(exEarned, coins + (inSpent === null ? exSpent : inSpent));
      const profile = {
        name: rawName,
        coins: Math.max(0, mergedEarned - mergedSpent),
        coinsEarned: mergedEarned,
        coinsSpent: mergedSpent,
        shop: mergeShopSave(existing ? existing.shop || null : null, shop),
        achievements: mergeAchievementSave(existing ? existing.achievements || null : null, achievements),
        pinHash: existing && existing.pinHash ? existing.pinHash : null,
        // Store the stamp in server time (never the future), so even a
        // clamped write cannot reject the next honest write (#119).
        updatedAt: Math.min(ts, serverNow),
      };
      // Setting the PIN is allowed on an unlocked profile, or on a locked
      // one when the current PIN was presented above (change-PIN case).
      if (newPin) profile.pinHash = await frogPinHash(rawName, newPin);
      // Removing the PIN (2026-12-26, fixes #105): only when the current
      // PIN was verified by the gate above. Until now a blank newPin just
      // kept the old hash, so a set PIN could never be removed at all.
      else if (body.removePin === true && pinVerified) profile.pinHash = null;
      await env.LEVELS.put(key, JSON.stringify(profile));
      return json(publicProfile(profile), 200, headers);
    }

    // ===== Visit counter: the game pings POST /visit once per open; counts
    // live in KV under "visits" as {total, days: {"YYYY-MM-DD": n}} (UTC
    // days, pruned to the last 30). GET /visits reads them back.
    if (url.pathname === "/visit" && request.method === "POST") {
      if (!env.LEVELS) return json({ error: "Visit storage is not set up yet." }, 503, headers);
      let data = { total: 0, days: {} };
      const rawVisits = await env.LEVELS.get("visits");
      if (rawVisits) {
        try {
          const parsed = JSON.parse(rawVisits);
          if (parsed && Number.isSafeInteger(parsed.total) && parsed.days && typeof parsed.days === "object") data = parsed;
        } catch { /* start fresh from a broken record */ }
      }
      const today = new Date().toISOString().slice(0, 10);
      data.total += 1;
      data.days[today] = (Number.isSafeInteger(data.days[today]) ? data.days[today] : 0) + 1;
      const dayKeys = Object.keys(data.days).sort();
      while (dayKeys.length > 30) delete data.days[dayKeys.shift()];
      await env.LEVELS.put("visits", JSON.stringify(data));
      return json({ total: data.total, today: data.days[today] }, 200, headers);
    }

    if (url.pathname === "/visits" && request.method === "GET") {
      if (!env.LEVELS) return json({ error: "Visit storage is not set up yet." }, 503, headers);
      const rawVisits = await env.LEVELS.get("visits");
      let data = { total: 0, days: {} };
      if (rawVisits) {
        try {
          const parsed = JSON.parse(rawVisits);
          if (parsed && Number.isSafeInteger(parsed.total) && parsed.days && typeof parsed.days === "object") data = parsed;
        } catch { /* report zeros for a broken record */ }
      }
      const today = new Date().toISOString().slice(0, 10);
      return json({ total: data.total, today: data.days[today] || 0, days: data.days }, 200, headers);
    }

    const profileMatch = /^\/profile\/(.+)$/.exec(url.pathname);
    if (profileMatch && request.method === "GET") {
      if (!env.LEVELS) return json({ error: "Profile storage is not set up yet." }, 503, headers);
      let wanted = "";
      try { wanted = cleanNameText(decodeURIComponent(profileMatch[1])); } catch { wanted = ""; }
      if (!wanted) return json({ error: "Choose a frog name first." }, 400, headers);
      const raw = await env.LEVELS.get("profile:" + wanted.toLowerCase());
      if (!raw) return json({ name: wanted, coins: null }, 404, headers);
      try {
        const profile = JSON.parse(raw);
        // PIN gate: a locked profile only gives its save to the PIN owner.
        // The PIN travels in the x-frog-pin header (never the URL); the
        // ?pin= fallback stays only for older cached game copies.
        if (profile.pinHash) {
          const pin = cleanPin(request.headers.get("x-frog-pin") || url.searchParams.get("pin"));
          const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
          const pinOk = pin !== "" && (await frogPinHash(wanted, pin)) === profile.pinHash;
          if (pinOk) {
            await pinRecordSuccess(env, wanted, ip);
          } else if ((await pinLocked(env, wanted, ip)) || (await pinNameLocked(env, wanted, ip))) {
            return json({ error: "Too many wrong PIN tries. Wait a few minutes and try again." }, 429, headers);
          } else {
            if (pin) await pinRecordFail(env, wanted, ip);
            return json({ name: profile.name, pinRequired: true, pinSet: true }, 403, headers);
          }
        }
        return json(publicProfile(profile), 200, headers);
      } catch {
        return json({ error: "Profile data is broken." }, 500, headers);
      }
    }

    // ===== Owner ban list (2026-12-14): only the PIN-verified owner can
    // read the ban list or lift a ban. In-game bans are placed from the
    // room's WebSocket admin messages; these endpoints power the panel.
    if (url.pathname === "/bans" && request.method === "GET") {
      if (!env.LEVELS) return json({ error: "Ban storage is not set up yet." }, 503, headers);
      const name = cleanNameText(url.searchParams.get("name"));
      const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
      if (!(await isOwnerRequest(env, name, request.headers.get("x-frog-pin") || url.searchParams.get("pin") || "", ip))) {
        return json({ error: "Owner PIN required." }, 403, headers);
      }
      return json({ bans: await readBanIndex(env) }, 200, headers);
    }

    if (url.pathname === "/unban" && request.method === "POST") {
      if (!env.LEVELS) return json({ error: "Ban storage is not set up yet." }, 503, headers);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object." }, 400, headers);
      const name = cleanNameText(body.name);
      const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
      if (!(await isOwnerRequest(env, name, String(body.pin || ""), ip))) {
        return json({ error: "Owner PIN required." }, 403, headers);
      }
      const key = String(body.key || "");
      if (!key.startsWith("ban:")) return json({ error: "Ban key is not valid." }, 400, headers);
      await removeBan(env, key);
      return json({ ok: true, bans: await readBanIndex(env) }, 200, headers);
    }

    if (url.pathname === "/crash" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object describing the crash." }, 400, headers);
      const log = env.ROOMS.get(env.ROOMS.idFromName(CRASH_LOG_NAME));
      const crashIp = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
      const response = await log.fetch("https://room.internal/crash", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...cleanCrash(body), ip: crashIp }),
      });
      const result = await response.json().catch(() => ({}));
      return json(result, response.status, headers);
    }

    if (url.pathname === "/crashes" && request.method === "GET") {
      // Crash reports are debug output, not public data: require a real
      // allowed Origin header instead of letting no-Origin requests through.
      const crashOrigin = request.headers.get("Origin") || "";
      const allowedList = (env.ALLOWED_ORIGINS || "https://coolboy354059.github.io").split(",").map(v => v.trim());
      if (!allowedList.includes(crashOrigin)) return json({ error: "Crash reports are not public." }, 403, headers);
      const log = env.ROOMS.get(env.ROOMS.idFromName(CRASH_LOG_NAME));
      const response = await log.fetch("https://room.internal/crashes");
      const result = await response.json().catch(() => ({ crashes: [] }));
      return json(result, response.status, headers);
    }

    if (url.pathname === "/api/rooms" && request.method === "POST") {
      // Rate-limit room creation per IP through the singleton gate object so
      // one script cannot create unlimited rooms.
      const createIp = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
      const gate = env.ROOMS.get(env.ROOMS.idFromName(CRASH_LOG_NAME));
      const gateResponse = await gate.fetch("https://room.internal/create-rate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ip: createIp }),
      });
      if (gateResponse.status === 429) {
        return json({ error: "Too many rooms created. Wait a minute and try again." }, 429, headers);
      }
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object with a game mode." }, 400, headers);
      const mode = ALLOWED_MODES.has(body.mode) ? body.mode : null;
      if (!mode) return json({ error: "Choose a valid game mode." }, 400, headers);
      for (let attempt = 0; attempt < 4; attempt++) {
        const code = makeCode();
        const room = env.ROOMS.get(env.ROOMS.idFromName(code));
        const response = await room.fetch("https://room.internal/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode }),
        });
        if (response.status === 409) continue;
        if (!response.ok) return json({ error: "Could not create a room. Please try again." }, 503, headers);
        return json({ code, mode, capacity: MAX_PLAYERS }, 201, headers);
      }
      return json({ error: "Could not find an unused room code. Please try again." }, 503, headers);
    }

    const routeParts = url.pathname.split("/");
    if (routeParts.length === 5 && routeParts[1] === "api" && routeParts[2] === "rooms" && /^[A-Z0-9]{6}$/.test(routeParts[3]) && (routeParts[4] === "join" || routeParts[4] === "socket")) {
      const code = routeParts[3];
      const action = routeParts[4];
      const room = env.ROOMS.get(env.ROOMS.idFromName(code));
      if (action === "join" && request.method === "POST") {
        const body = await readJsonObject(request);
        if (!body) return json({ error: "Send a JSON object to join a room." }, 400, headers);
        const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
        const response = await room.fetch("https://room.internal/join", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, ip }),
        });
        const result = await response.json().catch(() => ({}));
        return json(result, response.status, headers);
      }
      if (action === "socket" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        const socketUrl = new URL("https://room.internal/connect");
        socketUrl.searchParams.set("token", url.searchParams.get("token") || "");
        return room.fetch(new Request(socketUrl, request));
      }
    }
    return json({ error: "Not found" }, 404, headers);
  },
};

export class FrogRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.roomCreated = false;
    this.roomMode = "level";
    this.roomStartedAt = Date.now();
    this.ctx.blockConcurrencyWhile(async () => {
      this.roomCreated = (await this.ctx.storage.get("created")) === true;
      this.roomMode = (await this.ctx.storage.get("mode")) || "level";
      const savedStart = await this.ctx.storage.get("startedAt");
      if (Number.isFinite(savedStart)) this.roomStartedAt = savedStart;
      else if (this.roomCreated) await this.ctx.storage.put("startedAt", this.roomStartedAt);
    });
  }

  async countReservations() {
    const now = Date.now();
    const tickets = await this.ctx.storage.list({ prefix: "ticket:" });
    let pending = 0;
    for (const [key, ticket] of tickets) {
      if (ticket.expiresAt > now) pending++;
      else await this.ctx.storage.delete(key);
    }
    const active = this.ctx.getWebSockets().filter(ws => ws.deserializeAttachment()?.joined).length;
    return active + pending;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/create" && request.method === "POST") {
      if (this.roomCreated) return json({ error: "Room code already exists." }, 409);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object with a game mode." }, 400);
      if (!ALLOWED_MODES.has(body.mode)) return json({ error: "Invalid game mode." }, 400);
      this.roomCreated = true;
      this.roomMode = body.mode;
      this.roomStartedAt = Date.now();
      await this.ctx.storage.put({ created: true, mode: body.mode, startedAt: this.roomStartedAt });
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_TTL_MS);
      return json({ ok: true, mode: body.mode });
    }

    // Room-creation rate gate lives in the singleton instance of this class,
    // so it is handled before the room-created check below.
    if (url.pathname === "/create-rate" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object with an ip." }, 400);
      const ip = String(body.ip || "unknown").slice(0, 64);
      const now = Date.now();
      const logKey = "createrate:" + ip;
      const recent = ((await this.ctx.storage.get(logKey)) || []).filter(t => now - t < CREATE_RATE_WINDOW_MS);
      if (recent.length >= CREATE_RATE_MAX_PER_IP) {
        return json({ error: "Too many rooms created. Wait a minute and try again." }, 429);
      }
      recent.push(now);
      await this.ctx.storage.put(logKey, recent);
      return json({ ok: true });
    }

    // PIN brute-force gate lives in the singleton instance of this class,
    // so it is handled before the room-created check below. Wrong-PIN
    // tries are counted per name + network; see PIN_FAIL_MAX above.
    if (url.pathname === "/pin-gate" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object." }, 400);
      const key = "pinfail:" + String(body.name || "").toLowerCase().slice(0, 32) + ":" + String(body.ip || "unknown").slice(0, 64);
      const nameKey = "pinfail-name:" + String(body.name || "").toLowerCase().slice(0, 32);
      const now = Date.now();
      const recent = ((await this.ctx.storage.get(key)) || []).filter(t => now - t < PIN_FAIL_WINDOW_MS);
      const nameRecent = ((await this.ctx.storage.get(nameKey)) || []).filter(t => now - t < PIN_FAIL_WINDOW_MS);
      if (body.op === "check") {
        if (recent.length === 0) await this.ctx.storage.delete(key);
        if (nameRecent.length === 0) await this.ctx.storage.delete(nameKey);
        return json({ locked: recent.length >= PIN_FAIL_MAX, nameLocked: nameRecent.length >= PIN_NAME_FAIL_MAX });
      }
      if (body.op === "fail") {
        recent.push(now);
        nameRecent.push(now);
        await this.ctx.storage.put(key, recent.slice(-50));
        await this.ctx.storage.put(nameKey, nameRecent.slice(-100));
        return json({ locked: recent.length >= PIN_FAIL_MAX, nameLocked: nameRecent.length >= PIN_NAME_FAIL_MAX });
      }
      if (body.op === "success") {
        await this.ctx.storage.delete(key);
        await this.ctx.storage.delete(nameKey);
        return json({ locked: false, nameLocked: false });
      }
      return json({ error: "Unknown op." }, 400);
    }

    // Level publish rate gate lives in the singleton instance of this
    // class, so it is handled before the room-created check below. A
    // publish counts against BOTH the network and the author name, so
    // rotating one of them does not reset the limit (#116).
    if (url.pathname === "/publish-rate" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object." }, 400);
      const now = Date.now();
      const keys = ["pubrate:ip:" + String(body.ip || "unknown").slice(0, 64), "pubrate:name:" + String(body.name || "").toLowerCase().slice(0, 32)];
      const windows = [];
      for (const key of keys) {
        const recent = ((await this.ctx.storage.get(key)) || []).filter(t => now - t < PUBLISH_RATE_WINDOW_MS);
        if (recent.length >= PUBLISH_RATE_MAX) return json({ error: "Publishing too fast." }, 429);
        windows.push([key, recent]);
      }
      for (const [key, recent] of windows) {
        recent.push(now);
        await this.ctx.storage.put(key, recent.slice(-50));
      }
      return json({ ok: true });
    }

    // Crash log lives in its own singleton instance of this class, so it is
    // handled before the room-created check below.
    if (url.pathname === "/crash" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object describing the crash." }, 400);
      const crashes = (await this.ctx.storage.get("crashes")) || [];
      const now = Date.now();
      // Limit per IP so one spammer cannot block everyone else's reports.
      const ip = String(body.ip || "unknown").slice(0, 64);
      const logKey = "crashrate:" + ip;
      const recent = ((await this.ctx.storage.get(logKey)) || []).filter(t => now - t < CRASH_RATE_WINDOW_MS);
      if (recent.length >= CRASH_RATE_MAX) {
        return json({ error: "Too many crash reports. Try again later." }, 429);
      }
      recent.push(now);
      await this.ctx.storage.put(logKey, recent);
      crashes.push({ at: new Date(now).toISOString(), atMs: now, ...cleanCrash(body) });
      await this.ctx.storage.put("crashes", crashes.slice(-MAX_CRASHES));
      return json({ ok: true }, 201);
    }

    if (url.pathname === "/crashes" && request.method === "GET") {
      const crashes = (await this.ctx.storage.get("crashes")) || [];
      return json({ crashes: [...crashes].reverse() });
    }

    if (!this.roomCreated) return json({ error: "Room not found. Check the code or create a new room." }, 404);

    if (url.pathname === "/join" && request.method === "POST") {
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object to join a room." }, 400);
      const name = cleanName(body.name);
      if (body.mode !== this.roomMode) {
        return json({ error: "This room is for " + this.roomMode + ". Choose the same game mode to join." }, 409);
      }
      // Owner + ban gate (2026-12-14): the owner proves who he is with his
      // frog-name PIN and can never be banned; everyone else is checked
      // against the name and IP ban lists before getting a ticket.
      const ip = String(body.ip || "unknown").slice(0, 64);
      const owner = await isOwnerRequest(this.env, name, typeof body.pin === "string" ? body.pin : "", ip);
      if (name.toLowerCase() === OWNER_NAME && !owner) {
        return json({ error: "That frog name is PIN-locked. Open the 🐸 FROG NAME screen and set your PIN first." }, 403);
      }
      if (!owner && this.env.LEVELS) {
        if (await this.env.LEVELS.get("ban:name:" + name.toLowerCase())) {
          return json({ error: "This frog name is banned from multiplayer." }, 403);
        }
        if (await this.env.LEVELS.get("ban:ip:" + (await ipBanHash(ip)))) {
          return json({ error: "You are banned from multiplayer." }, 403);
        }
      }
      // Rate-limit joins per IP so one client cannot grab every reservation
      // with fake tickets and block the whole room.
      const now = Date.now();
      const logKey = "joinip:" + ip;
      const recent = ((await this.ctx.storage.get(logKey)) || []).filter(t => now - t < JOIN_RATE_WINDOW_MS);
      if (recent.length >= JOIN_RATE_MAX_PER_IP) {
        return json({ error: "Too many join tries. Wait a minute and try again." }, 429);
      }
      recent.push(now);
      await this.ctx.storage.put(logKey, recent);
      let pendingForIp = 0;
      for (const [, ticket] of await this.ctx.storage.list({ prefix: "ticket:" })) {
        if (ticket && ticket.ip === ip && ticket.expiresAt > now) pendingForIp++;
      }
      if (pendingForIp >= MAX_PENDING_TICKETS_PER_IP) {
        return json({ error: "Too many join tries. Wait a minute and try again." }, 429);
      }
      if (await this.countReservations() >= MAX_PLAYERS) {
        return json({ error: "This room is full (10/10 players)." }, 409);
      }
      const token = crypto.randomUUID();
      await this.ctx.storage.put("ticket:" + token, {
        name, mode: this.roomMode, skin: cleanSkin(body.skin), hat: cleanHat(body.hat), ip, owner,
        createdAt: Date.now(), expiresAt: Date.now() + TICKET_TTL_MS,
      });
      // Two joins at the same moment can both pass the first count, so count
      // again with this ticket included and give the spot back if it overfilled.
      if (await this.countReservations() > MAX_PLAYERS) {
        await this.ctx.storage.delete("ticket:" + token);
        return json({ error: "This room is full (10/10 players)." }, 409);
      }
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_TTL_MS);
      return json({ token, name, mode: this.roomMode, capacity: MAX_PLAYERS });
    }

    if (url.pathname === "/connect" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const token = url.searchParams.get("token") || "";
      const ticket = await this.ctx.storage.get("ticket:" + token);
      if (!ticket || ticket.expiresAt <= Date.now()) {
        if (ticket) await this.ctx.storage.delete("ticket:" + token);
        return json({ error: "Join ticket expired. Please join the room again." }, 401);
      }
      const active = this.ctx.getWebSockets().filter(ws => ws.deserializeAttachment()?.joined).length;
      if (active >= MAX_PLAYERS) return json({ error: "This room is full (10/10 players)." }, 409);
      await this.ctx.storage.delete("ticket:" + token);
      // If the room filled while the ticket was being used, hand the ticket
      // back so the player can retry instead of joining all over again.
      if (this.ctx.getWebSockets().filter(ws => ws.deserializeAttachment()?.joined).length >= MAX_PLAYERS) {
        await this.ctx.storage.put("ticket:" + token, ticket);
        return json({ error: "This room is full (10/10 players)." }, 409);
      }

      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      const player = {
        joined: true,
        playerId: crypto.randomUUID(),
        name: ticket.name,
        mode: ticket.mode,
        skin: cleanSkin(ticket.skin),
        hat: cleanHat(ticket.hat),
        ip: ticket.ip || "unknown",
        owner: ticket.owner === true,
        levelIndex: 0,
        x: 54,
        y: 479,
        face: 1,
        updatedAt: 0,
      };
      server.serializeAttachment(player);
      this.ctx.acceptWebSocket(server);
      const players = this.getPlayers();
      server.send(JSON.stringify({
        type: "welcome", playerId: player.playerId, players, capacity: MAX_PLAYERS, owner: player.owner === true,
        roomElapsedMs: Math.max(0, Date.now() - this.roomStartedAt),
      }));
      this.broadcast({ type: "player-joined", player: this.publicPlayer(player) }, server);
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_TTL_MS);
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: "Not found" }, 404);
  }

  publicPlayer(player) {
    return {
      id: player.playerId, name: player.name, mode: player.mode, owner: player.owner === true,
      levelIndex: player.levelIndex, x: player.x, y: player.y, face: player.face,
      skin: cleanSkin(player.skin), hat: cleanHat(player.hat),
    };
  }
  getPlayers() {
    return this.ctx.getWebSockets()
      .map(ws => ws.deserializeAttachment())
      .filter(player => player?.joined)
      .map(player => this.publicPlayer(player));
  }
  broadcast(message, except = null) {
    const payload = JSON.stringify(message);
    for (const ws of this.ctx.getWebSockets()) {
      if (ws !== except) {
        try { ws.send(payload); } catch (_) { /* The runtime removes closed sockets. */ }
      }
    }
  }

  async webSocketMessage(ws, message) {
    const player = ws.deserializeAttachment();
    if (!player?.joined || typeof message !== "string" || message.length > 1024) return;
    let data;
    try { data = JSON.parse(message); } catch (_) { return; }
    if (!data || typeof data !== "object") return;
    if (data.type === "admin") {
      // Owner moderation (2026-12-14): only the PIN-verified owner socket
      // can kick or ban. Ban-name blocks the frog name; ban-ip also blocks
      // the connection's IP (stored hashed). The owner can never be a target.
      if (!player.owner) return;
      const action = String(data.action || "");
      const targetId = String(data.targetId || "");
      if (!["kick", "ban-name", "ban-ip"].includes(action) || !targetId || targetId === player.playerId) return;
      const now = Date.now();
      if (now - (player.adminAt || 0) < 500) return;
      player.adminAt = now;
      ws.serializeAttachment(player);
      for (const other of this.ctx.getWebSockets()) {
        const target = other.deserializeAttachment();
        if (!target?.joined || target.playerId !== targetId || target.owner) continue;
        if (action !== "kick" && this.env.LEVELS) {
          await writeBan(this.env, { kind: "name", key: "ban:name:" + target.name.toLowerCase(), name: target.name, at: now });
          if (action === "ban-ip") {
            await writeBan(this.env, { kind: "ip", key: "ban:ip:" + (await ipBanHash(target.ip || "unknown")), name: target.name, at: now });
          }
        }
        try { other.send(JSON.stringify({ type: "kicked", reason: action === "kick" ? "You were kicked by the game owner." : "You were banned by the game owner." })); } catch (_) { /* already gone */ }
        try { other.close(1000, "Removed by owner"); } catch (_) { /* already gone */ }
        this.broadcast({ type: "player-left", playerId: target.playerId });
      }
    } else if (data.type === "cosmetics") {
      const now = Date.now();
      if (now - (player.cosmeticsAt || 0) < 250) return;
      const skin = cleanSkin(data.skin);
      const hat = cleanHat(data.hat);
      if (skin === player.skin && hat === player.hat) return;
      player.cosmeticsAt = now;
      player.skin = skin;
      player.hat = hat;
      ws.serializeAttachment(player);
      this.broadcast({ type: "player-updated", player: this.publicPlayer(player) }, ws);
    } else if (data.type === "move") {
      const now = Date.now();
      if (now - (player.updatedAt || 0) < 70) return;
      const x = Number(data.x), y = Number(data.y), face = Number(data.face);
      const levelIndex = Number(data.levelIndex);
      const maxX = player.mode === "infinite" ? Number.MAX_SAFE_INTEGER / 10 : 1_000_000;
      if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > maxX || Math.abs(y) > 10_000) return;
      const next = {
        x: Math.round(x * 10) / 10,
        y: Math.round(y * 10) / 10,
        face: face < 0 ? -1 : 1,
        levelIndex: Number.isSafeInteger(levelIndex) ? Math.max(0, Math.min(999, levelIndex)) : 0,
      };
      if (Object.keys(next).every(key => next[key] === player[key])) return;
      Object.assign(player, next);
      player.updatedAt = now;
      ws.serializeAttachment(player);
      this.broadcast({ type: "player-moved", player: this.publicPlayer(player) }, ws);
    } else if (data.type === "ping") {
      ws.send(JSON.stringify({ type: "pong", at: Date.now() }));
    }
  }

  async webSocketClose(ws) {
    const player = ws.deserializeAttachment();
    if (player?.joined) this.broadcast({ type: "player-left", playerId: player.playerId });
    const remaining = this.ctx.getWebSockets().filter(socket => socket !== ws && socket.deserializeAttachment()?.joined);
    if (remaining.length === 0) await this.ctx.storage.setAlarm(Date.now() + 30 * 60 * 1000);
  }
  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
  async alarm() {
    const now = Date.now();
    for (const [key, ticket] of await this.ctx.storage.list({ prefix: "ticket:" })) {
      if (!ticket || ticket.expiresAt <= now) await this.ctx.storage.delete(key);
    }
    for (const [key, log] of await this.ctx.storage.list({ prefix: "joinip:" })) {
      if (!Array.isArray(log) || !log.some(t => now - t < JOIN_RATE_WINDOW_MS)) await this.ctx.storage.delete(key);
    }
    const active = this.ctx.getWebSockets().some(ws => ws.deserializeAttachment()?.joined);
    if (active) {
      await this.ctx.storage.setAlarm(now + ROOM_IDLE_TTL_MS);
      return;
    }
    const pending = await this.ctx.storage.list({ prefix: "ticket:" });
    if (pending.size > 0) {
      await this.ctx.storage.setAlarm(now + TICKET_TTL_MS);
      return;
    }
    await this.ctx.storage.delete("created");
    await this.ctx.storage.delete("mode");
    this.roomCreated = false;
  }
}
