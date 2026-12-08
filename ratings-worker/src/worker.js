// SPDX-License-Identifier: CC0-1.0
// Uvertura match ratings service (ADR-0026 §4): POST /v1/ratings from the app, GET /v1/export for the daily bot.
// Cloudflare Worker + D1. No accounts, no reads by clients. Install IDs and IP prefixes are stored only as HMACs; IP
// hashes are cleared after 7 days. No dependencies.

export const LIMITS = {
  bodyBytes: 16 * 1024,
  items: 50,
  requestsPerIpHour: 30, // token bucket
  ratingsPerIpDay: 300,
  newInstallsPerIpDay: 3, // further IDs are stored, never counted
  ratingsPerInstallDay: 200,
  countedInstallsPerIpRef: 2,
  ipKeepDays: 7,
  maxRatedAgeDays: 30,
  futureSkewMs: 5 * 60 * 1000,
  maxMs: 3_600_000,
};

const REF_PATTERNS = [
  /^youtube:[A-Za-z0-9_-]{11}$/,
  /^soundtrack:[0-9]{1,10}\/[^\x00-\x1f]{1,255}$/,
  /^khinsider:[a-z0-9-]{1,120}\/[^\x00-\x1f/]{1,255}$/,
];
const INSTALL_ID = /^[A-Za-z0-9_-]{22}$/;
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const TOP_KEYS = new Set(["v", "installId", "clientVersion", "ratings"]);
const ITEM_KEYS = new Set(["appid", "ref", "stars", "startMs", "endMs", "ratedAt"]);

const json = (status, body, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });

const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

/** The request's top-level shape (400 when wrong). Returns an error text or "". */
export function checkRequest(body) {
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    return "body must be an object";
  }
  for (const k of Object.keys(body)) {
    if (!TOP_KEYS.has(k)) {
      return `unknown field ${k}`;
    }
  }
  if (body.v !== 1) {
    return "v must be 1";
  }
  if (typeof body.installId !== "string" || !INSTALL_ID.test(body.installId)) {
    return "installId must be 22 base64url characters";
  }
  if (typeof body.clientVersion !== "string" || body.clientVersion.length > 32 || !SEMVER.test(body.clientVersion)) {
    return "clientVersion must be SemVer, at most 32 characters";
  }
  if (!Array.isArray(body.ratings) || body.ratings.length < 1 || body.ratings.length > LIMITS.items) {
    return `ratings must have 1 to ${LIMITS.items} items`;
  }
  return "";
}

/** One rating item (all or nothing). Returns a reason or "". */
export function checkItem(it, now) {
  if (it === null || typeof it !== "object" || Array.isArray(it)) {
    return "not an object";
  }
  for (const k of Object.keys(it)) {
    if (!ITEM_KEYS.has(k)) {
      return `unknown field ${k}`;
    }
  }
  if (!isInt(it.appid, 1, 2_147_483_647)) {
    return "appid";
  }
  if (typeof it.ref !== "string" || !REF_PATTERNS.some((re) => re.test(it.ref))) {
    return "ref";
  }
  if (!isInt(it.stars, 1, 5)) {
    return "stars";
  }
  if (it.startMs !== undefined && !isInt(it.startMs, 0, LIMITS.maxMs)) {
    return "startMs";
  }
  if (it.endMs !== undefined) {
    if (!isInt(it.endMs, 0, LIMITS.maxMs) || (it.endMs !== 0 && it.endMs <= (it.startMs ?? 0))) {
      return "endMs";
    }
  }
  if (typeof it.ratedAt !== "string" || !RFC3339_UTC.test(it.ratedAt)) {
    return "ratedAt";
  }
  const at = Date.parse(it.ratedAt);
  if (Number.isNaN(at) || at > now + LIMITS.futureSkewMs || at < now - LIMITS.maxRatedAgeDays * 86_400_000) {
    return "ratedAt";
  }
  return "";
}

/** The limited prefix of an address: IPv4 /32, IPv6 /64 (ADR-0026 §4). */
export function ipPrefix(ip) {
  const s = (ip ?? "").trim();
  if (!s.includes(":")) {
    return s;
  }
  // Expand "::" and keep the first four groups.
  const [head, tail = ""] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = s.includes("::") ? (tail ? tail.split(":") : []) : [];
  const groups = s.includes("::") ? [...h, ...Array(Math.max(8 - h.length - t.length, 0)).fill("0"), ...t] : h;
  return groups
    .slice(0, 4)
    .map((g) => (g || "0").toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":") + "::/64";
}

const enc = new TextEncoder();
const keyCache = new Map();

/** HMAC-SHA-256 of text under the server key, base64url. */
export async function hmac(secret, text) {
  let key = keyCache.get(secret);
  if (!key) {
    key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    keyCache.set(secret, key);
  }
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  let bin = "";
  for (const b of sig) {
    bin += String.fromCharCode(b);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const day = (now) => new Date(now).toISOString().slice(0, 10);

/** Token bucket for requests per IP hash; returns 0 when allowed, else seconds to wait. */
async function takeToken(db, ipHash, now) {
  const cap = LIMITS.requestsPerIpHour;
  const perMs = cap / 3_600_000;
  const row = await db.prepare("SELECT tokens, updated_ms FROM ip_bucket WHERE ip_hash = ?").bind(ipHash).first();
  let tokens = cap;
  if (row) {
    tokens = Math.min(cap, row.tokens + (now - row.updated_ms) * perMs);
  }
  if (tokens < 1) {
    await db.prepare("UPDATE ip_bucket SET tokens = ?, updated_ms = ? WHERE ip_hash = ?").bind(tokens, now, ipHash).run();
    return Math.ceil((1 - tokens) / perMs / 1000);
  }
  await db
    .prepare(
      `INSERT INTO ip_bucket(ip_hash, tokens, updated_ms) VALUES (?, ?, ?)
       ON CONFLICT(ip_hash) DO UPDATE SET tokens = excluded.tokens, updated_ms = excluded.updated_ms`,
    )
    .bind(ipHash, tokens - 1, now)
    .run();
  return 0;
}

/** A daily counter; returns how much of `want` fits under `max` and adds it. */
async function takeDaily(db, key, want, max, now) {
  const d = day(now);
  const row = await db.prepare("SELECT n FROM daily WHERE key = ? AND day = ?").bind(key, d).first();
  const used = row?.n ?? 0;
  const got = Math.max(0, Math.min(want, max - used));
  if (got > 0) {
    await db
      .prepare(
        `INSERT INTO daily(key, day, n) VALUES (?, ?, ?)
         ON CONFLICT(key, day) DO UPDATE SET n = n + excluded.n`,
      )
      .bind(key, d, got)
      .run();
  }
  return got;
}

/** POST /v1/ratings. */
export async function postRatings(request, env, now) {
  const len = Number(request.headers.get("content-length") ?? "0");
  if (len > LIMITS.bodyBytes) {
    return json(413, { error: "too large" });
  }
  const db = env.DB;
  const ipHash = await hmac(env.HMAC_KEY, "ip:" + ipPrefix(request.headers.get("cf-connecting-ip")));
  // Limits by IP come first, before the body is parsed (ADR-0026 §4).
  const wait = await takeToken(db, ipHash, now);
  if (wait > 0) {
    return json(429, { error: "rate limited" }, { "retry-after": String(wait) });
  }
  const raw = await request.text();
  if (enc.encode(raw).length > LIMITS.bodyBytes) {
    return json(413, { error: "too large" });
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: "not JSON" });
  }
  const bad = checkRequest(body);
  if (bad) {
    return json(400, { error: bad });
  }
  const ipRoom = await takeDaily(db, "ip:" + ipHash, body.ratings.length, LIMITS.ratingsPerIpDay, now);
  if (ipRoom === 0) {
    return json(429, { error: "rate limited" }, { "retry-after": String(secondsToMidnight(now)) });
  }

  const installHash = await hmac(env.HMAC_KEY, "install:" + body.installId);
  const nowIso = new Date(now).toISOString();
  let install = await db.prepare("SELECT counted FROM installs WHERE install_hash = ?").bind(installHash).first();
  if (!install) {
    const fresh = await takeDaily(db, "new:" + ipHash, 1, LIMITS.newInstallsPerIpDay, now);
    install = { counted: fresh > 0 ? 1 : 0 };
    await db
      .prepare("INSERT INTO installs(install_hash, counted, first_seen) VALUES (?, ?, ?) ON CONFLICT DO NOTHING")
      .bind(installHash, install.counted, nowIso)
      .run();
  }
  const installRoom = await takeDaily(db, "install:" + installHash, ipRoom, LIMITS.ratingsPerInstallDay, now);

  const rejected = [];
  let accepted = 0;
  for (const [i, it] of body.ratings.entries()) {
    if (i >= ipRoom || accepted >= installRoom) {
      rejected.push({ i, reason: "limit" });
      continue;
    }
    const reason = checkItem(it, now);
    if (reason) {
      rejected.push({ i, reason });
      continue;
    }
    // Counted: an install that counts, and at most 2 counted installs per IP hash for this (appid, ref).
    let counted = install.counted;
    if (counted) {
      const others = await db
        .prepare(
          `SELECT COUNT(*) AS n FROM ratings WHERE appid = ? AND ref = ? AND ip_hash = ? AND counted = 1
           AND install_hash <> ?`,
        )
        .bind(it.appid, it.ref, ipHash, installHash)
        .first();
      if ((others?.n ?? 0) >= LIMITS.countedInstallsPerIpRef) {
        counted = 0;
      }
    }
    await db
      .prepare(
        `INSERT INTO ratings(appid, ref, install_hash, stars, start_ms, end_ms, rated_at, received_at, ip_hash, counted)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(appid, ref, install_hash) DO UPDATE SET stars = excluded.stars, start_ms = excluded.start_ms,
           end_ms = excluded.end_ms, rated_at = excluded.rated_at, received_at = excluded.received_at,
           ip_hash = excluded.ip_hash, counted = excluded.counted`,
      )
      .bind(it.appid, it.ref, installHash, it.stars, it.startMs ?? null, it.endMs ?? null, it.ratedAt, nowIso, ipHash, counted)
      .run();
    accepted++;
  }
  return json(200, { accepted, rejected });
}

function secondsToMidnight(now) {
  const next = new Date(now);
  next.setUTCHours(24, 0, 0, 0);
  return Math.ceil((next.getTime() - now) / 1000);
}

function median(values) {
  if (values.length === 0) {
    return null;
  }
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
}

/** GET /v1/export (bearer token): per (appid, ref) the counted installs n, the mean and the median shared trims. */
export async function exportRatings(request, env) {
  const auth = request.headers.get("authorization") ?? "";
  if (!env.EXPORT_TOKEN || !(await sameText(auth, "Bearer " + env.EXPORT_TOKEN))) {
    return json(401, { error: "unauthorized" });
  }
  const { results } = await env.DB.prepare(
    "SELECT appid, ref, stars, start_ms, end_ms FROM ratings WHERE counted = 1 ORDER BY appid, ref",
  ).all();
  const byKey = new Map();
  for (const r of results) {
    const k = r.appid + "\n" + r.ref;
    let a = byKey.get(k);
    if (!a) {
      a = { appid: r.appid, ref: r.ref, n: 0, sum: 0, starts: [], ends: [] };
      byKey.set(k, a);
    }
    a.n++;
    a.sum += r.stars;
    if (r.start_ms !== null && r.start_ms !== undefined) {
      a.starts.push(r.start_ms);
    }
    if (r.end_ms !== null && r.end_ms !== undefined && r.end_ms > 0) {
      a.ends.push(r.end_ms);
    }
  }
  const out = [...byKey.values()].map((a) => ({
    appid: a.appid,
    ref: a.ref,
    n: a.n,
    mean: Math.round((a.sum / a.n) * 100) / 100,
    startMs: median(a.starts),
    endMs: median(a.ends),
  }));
  return json(200, { v: 1, generatedAt: new Date().toISOString(), ratings: out });
}

/** Constant-time text comparison through HMAC digests. */
async function sameText(a, b) {
  const [x, y] = await Promise.all([hmac("compare", a), hmac("compare", b)]);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    diff |= x.charCodeAt(i) ^ y.charCodeAt(i);
  }
  return diff === 0;
}

/** Daily cron: IP hashes are kept 7 days, counters 2 days, buckets a day. */
export async function cleanup(env, now) {
  const db = env.DB;
  const cut = new Date(now - LIMITS.ipKeepDays * 86_400_000).toISOString();
  await db.prepare("UPDATE ratings SET ip_hash = NULL WHERE ip_hash IS NOT NULL AND received_at < ?").bind(cut).run();
  await db.prepare("DELETE FROM daily WHERE day < ?").bind(day(now - 2 * 86_400_000)).run();
  await db.prepare("DELETE FROM ip_bucket WHERE updated_ms < ?").bind(now - 86_400_000).run();
}

export async function handle(request, env, now = Date.now()) {
  const url = new URL(request.url);
  if (url.pathname === "/v1/ratings") {
    if (request.method !== "POST") {
      return json(405, { error: "POST only" }, { allow: "POST" });
    }
    if (!(request.headers.get("content-type") ?? "").startsWith("application/json")) {
      return json(400, { error: "Content-Type must be application/json" });
    }
    return postRatings(request, env, now);
  }
  if (url.pathname === "/v1/export" && request.method === "GET") {
    return exportRatings(request, env);
  }
  return json(404, { error: "not found" });
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (err) {
      console.error("ratings worker", err);
      return json(500, { error: "internal" });
    }
  },
  async scheduled(_event, env) {
    await cleanup(env, Date.now());
  },
};
