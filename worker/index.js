/**
 * Frog Jumper multiplayer — room-based presence using SQLite Durable Objects.
 * Up to ten players share a room and stream their frog positions over WebSockets.
 */
const ROOM_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_PLAYERS = 10;
// Big Frog Drop live event (2026-12-28): during the event window there is
// NO room cap at all — joins are never rejected for fullness (changed
// 2026-12-29 from a 999 cap to fully unlimited). Worker time is UTC, so
// the window Dec 31 22:00 ET -> Jan 1 00:45 ET is 2027-01-01T03:00:00Z ->
// 2027-01-01T05:45:00Z. Outside the window the normal cap applies exactly.
const EVENT_CAP_START_MS = Date.parse("2027-01-01T03:00:00Z");
const EVENT_CAP_END_MS = Date.parse("2027-01-01T05:45:00Z");
function frogDropEventActive(now = Date.now()) {
  return now >= EVENT_CAP_START_MS && now < EVENT_CAP_END_MS;
}
// Party waiting room (2026-12-31): the waiting opens earlier, at Dec 31
// 4:00 PM ET (2026-12-31T21:00:00Z), so everyone can get into a room and
// wait together before the party. From the waiting open until the event
// ends, rooms have NO cap. But waiting is waiting: during the waiting
// period alone (before the event start) the race cannot go ahead early —
// the start-race handler refuses and tells the host to wait. The stomp,
// the skin and the race itself still begin at the event start above.
const EVENT_WAIT_START_MS = Date.parse("2026-12-31T21:00:00Z");
// The Big Frog Drop world room: one fixed room code for everyone.
const WORLD_ROOM_CODE = "PARTY1";
// The world room always plays Level Adventure — the mode the client's
// JOIN THE WORLD ROOM button uses and the mode the event course is
// built for. A create request can never pick a different mode for the
// fixed world code (2026-12-31 fix: one anonymous boss-mode create used
// to poison the room and lock every real player out with a mode error).
const WORLD_ROOM_MODE = "level";
function frogDropWaitingOpen(now = Date.now()) {
  return now >= EVENT_WAIT_START_MS && now < EVENT_CAP_END_MS;
}
function frogDropWaitingOnly(now = Date.now()) {
  return now >= EVENT_WAIT_START_MS && now < EVENT_CAP_START_MS;
}
function roomCapacity(now = Date.now()) {
  return frogDropWaitingOpen(now) ? Infinity : MAX_PLAYERS;
}
// Infinity cannot travel in JSON (it serializes to null), so responses
// report capacity 0 to mean "no limit"; the client renders that as ∞.
function reportedCapacity(now = Date.now()) {
  const capacity = roomCapacity(now);
  return Number.isFinite(capacity) ? capacity : 0;
}
const MAX_NAME_LENGTH = 16;
const TICKET_TTL_MS = 60_000;
const JOIN_RATE_WINDOW_MS = 60_000;
const JOIN_RATE_MAX_PER_IP = MAX_PLAYERS;
const MAX_PENDING_TICKETS_PER_IP = 3;
const ROOM_IDLE_TTL_MS = 6 * 60 * 60 * 1000;
const ALLOWED_MODES = new Set(["level", "race", "boss", "infinite"]);
const ALLOWED_SKINS = new Set(["red","jupiter","ocean","gold","ninja","car","spiky","longneck","glider","fishbone","bigeyes","mouse","bear","longbeak","bunny","boxbot","kitty","chick","alien","poppy","usflag","rainbow","popcorn","flowerpot","dinosaur","bee","king","baggy","kiera","teo","buff","steve","astronaut","pirate","wizard","superhero","galaxy","snow","lava","axolotl","panda","robot","new-year-frog"]);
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
    // The x-frog-device* headers (linked devices, 2026-12-27) need the
    // same treatment or every device-carrying fetch dies at preflight.
    "access-control-allow-headers": "content-type, x-frog-pin, x-frog-device, x-frog-device-label, x-frog-device-os, x-frog-device-screen, x-frog-device-ram",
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
// ===== Frog Name devices (2026-12-27): a PIN-locked frog name can link
// trusted devices. The client generates a device id + a 128-bit random
// secret and presents them as "x-frog-device: <id>:<secret>" (plus a
// human label and an OS string in their own headers). The profile stores
// only the SHA-256 of the secret. A matching device credential can read
// and write THAT profile — it is never an owner credential: isOwnerRequest
// and every ban/owner gate stay PIN-only. Registration happens only on
// PIN-proven requests, and a stored secret hash is never replaced, so a
// device credential cannot rotate itself (or any device) without the PIN.
const MAX_DEVICES = 10;
const DEVICE_OSES = new Set(["Windows", "Mac", "Android", "iOS", "Linux", "ChromeOS", "Other"]);
function cleanDeviceText(value, max) {
  return [...String(value || "").replace(/[<>\u0000-\u001f]/g, "").trim()].slice(0, max).join("");
}
// Screen size + RAM are informational only (2026-12-28): the client
// reports them in their own headers; anything that does not match the
// expected shape becomes "unknown". They never affect auth or the OS
// challenge baseline, and an "unknown" never overwrites a known value
// (an older cached game copy sends neither header).
function cleanDeviceScreen(value) {
  const text = String(value || "");
  return /^\d{2,5}x\d{2,5}$/.test(text) ? text : "unknown";
}
function cleanDeviceRam(value) {
  const text = String(value || "");
  return /^(\d+(\.\d+)?|unknown)$/.test(text) ? text : "unknown";
}
async function hashDeviceSecret(secret) {
  const data = new TextEncoder().encode("frogjumper-device:" + String(secret || ""));
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function hashSecurityAnswer(name, answer) {
  const normalized = String(answer == null ? "" : answer).trim().toLowerCase();
  const data = new TextEncoder().encode("frogjumper:" + String(name || "").toLowerCase() + ":answer:" + normalized);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function deviceCredFrom(request) {
  const raw = request.headers.get("x-frog-device") || "";
  const idx = raw.indexOf(":");
  if (idx < 0) return null;
  const id = raw.slice(0, idx);
  const secret = raw.slice(idx + 1);
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id) || !/^[0-9a-f]{32,64}$/.test(secret)) return null;
  const osRaw = request.headers.get("x-frog-device-os") || "";
  return {
    id,
    secret,
    label: cleanDeviceText(request.headers.get("x-frog-device-label") || "", 48),
    os: DEVICE_OSES.has(osRaw) ? osRaw : "",
    screen: cleanDeviceScreen(request.headers.get("x-frog-device-screen") || ""),
    ram: cleanDeviceRam(request.headers.get("x-frog-device-ram") || ""),
  };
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
    // Device records on a profile (2026-12-27): normalize whatever is
    // stored into clean {id, label, os, secretHash, createdAt,
    // lastSeenAt, lastIp, screen, ram} entries (screen/ram added
    // 2026-12-28). secretHash never leaves the server.
    function cleanDeviceList(value) {
      if (!Array.isArray(value)) return [];
      const out = [];
      for (const d of value) {
        if (!d || typeof d !== "object" || Array.isArray(d)) continue;
        if (typeof d.id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(d.id)) continue;
        if (typeof d.secretHash !== "string" || !/^[0-9a-f]{64}$/.test(d.secretHash)) continue;
        out.push({
          id: d.id,
          label: cleanDeviceText(d.label, 48) || "Browser",
          os: DEVICE_OSES.has(d.os) ? d.os : "",
          secretHash: d.secretHash,
          createdAt: Number.isSafeInteger(d.createdAt) ? d.createdAt : 0,
          lastSeenAt: Number.isSafeInteger(d.lastSeenAt) ? d.lastSeenAt : 0,
          lastIp: typeof d.lastIp === "string" ? d.lastIp.slice(0, 64) : "",
          screen: cleanDeviceScreen(d.screen),
          ram: cleanDeviceRam(d.ram),
        });
      }
      return out.slice(0, MAX_DEVICES);
    }
    function publicDevices(profile) {
      return cleanDeviceList(profile && profile.devices).map((d) => ({
        id: d.id, label: d.label, os: d.os, lastIp: d.lastIp, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt,
        screen: d.screen, ram: d.ram,
      }));
    }
    // Frog Jumper Security questions (2026-12-27): question texts are
    // stored plainly, answers only as hashes (see hashSecurityAnswer).
    function cleanSecurity(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      const q1 = cleanDeviceText(value.q1, 120);
      const q2 = cleanDeviceText(value.q2, 120);
      if (!q1 || !q2) return null;
      if (!/^[0-9a-f]{64}$/.test(value.a1Hash || "") || !/^[0-9a-f]{64}$/.test(value.a2Hash || "")) return null;
      return { q1, a1Hash: value.a1Hash, q2, a2Hash: value.a2Hash };
    }
    function publicSecurity(profile) {
      const sec = cleanSecurity(profile && profile.security);
      return sec ? { set: true, q1: sec.q1, q2: sec.q2 } : { set: false };
    }
    // A pending device security challenge lives on the profile record:
    // {deviceId, questionIndex, expiresAt, tries}. Five minutes to
    // answer; three wrong answers unlink the device (see the
    // /security-answer endpoint below).
    const CHALLENGE_TTL_MS = 5 * 60 * 1000;
    function cleanChallenge(value) {
      if (!value || typeof value !== "object" || Array.isArray(value)) return null;
      if (typeof value.deviceId !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(value.deviceId)) return null;
      if (!Number.isSafeInteger(value.expiresAt) || value.expiresAt <= Date.now()) return null;
      return {
        deviceId: value.deviceId,
        questionIndex: value.questionIndex === 1 ? 1 : 0,
        expiresAt: value.expiresAt,
        tries: Number.isSafeInteger(value.tries) ? Math.min(3, Math.max(0, value.tries)) : 0,
      };
    }
    function issueChallenge(profile, deviceId) {
      const sec = cleanSecurity(profile.security);
      const active = cleanChallenge(profile.deviceChallenge);
      if (active && active.deviceId === deviceId) {
        return active.questionIndex === 1 ? sec.q2 : sec.q1;
      }
      const idx = crypto.getRandomValues(new Uint8Array(1))[0] % 2;
      profile.deviceChallenge = { deviceId, questionIndex: idx, expiresAt: Date.now() + CHALLENGE_TTL_MS, tries: 0 };
      return idx === 1 ? sec.q2 : sec.q1;
    }
    // Match a presented device credential against a profile. Returns
    // null when the credential is absent, unknown, or its secret does
    // not match; otherwise {device, challenge}. challenge is true when
    // the secret is right but the presented OS differs from the OS the
    // device was verified with — device trust alone is then not enough
    // (Frog Jumper Security, 2026-12-27). IP changes never challenge.
    async function matchDevice(profile, cred) {
      if (!cred) return null;
      const rec = cleanDeviceList(profile && profile.devices).find((d) => d.id === cred.id);
      if (!rec) return null;
      if ((await hashDeviceSecret(cred.secret)) !== rec.secretHash) return null;
      const challenge = Boolean(cred.os && rec.os && cred.os !== rec.os);
      return { device: rec, challenge };
    }
    // Refresh the informational screen/RAM fields (2026-12-28) after a
    // successful auth. Only real values move them: an "unknown" report
    // (browser hides the value, or an older client sends no header)
    // keeps the last known value instead of erasing it.
    function refreshDeviceInfo(target, cred) {
      let changed = false;
      if (cred.screen !== "unknown" && target.screen !== cred.screen) { target.screen = cred.screen; changed = true; }
      if (cred.ram !== "unknown" && target.ram !== cred.ram) { target.ram = cred.ram; changed = true; }
      return changed;
    }
    // Refresh a matched device after a successful DEVICE-secret auth:
    // last-seen time and IP, and a first OS baseline fill. The stored OS
    // is never overwritten here — an OS change is exactly what triggers
    // a challenge, and only a PIN proof or a passed challenge moves it.
    function touchDevice(profile, rec, cred, ip) {
      const devices = cleanDeviceList(profile.devices);
      const target = devices.find((d) => d.id === rec.id);
      if (!target) return false;
      let changed = false;
      const now = Date.now();
      if (now - target.lastSeenAt > 60_000) { target.lastSeenAt = now; changed = true; }
      const ipText = String(ip || "").slice(0, 64);
      if (ipText && target.lastIp !== ipText) { target.lastIp = ipText; changed = true; }
      if (!target.os && cred.os) { target.os = cred.os; changed = true; }
      if (cred.label && target.label !== cred.label) { target.label = cred.label; changed = true; }
      if (refreshDeviceInfo(target, cred)) changed = true;
      if (changed) profile.devices = devices;
      return changed;
    }
    // Register or refresh the presented device on a PIN-proven request
    // (the PIN is the master key: proving it also re-verifies the
    // device, silently moving its OS/IP baseline and clearing any
    // pending challenge for it). Returns "cap" when a NEW device would
    // exceed MAX_DEVICES — the caller answers 409; registrations are
    // never silently dropped or rotated.
    async function registerOrTouchDevice(profile, cred, ip) {
      if (!cred) return "none";
      const devices = cleanDeviceList(profile.devices);
      profile.devices = devices;
      const rec = devices.find((d) => d.id === cred.id);
      const now = Date.now();
      if (rec) {
        if ((await hashDeviceSecret(cred.secret)) !== rec.secretHash) return "none";
        let changed = false;
        if (now - rec.lastSeenAt > 60_000) { rec.lastSeenAt = now; changed = true; }
        const ipText = String(ip || "").slice(0, 64);
        if (ipText && rec.lastIp !== ipText) { rec.lastIp = ipText; changed = true; }
        if (cred.os && rec.os !== cred.os) { rec.os = cred.os; changed = true; }
        if (cred.label && rec.label !== cred.label) { rec.label = cred.label; changed = true; }
        if (refreshDeviceInfo(rec, cred)) changed = true;
        const ch = cleanChallenge(profile.deviceChallenge);
        if (ch && ch.deviceId === cred.id) { profile.deviceChallenge = null; changed = true; }
        return changed ? "changed" : "none";
      }
      if (devices.length >= MAX_DEVICES) return "cap";
      devices.push({
        id: cred.id,
        label: cred.label || "Browser",
        os: cred.os || "",
        secretHash: await hashDeviceSecret(cred.secret),
        createdAt: now,
        lastSeenAt: now,
        lastIp: String(ip || "").slice(0, 64),
        screen: cred.screen,
        ram: cred.ram,
      });
      return "changed";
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
      const known = ["first_jump", "coin_collector", "platform_hopper", "platform_master", "halloween_explorer", "big-frog-drop"];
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
    function publicProfile(profile, authed = false) {
      const pub = {
        name: profile.name,
        coins: profile.coins,
        coinsEarned: Number.isSafeInteger(profile.coinsEarned) ? profile.coinsEarned : profile.coins,
        coinsSpent: Number.isSafeInteger(profile.coinsSpent) ? profile.coinsSpent : 0,
        shop: profile.shop || null,
        achievements: profile.achievements || null,
        pinSet: Boolean(profile.pinHash),
        updatedAt: profile.updatedAt,
      };
      // Linked devices + security question texts are owner-only data:
      // they ride along only on responses the requester authenticated
      // for (PIN or a linked device). Locked/unauthed responses keep
      // exactly their old shape, and answer/secret hashes never leave.
      if (authed) {
        pub.devices = publicDevices(profile);
        pub.security = publicSecurity(profile);
      }
      return pub;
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
      // PIN gate: a locked profile only accepts writes that present its
      // PIN — or a linked device's credential (2026-12-27). A device
      // credential never counts as the PIN itself: changing/removing
      // the PIN and setting security questions stay PIN-only below.
      let pinVerified = false;
      let deviceVerified = false;
      let matchedDevice = null;
      const cred = deviceCredFrom(request);
      const requestIp = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
      if (existing && existing.pinHash) {
        const ip = requestIp;
        const pinOk = pin !== "" && (await frogPinHash(rawName, pin)) === existing.pinHash;
        if (pinOk) {
          pinVerified = true;
          await pinRecordSuccess(env, rawName, ip);
        } else {
          const match = await matchDevice(existing, cred);
          if (match && !match.challenge) {
            deviceVerified = true;
            matchedDevice = match.device;
          } else if (match && match.challenge && cleanSecurity(existing.security)) {
            // A linked device whose OS changed: park a security
            // challenge on the profile and refuse the write until the
            // challenge is answered (see /security-answer).
            const question = issueChallenge(existing, match.device.id);
            await env.LEVELS.put(key, JSON.stringify(existing));
            return json({ error: "Security check", securityCheck: true, question }, 403, headers);
          } else if ((await pinLocked(env, rawName, ip)) || (await pinNameLocked(env, rawName, ip))) {
            return json({ error: "Too many wrong PIN tries. Wait a few minutes and try again." }, 429, headers);
          } else {
            if (pin) await pinRecordFail(env, rawName, ip);
            return json({ error: "That frog name is locked with a different PIN.", pinRequired: true }, 403, headers);
          }
        }
      }
      // Setting/changing security questions requires the PIN itself —
      // a linked device alone is not enough (2026-12-27).
      if (body.security !== undefined && existing && existing.pinHash && !pinVerified) {
        return json({ error: "Setting security questions needs your PIN.", pinRequired: true }, 403, headers);
      }
      // A stored stamp further than the skew window ahead of the server
      // clock cannot be a real save time (a fast clock, or the old
      // brick attack), so it does not get to reject writes: treat it as
      // no stamp at all and let this write heal the profile (#119/#107).
      const existingTs = existing && Number.isSafeInteger(existing.updatedAt) && existing.updatedAt <= serverNow + MAX_PROFILE_TS_SKEW_MS ? existing.updatedAt : 0;
      if (existing && ts < existingTs) {
        return json({ ...publicProfile(existing, pinVerified || deviceVerified), stale: true }, 200, headers);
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
        devices: existing ? cleanDeviceList(existing.devices) : [],
        security: existing ? cleanSecurity(existing.security) : null,
        deviceChallenge: existing ? cleanChallenge(existing.deviceChallenge) : null,
        // Store the stamp in server time (never the future), so even a
        // clamped write cannot reject the next honest write (#119).
        updatedAt: Math.min(ts, serverNow),
      };
      // Setting the PIN is allowed on an unlocked profile, or on a locked
      // one when the current PIN was presented above (change-PIN case).
      // A device-only write can never move the PIN (2026-12-27).
      let newPinApplied = false;
      if (newPin && (pinVerified || !existing || !existing.pinHash)) {
        profile.pinHash = await frogPinHash(rawName, newPin);
        newPinApplied = true;
      }
      // Removing the PIN (2026-12-26, fixes #105): only when the current
      // PIN was verified by the gate above. Until now a blank newPin just
      // kept the old hash, so a set PIN could never be removed at all.
      // Removing the PIN also unlinks every device (2026-12-27): the
      // links were trusted through that PIN, and an unlocked name has
      // no lock left for a device credential to bypass.
      else if (body.removePin === true && pinVerified) {
        profile.pinHash = null;
        profile.devices = [];
        profile.deviceChallenge = null;
      }
      // Security questions (2026-12-27): a PIN-proven write may carry
      // raw answers; they are hashed before storage, never returned.
      if (body.security !== undefined) {
        const s = body.security && typeof body.security === "object" && !Array.isArray(body.security) ? body.security : {};
        const q1 = cleanDeviceText(s.q1, 120);
        const q2 = cleanDeviceText(s.q2, 120);
        const a1 = String(s.a1 == null ? "" : s.a1).trim().toLowerCase();
        const a2 = String(s.a2 == null ? "" : s.a2).trim().toLowerCase();
        if (!q1 || !q2 || a1.length < 2 || a2.length < 2) {
          return json({ error: "Security questions need two questions and answers of at least 2 characters." }, 400, headers);
        }
        profile.security = { q1, a1Hash: await hashSecurityAnswer(rawName, a1), q2, a2Hash: await hashSecurityAnswer(rawName, a2) };
      }
      // Device bookkeeping (2026-12-27): a PIN-proven request registers
      // or refreshes the presented device; a device-proven request only
      // refreshes its own last-seen/IP.
      if (cred && (pinVerified || newPinApplied)) {
        if ((await registerOrTouchDevice(profile, cred, requestIp)) === "cap") {
          return json({ error: "This frog name already has 10 linked devices. Unlink one first." }, 409, headers);
        }
      } else if (deviceVerified && matchedDevice) {
        touchDevice(profile, matchedDevice, cred, requestIp);
      }
      await env.LEVELS.put(key, JSON.stringify(profile));
      return json(publicProfile(profile, pinVerified || deviceVerified || newPinApplied), 200, headers);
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
        // PIN gate: a locked profile only gives its save to the PIN
        // owner — or to a linked device (2026-12-27). The PIN travels
        // in the x-frog-pin header (never the URL); the ?pin= fallback
        // stays only for older cached game copies.
        if (profile.pinHash) {
          const pin = cleanPin(request.headers.get("x-frog-pin") || url.searchParams.get("pin"));
          const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
          const cred = deviceCredFrom(request);
          const pinOk = pin !== "" && (await frogPinHash(wanted, pin)) === profile.pinHash;
          if (pinOk) {
            await pinRecordSuccess(env, wanted, ip);
            // A PIN-proven read registers or refreshes the presented
            // device; a NEW device beyond the cap is refused (409).
            const reg = await registerOrTouchDevice(profile, cred, ip);
            if (reg === "cap") {
              return json({ error: "This frog name already has 10 linked devices. Unlink one first." }, 409, headers);
            }
            if (reg === "changed") await env.LEVELS.put("profile:" + wanted.toLowerCase(), JSON.stringify(profile));
            return json(publicProfile(profile, true), 200, headers);
          }
          const match = await matchDevice(profile, cred);
          if (match && !match.challenge) {
            if (touchDevice(profile, match.device, cred, ip)) {
              await env.LEVELS.put("profile:" + wanted.toLowerCase(), JSON.stringify(profile));
            }
            return json(publicProfile(profile, true), 200, headers);
          }
          if (match && match.challenge && cleanSecurity(profile.security)) {
            // Linked device, new OS, questions on file: challenge —
            // the read does not happen until the answer checks out.
            const question = issueChallenge(profile, match.device.id);
            await env.LEVELS.put("profile:" + wanted.toLowerCase(), JSON.stringify(profile));
            return json({ error: "Security check", securityCheck: true, question }, 403, headers);
          }
          if ((await pinLocked(env, wanted, ip)) || (await pinNameLocked(env, wanted, ip))) {
            return json({ error: "Too many wrong PIN tries. Wait a few minutes and try again." }, 429, headers);
          }
          if (pin) await pinRecordFail(env, wanted, ip);
          return json({ name: profile.name, pinRequired: true, pinSet: true }, 403, headers);
        }
        return json(publicProfile(profile), 200, headers);
      } catch {
        return json({ error: "Profile data is broken." }, 500, headers);
      }
    }

    // ===== Unlink a device (2026-12-27): PIN-only. The PIN may travel
    // in the x-frog-pin header or the JSON body, and is checked exactly
    // like a profile write, brute-force gate included.
    const unlinkMatch = /^\/profile\/(.+)\/devices\/unlink$/.exec(url.pathname);
    if (unlinkMatch && request.method === "POST") {
      if (!env.LEVELS) return json({ error: "Profile storage is not set up yet." }, 503, headers);
      let wanted = "";
      try { wanted = cleanNameText(decodeURIComponent(unlinkMatch[1])); } catch { wanted = ""; }
      if (!wanted) return json({ error: "Choose a frog name first." }, 400, headers);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object." }, 400, headers);
      const deviceId = String(body.deviceId || "");
      if (!/^[A-Za-z0-9_-]{8,64}$/.test(deviceId)) return json({ error: "Device id is not valid." }, 400, headers);
      const key = "profile:" + wanted.toLowerCase();
      const raw = await env.LEVELS.get(key);
      if (!raw) return json({ error: "Profile not found." }, 404, headers);
      let profile = null;
      try { profile = JSON.parse(raw); } catch { profile = null; }
      if (!profile) return json({ error: "Profile data is broken." }, 500, headers);
      if (profile.pinHash) {
        const pin = cleanPin(request.headers.get("x-frog-pin") || body.pin);
        const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
        const pinOk = pin !== "" && (await frogPinHash(wanted, pin)) === profile.pinHash;
        if (pinOk) {
          await pinRecordSuccess(env, wanted, ip);
        } else if ((await pinLocked(env, wanted, ip)) || (await pinNameLocked(env, wanted, ip))) {
          return json({ error: "Too many wrong PIN tries. Wait a few minutes and try again." }, 429, headers);
        } else {
          if (pin) await pinRecordFail(env, wanted, ip);
          return json({ error: "That frog name is locked with a different PIN.", pinRequired: true }, 403, headers);
        }
      }
      profile.devices = cleanDeviceList(profile.devices).filter((d) => d.id !== deviceId);
      const ch = cleanChallenge(profile.deviceChallenge);
      if (ch && ch.deviceId === deviceId) profile.deviceChallenge = null;
      await env.LEVELS.put(key, JSON.stringify(profile));
      return json({ devices: publicDevices(profile) }, 200, headers);
    }

    // ===== Answer a device security challenge (2026-12-27): the
    // challenged device proves itself with its own credential plus one
    // of the profile's security answers. A correct answer moves the
    // device's OS/IP baseline to the presented values and clears the
    // challenge; three wrong answers unlink the device, and re-linking
    // then needs the PIN again.
    const answerMatch = /^\/profile\/(.+)\/security-answer$/.exec(url.pathname);
    if (answerMatch && request.method === "POST") {
      if (!env.LEVELS) return json({ error: "Profile storage is not set up yet." }, 503, headers);
      let wanted = "";
      try { wanted = cleanNameText(decodeURIComponent(answerMatch[1])); } catch { wanted = ""; }
      if (!wanted) return json({ error: "Choose a frog name first." }, 400, headers);
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object." }, 400, headers);
      const cred = deviceCredFrom(request);
      const deviceId = String(body.deviceId || "");
      if (!cred || cred.id !== deviceId) return json({ error: "Device check failed." }, 403, headers);
      const key = "profile:" + wanted.toLowerCase();
      const raw = await env.LEVELS.get(key);
      if (!raw) return json({ error: "Profile not found." }, 404, headers);
      let profile = null;
      try { profile = JSON.parse(raw); } catch { profile = null; }
      if (!profile) return json({ error: "Profile data is broken." }, 500, headers);
      const sec = cleanSecurity(profile.security);
      const ch = cleanChallenge(profile.deviceChallenge);
      if (!sec || !ch || ch.deviceId !== deviceId) {
        // No live challenge for this device (never issued, already
        // answered, or expired): clear any stale record and say so.
        if (profile.deviceChallenge) {
          profile.deviceChallenge = null;
          await env.LEVELS.put(key, JSON.stringify(profile));
        }
        return json({ error: "That security check expired. Sync again to get a new one." }, 400, headers);
      }
      const devices = cleanDeviceList(profile.devices);
      const rec = devices.find((d) => d.id === deviceId);
      if (!rec) {
        profile.deviceChallenge = null;
        await env.LEVELS.put(key, JSON.stringify(profile));
        return json({ error: "That security check expired. Sync again to get a new one." }, 400, headers);
      }
      if ((await hashDeviceSecret(cred.secret)) !== rec.secretHash) {
        return json({ error: "Device check failed." }, 403, headers);
      }
      const answer = String(body.answer == null ? "" : body.answer);
      if (!answer.trim()) return json({ error: "Type your answer first." }, 400, headers);
      const answerHash = await hashSecurityAnswer(wanted, answer);
      const ip = request.headers.get("CF-Connecting-IP") || request.headers.get("x-forwarded-for") || "unknown";
      if (answerHash === sec.a1Hash || answerHash === sec.a2Hash) {
        if (cred.os) rec.os = cred.os;
        rec.lastIp = String(ip).slice(0, 64);
        rec.lastSeenAt = Date.now();
        refreshDeviceInfo(rec, cred);
        profile.devices = devices;
        profile.deviceChallenge = null;
        await env.LEVELS.put(key, JSON.stringify(profile));
        return json({ ok: true, devices: publicDevices(profile) }, 200, headers);
      }
      ch.tries += 1;
      if (ch.tries >= 3) {
        profile.devices = devices.filter((d) => d.id !== deviceId);
        profile.deviceChallenge = null;
        await env.LEVELS.put(key, JSON.stringify(profile));
        return json({ error: "Too many wrong answers — this device was unlinked. Enter your PIN to link it again.", unlinked: true }, 403, headers);
      }
      profile.deviceChallenge = ch;
      await env.LEVELS.put(key, JSON.stringify(profile));
      return json({ error: "Wrong answer.", securityCheck: true, question: ch.questionIndex === 1 ? sec.q2 : sec.q1, triesLeft: 3 - ch.tries }, 403, headers);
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
      // WORLD ROOM: while the Big Frog Drop window is open, a create that
      // asks for the fixed world code opens the one worldwide room — the
      // first frog creates it, and everyone after that gets the same code
      // back (200) so the whole world lands in the same room.
      if (body.code === WORLD_ROOM_CODE && frogDropWaitingOpen()) {
        const worldRoom = env.ROOMS.get(env.ROOMS.idFromName(WORLD_ROOM_CODE));
        const worldResponse = await worldRoom.fetch("https://room.internal/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ mode: WORLD_ROOM_MODE, world: true }),
        });
        const worldResult = await worldResponse.json().catch(() => ({}));
        if (worldResponse.ok) {
          // Report the room's ACTUAL mode (never the requested one), so a
          // caller can never be told the world room is in a mode it is not.
          return json({ code: WORLD_ROOM_CODE, mode: worldResult.mode || WORLD_ROOM_MODE, capacity: reportedCapacity() }, worldResponse.status, headers);
        }
        return json({ error: "Could not open the world room. Please try again." }, 503, headers);
      }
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
        return json({ code, mode, capacity: reportedCapacity() }, 201, headers);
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
          // worldRoom is set here, after the spread, so a client cannot
          // forge it: it is true only for the fixed world code (2026-12-31).
          body: JSON.stringify({ ...body, ip, worldRoom: code === WORLD_ROOM_CODE }),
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
    // Lobby race state (2026-12-28): the host is the first frog to connect
    // (promoted to the longest-joined frog if the host leaves); raceStart
    // is the shared GO time the host picked; finishes is the race's
    // finish order. All three survive a Durable Object restart.
    this.hostId = "";
    this.raceStart = null;
    this.finishes = [];
    this.ctx.blockConcurrencyWhile(async () => {
      this.roomCreated = (await this.ctx.storage.get("created")) === true;
      this.roomMode = (await this.ctx.storage.get("mode")) || "level";
      const savedStart = await this.ctx.storage.get("startedAt");
      if (Number.isFinite(savedStart)) this.roomStartedAt = savedStart;
      else if (this.roomCreated) await this.ctx.storage.put("startedAt", this.roomStartedAt);
      this.hostId = (await this.ctx.storage.get("hostId")) || "";
      const savedRace = await this.ctx.storage.get("raceStart");
      if (Number.isFinite(savedRace)) this.raceStart = savedRace;
      const savedFinishes = await this.ctx.storage.get("finishes");
      if (Array.isArray(savedFinishes)) this.finishes = savedFinishes;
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
      const body = await readJsonObject(request);
      if (!body) return json({ error: "Send a JSON object with a game mode." }, 400);
      // World room create (2026-12-31 fix): the fixed Big Frog Drop room
      // always plays the canonical event mode. The requested mode is
      // ignored; a room that already exists in another mode (poisoned by
      // an early mismatched create) is healed back to the canonical
      // mode, and the response reports the room's ACTUAL mode.
      if (body.world === true) {
        if (!this.roomCreated) {
          this.roomCreated = true;
          this.roomMode = WORLD_ROOM_MODE;
          this.roomStartedAt = Date.now();
          this.hostId = "";
          this.raceStart = null;
          this.finishes = [];
          await this.ctx.storage.delete(["hostId", "raceStart", "finishes", "joinSeq"]);
          await this.ctx.storage.put({ created: true, mode: WORLD_ROOM_MODE, startedAt: this.roomStartedAt });
          await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_TTL_MS);
          return json({ ok: true, mode: this.roomMode, created: true }, 201);
        }
        if (this.roomMode !== WORLD_ROOM_MODE) {
          this.roomMode = WORLD_ROOM_MODE;
          await this.ctx.storage.put("mode", WORLD_ROOM_MODE);
        }
        return json({ ok: true, mode: this.roomMode, created: false });
      }
      if (this.roomCreated) return json({ error: "Room code already exists." }, 409);
      if (!ALLOWED_MODES.has(body.mode)) return json({ error: "Invalid game mode." }, 400);
      this.roomCreated = true;
      this.roomMode = body.mode;
      this.roomStartedAt = Date.now();
      this.hostId = "";
      this.raceStart = null;
      this.finishes = [];
      await this.ctx.storage.delete(["hostId", "raceStart", "finishes", "joinSeq"]);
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
      // with fake tickets and block the whole room. Exception (2026-12-31
      // fix): while the Big Frog Drop window is open, the world room is
      // unlimited — including per network — so the 11th player from one
      // household or school NAT is no longer turned away. Normal rooms
      // and out-of-window joins keep the limit exactly as before.
      const now = Date.now();
      const unlimitedWorldJoin = body.worldRoom === true && frogDropWaitingOpen(now);
      if (!unlimitedWorldJoin) {
        const logKey = "joinip:" + ip;
        const recent = ((await this.ctx.storage.get(logKey)) || []).filter(t => now - t < JOIN_RATE_WINDOW_MS);
        if (recent.length >= JOIN_RATE_MAX_PER_IP) {
          return json({ error: "Too many join tries. Wait a minute and try again." }, 429);
        }
        recent.push(now);
        await this.ctx.storage.put(logKey, recent);
      }
      let pendingForIp = 0;
      for (const [, ticket] of await this.ctx.storage.list({ prefix: "ticket:" })) {
        if (ticket && ticket.ip === ip && ticket.expiresAt > now) pendingForIp++;
      }
      if (pendingForIp >= MAX_PENDING_TICKETS_PER_IP) {
        return json({ error: "Too many join tries. Wait a minute and try again." }, 429);
      }
      const capacity = roomCapacity();
      if (await this.countReservations() >= capacity) {
        return json({ error: "This room is full (" + capacity + "/" + capacity + " players)." }, 409);
      }
      const token = crypto.randomUUID();
      await this.ctx.storage.put("ticket:" + token, {
        name, mode: this.roomMode, skin: cleanSkin(body.skin), hat: cleanHat(body.hat), ip, owner,
        createdAt: Date.now(), expiresAt: Date.now() + TICKET_TTL_MS,
      });
      // Two joins at the same moment can both pass the first count, so count
      // again with this ticket included and give the spot back if it overfilled.
      if (await this.countReservations() > capacity) {
        await this.ctx.storage.delete("ticket:" + token);
        return json({ error: "This room is full (" + capacity + "/" + capacity + " players)." }, 409);
      }
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_TTL_MS);
      return json({ token, name, mode: this.roomMode, capacity: reportedCapacity() });
    }

    if (url.pathname === "/connect" && request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const token = url.searchParams.get("token") || "";
      const ticket = await this.ctx.storage.get("ticket:" + token);
      if (!ticket || ticket.expiresAt <= Date.now()) {
        if (ticket) await this.ctx.storage.delete("ticket:" + token);
        return json({ error: "Join ticket expired. Please join the room again." }, 401);
      }
      const active = this.ctx.getWebSockets().filter(ws => ws.deserializeAttachment()?.joined).length;
      const connectCapacity = roomCapacity();
      if (active >= connectCapacity) return json({ error: "This room is full (" + connectCapacity + "/" + connectCapacity + " players)." }, 409);
      await this.ctx.storage.delete("ticket:" + token);
      // If the room filled while the ticket was being used, hand the ticket
      // back so the player can retry instead of joining all over again.
      if (this.ctx.getWebSockets().filter(ws => ws.deserializeAttachment()?.joined).length >= connectCapacity) {
        await this.ctx.storage.put("ticket:" + token, ticket);
        return json({ error: "This room is full (" + connectCapacity + "/" + connectCapacity + " players)." }, 409);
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
      // Lobby host (2026-12-28): join order is kept so the host can be
      // promoted fairly, and the first frog to connect becomes the host —
      // in practice that is the room creator, who connects in the same
      // click flow that created the room.
      player.joinSeq = ((await this.ctx.storage.get("joinSeq")) || 0) + 1;
      await this.ctx.storage.put("joinSeq", player.joinSeq);
      if (!this.hostId) {
        this.hostId = player.playerId;
        await this.ctx.storage.put("hostId", this.hostId);
      }
      player.host = player.playerId === this.hostId;
      server.serializeAttachment(player);
      this.ctx.acceptWebSocket(server);
      const players = this.getPlayers();
      server.send(JSON.stringify({
        type: "welcome", playerId: player.playerId, players, capacity: reportedCapacity(), owner: player.owner === true,
        roomElapsedMs: Math.max(0, Date.now() - this.roomStartedAt),
        host: player.host === true, hostId: this.hostId,
        raceStartElapsedMs: this.raceStart ? this.raceStart - this.roomStartedAt : null,
        finishes: this.finishes,
      }));
      this.broadcast({ type: "player-joined", player: this.publicPlayer(player) }, server);
      await this.ctx.storage.setAlarm(Date.now() + ROOM_IDLE_TTL_MS);
      return new Response(null, { status: 101, webSocket: client });
    }
    return json({ error: "Not found" }, 404);
  }

  publicPlayer(player) {
    return {
      id: player.playerId, name: player.name, mode: player.mode, owner: player.owner === true, host: player.host === true,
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
    } else if (data.type === "stomp") {
      // Big Frog Drop stomp (2026-12-28): during the event window only, a
      // player who lands on another frog's head eliminates them. The worker
      // only relays the claim to the target socket; the victim's own client
      // performs the respawn. Rate-limited per sender like the admin tools.
      if (!frogDropEventActive()) return;
      const targetId = String(data.targetId || "");
      if (!targetId || targetId === player.playerId) return;
      const now = Date.now();
      if (now - (player.stompAt || 0) < 500) return;
      // Validation (2026-12-31 fix): a claim is only relayed when it is
      // plausible — a race is actually running (the shared GO time has
      // passed), the sender is really playing (a position update arrived
      // within the last 5 seconds), and this sender has not stomped this
      // same target inside the design's 2-second per-target cooldown.
      // The cooldown used to exist only in the honest client's sending
      // code, so a modified client could stomp anyone, anywhere, on a
      // 500 ms loop without ever sending a position.
      if (!this.raceStart || now < this.raceStart) return;
      if (now - (player.lastMoveAt || 0) > 5000) return;
      const stompTargets = player.stompTargets && typeof player.stompTargets === "object" ? player.stompTargets : {};
      if (now - (stompTargets[targetId] || 0) < 2000) return;
      stompTargets[targetId] = now;
      for (const id of Object.keys(stompTargets)) {
        if (id !== targetId && now - stompTargets[id] >= 2000) delete stompTargets[id];
      }
      player.stompTargets = stompTargets;
      player.stompAt = now;
      ws.serializeAttachment(player);
      for (const other of this.ctx.getWebSockets()) {
        const target = other.deserializeAttachment();
        if (!target?.joined || target.playerId !== targetId) continue;
        try { other.send(JSON.stringify({ type: "stomped", byId: player.playerId, byName: player.name })); } catch (_) { /* already gone */ }
      }
    } else if (data.type === "start-race") {
      // Lobby race start (2026-12-28): only the room host may start the
      // race, and only once per room — the check lives here in the worker,
      // not just in the client's hidden button. The worker picks one
      // shared GO time a few seconds out and broadcasts it, so every
      // client counts 3 · 2 · 1 against the same instant (sent both as an
      // epoch time and as room-relative milliseconds, which is what the
      // clients' synced room clock measures).
      if (!player.host || this.raceStart) return;
      // Party waiting room (2026-12-31): while the waiting room is open
      // but the party has not started, nobody can go ahead early — the
      // host's start is refused and the host is told when the race opens.
      if (frogDropWaitingOnly()) {
        try { ws.send(JSON.stringify({ type: "race-waiting", startsAt: EVENT_CAP_START_MS })); } catch (_) { /* already gone */ }
        return;
      }
      this.raceStart = Date.now() + 3500;
      await this.ctx.storage.put("raceStart", this.raceStart);
      this.broadcast({ type: "race-start", startAt: this.raceStart, startElapsedMs: this.raceStart - this.roomStartedAt });
    } else if (data.type === "finished") {
      // Race finish (2026-12-28): the first time each frog reports
      // finishing the level after GO, the worker records the finish
      // order and tells the whole room. Infinite Explore has no finish
      // line, so reports from those rooms are ignored. Like positions,
      // finishes are client-reported; the worker keeps the order honest
      // by accepting only one finish per frog, only after GO.
      if (!this.raceStart || this.roomMode === "infinite") return;
      // Finishes count only at or after GO (2026-12-31 fix): the old
      // 1.5-second early tolerance let a modified client bank a place
      // before the race had begun. Clock sync is handled by the
      // room-relative elapsed clock, so no epsilon is needed here.
      if (Date.now() < this.raceStart) return;
      if (this.finishes.some(f => f.id === player.playerId)) return;
      const place = this.finishes.length + 1;
      this.finishes.push({ id: player.playerId, name: player.name, place });
      await this.ctx.storage.put("finishes", this.finishes);
      this.broadcast({ type: "player-finished", playerId: player.playerId, name: player.name, place });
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
      // A valid position report proves the sender is really playing;
      // the stomp relay checks this stamp for recency (2026-12-31).
      player.lastMoveAt = now;
      if (Object.keys(next).every(key => next[key] === player[key])) { ws.serializeAttachment(player); return; }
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
    // Host promotion (2026-12-28): if the host leaves, the longest-joined
    // remaining frog becomes the host so the lobby can still be started.
    // If the room is empty the host seat is simply cleared.
    if (player?.joined && player.host) {
      if (remaining.length > 0) {
        let promotedSocket = null;
        let promoted = null;
        for (const socket of remaining) {
          const candidate = socket.deserializeAttachment();
          if (candidate?.joined && (!promoted || (candidate.joinSeq || Infinity) < (promoted.joinSeq || Infinity))) {
            promotedSocket = socket;
            promoted = candidate;
          }
        }
        if (promotedSocket && promoted) {
          promoted.host = true;
          promotedSocket.serializeAttachment(promoted);
          this.hostId = promoted.playerId;
          await this.ctx.storage.put("hostId", this.hostId);
          this.broadcast({ type: "host-changed", hostId: this.hostId, player: this.publicPlayer(promoted) });
        }
      } else {
        this.hostId = "";
        await this.ctx.storage.delete("hostId");
      }
    }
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
    await this.ctx.storage.delete(["hostId", "raceStart", "finishes", "joinSeq"]);
    this.roomCreated = false;
    this.hostId = "";
    this.raceStart = null;
    this.finishes = [];
  }
}
