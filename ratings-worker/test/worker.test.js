// SPDX-License-Identifier: CC0-1.0
// Run: node --test ratings-worker/test   (Node 22.5+, uses node:sqlite as a stand-in for D1)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handle, cleanup, ipPrefix, LIMITS } from "../src/worker.js";

const schema = readFileSync(new URL("../schema.sql", import.meta.url), "utf8");

/** The part of the D1 API the Worker uses, over an in-memory SQLite. */
function fakeD1() {
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const stmt = (sql, args = []) => ({
    bind: (...a) => stmt(sql, a),
    first: async () => db.prepare(sql).get(...args) ?? null,
    run: async () => db.prepare(sql).run(...args),
    all: async () => ({ results: db.prepare(sql).all(...args) }),
  });
  return { prepare: (sql) => stmt(sql), raw: db };
}

const NOW = Date.parse("2026-12-08T12:00:00Z");
const ID_A = "AAAAAAAAAAAAAAAAAAAAAA";
const ID_B = "BBBBBBBBBBBBBBBBBBBBBB";
const ID_C = "CCCCCCCCCCCCCCCCCCCCCC";
const REF = "youtube:Aa0_-Bb1Cc2";

function env() {
  return { DB: fakeD1(), HMAC_KEY: "test-hmac-key", EXPORT_TOKEN: "test-export-token" };
}

function item(over = {}) {
  return { appid: 620, ref: REF, stars: 5, startMs: 1000, endMs: 90000, ratedAt: "2026-12-08T11:59:00Z", ...over };
}

function post(e, body, { ip = "203.0.113.7", now = NOW, raw } = {}) {
  const text = raw ?? JSON.stringify(body);
  return handle(
    new Request("https://ratings.example.test/v1/ratings", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": ip, "content-length": String(text.length) },
      body: text,
    }),
    e,
    now,
  );
}

const req = (ratings, installId = ID_A) => ({ v: 1, installId, clientVersion: "0.4.0", ratings });

async function exported(e, token = "test-export-token") {
  return handle(
    new Request("https://ratings.example.test/v1/export", { headers: { authorization: "Bearer " + token } }),
    e,
    NOW,
  );
}

test("accepts a valid rating and stores only hashes", async () => {
  const e = env();
  const res = await post(e, req([item()]));
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { accepted: 1, rejected: [] });
  const row = e.DB.raw.prepare("SELECT * FROM ratings").get();
  assert.equal(row.stars, 5);
  assert.notEqual(row.install_hash, ID_A);
  assert.ok(!JSON.stringify(row).includes("203.0.113"));
  assert.ok(!JSON.stringify(row).includes(ID_A));
});

test("a re-rating overwrites", async () => {
  const e = env();
  await post(e, req([item()]));
  await post(e, req([item({ stars: 2 })]));
  const rows = e.DB.raw.prepare("SELECT stars FROM ratings").all();
  assert.deepEqual(rows.map((r) => r.stars), [2]);
});

test("schema errors are 400", async () => {
  const e = env();
  const bad = [
    { ...req([item()]), v: 2 },
    { ...req([item()]), installId: "short" },
    { ...req([item()]), clientVersion: "latest" },
    { ...req([item()]), extra: true },
    req([]),
    req(Array.from({ length: LIMITS.items + 1 }, () => item())),
  ];
  for (const b of bad) {
    assert.equal((await post(e, b)).status, 400, JSON.stringify(b).slice(0, 80));
  }
  assert.equal((await post(e, null, { raw: "{not json" })).status, 400);
});

test("bad items are rejected one by one", async () => {
  const e = env();
  const res = await post(
    e,
    req([
      item(),
      item({ appid: 0 }),
      item({ ref: "youtube:short" }),
      item({ stars: 6 }),
      item({ startMs: 5000, endMs: 4000 }),
      item({ ratedAt: "2026-12-09T12:00:00Z" }), // a day in the future
      item({ ratedAt: "2026-10-01T12:00:00Z" }), // older than 30 days
      item({ nick: "x" }),
      item({ ref: "soundtrack:620/Main Theme.flac", endMs: 0 }),
      item({ ref: "khinsider:portal-2/01. Science Is Fun", startMs: undefined, endMs: undefined }),
    ]),
  );
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.accepted, 3);
  assert.deepEqual(
    body.rejected.map((r) => r.i),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.equal(body.rejected[0].reason, "appid");
});

test("large bodies are 413", async () => {
  const e = env();
  const res = await post(e, null, { raw: JSON.stringify(req([item()])) + " ".repeat(LIMITS.bodyBytes) });
  assert.equal(res.status, 413);
});

test("requests per IP: 30 an hour, then 429 with Retry-After", async () => {
  const e = env();
  for (let i = 0; i < LIMITS.requestsPerIpHour; i++) {
    assert.equal((await post(e, req([item()]), { now: NOW + i })).status, 200);
  }
  const res = await post(e, req([item()]), { now: NOW + 100 });
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) > 0);
  // Another /64 is not limited; the same /64 is.
  assert.equal((await post(e, req([item()]), { ip: "2001:db8:1:2::5", now: NOW + 101 })).status, 200);
  // Two minutes later a token is back.
  assert.equal((await post(e, req([item()]), { now: NOW + 130_000 })).status, 200);
});

test("ratings per IP a day: 300", async () => {
  const e = env();
  let accepted = 0;
  for (let i = 0; i < 7; i++) {
    const ratings = Array.from({ length: 50 }, (_, j) => item({ appid: 1 + i * 50 + j }));
    const ids = [ID_A, ID_B, ID_C];
    const res = await post(e, req(ratings, ids[i % 3]), { now: NOW + i * 200_000 });
    if (res.status === 200) {
      accepted += (await res.json()).accepted;
    } else {
      assert.equal(res.status, 429);
    }
  }
  assert.equal(accepted, LIMITS.ratingsPerIpDay);
});

test("ratings per install a day: 200", async () => {
  const e = env();
  let accepted = 0;
  for (let i = 0; i < 5; i++) {
    const ratings = Array.from({ length: 50 }, (_, j) => item({ appid: 1 + i * 50 + j }));
    const res = await post(e, req(ratings), { ip: `198.51.100.${i}`, now: NOW + i });
    const body = await res.json();
    accepted += body.accepted;
  }
  assert.equal(accepted, LIMITS.ratingsPerInstallDay);
});

test("new install IDs per IP: 3 counted a day, more are stored but not counted", async () => {
  const e = env();
  for (let i = 0; i < 5; i++) {
    const id = String.fromCharCode(65 + i).repeat(22);
    const res = await post(e, req([item({ appid: 100 + i })], id), { now: NOW + i });
    assert.equal(res.status, 200);
  }
  const rows = e.DB.raw.prepare("SELECT appid, counted FROM ratings ORDER BY appid").all();
  assert.deepEqual(
    rows.map((r) => r.counted),
    [1, 1, 1, 0, 0],
  );
});

test("at most 2 counted installs per IP for one song", async () => {
  const e = env();
  for (const id of [ID_A, ID_B, ID_C]) {
    await post(e, req([item()], id));
  }
  const n = e.DB.raw.prepare("SELECT SUM(counted) AS n, COUNT(*) AS c FROM ratings").get();
  assert.equal(n.c, 3);
  assert.equal(n.n, LIMITS.countedInstallsPerIpRef);
});

test("export needs the token and gives counted aggregates with median trims", async () => {
  const e = env();
  await post(e, req([item({ stars: 5, startMs: 1000, endMs: 60000 })], ID_A), { ip: "192.0.2.1" });
  await post(e, req([item({ stars: 4, startMs: 3000, endMs: 0 })], ID_B), { ip: "192.0.2.2" });
  await post(e, req([item({ stars: 3, startMs: undefined, endMs: undefined })], ID_C), { ip: "192.0.2.3" });
  assert.equal((await exported(e, "wrong")).status, 401);
  const res = await exported(e);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(body.ratings, [{ appid: 620, ref: REF, n: 3, mean: 4, startMs: 2000, endMs: 60000 }]);
});

test("cleanup clears IP hashes after 7 days", async () => {
  const e = env();
  await post(e, req([item()]));
  await cleanup(e, NOW + 6 * 86_400_000);
  assert.ok(e.DB.raw.prepare("SELECT ip_hash FROM ratings").get().ip_hash);
  await cleanup(e, NOW + 8 * 86_400_000);
  assert.equal(e.DB.raw.prepare("SELECT ip_hash FROM ratings").get().ip_hash, null);
  assert.equal(e.DB.raw.prepare("SELECT COUNT(*) AS n FROM daily").get().n, 0);
});

test("routes and methods", async () => {
  const e = env();
  const get = await handle(new Request("https://ratings.example.test/v1/ratings"), e, NOW);
  assert.equal(get.status, 405);
  const nf = await handle(new Request("https://ratings.example.test/"), e, NOW);
  assert.equal(nf.status, 404);
});

test("IP prefixes", () => {
  assert.equal(ipPrefix("203.0.113.7"), "203.0.113.7");
  assert.equal(ipPrefix("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(ipPrefix("2001:0db8:0001:0002:0003:4:5:6"), "2001:db8:1:2::/64");
  assert.equal(ipPrefix("2001:db8:1:2::5"), ipPrefix("2001:db8:1:2:ffff::1"));
});
