import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import * as pagesMod from "../functions/api/[[path]].js";
import workerMod from "../workers/stats-api/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

function createMockDB(canaryRows = []) {
  const queries = [];
  const db = {
    queries,
    prepare(sql) {
      return {
        bind(...params) {
          return {
            async all() {
              queries.push({ sql, params, op: "all" });
              return { results: canaryRows };
            },
            async first() {
              queries.push({ sql, params, op: "first" });
              return canaryRows[0] || null;
            },
            async run() {
              queries.push({ sql, params, op: "run" });
              return { success: true };
            },
          };
        },
      };
    },
  };
  return db;
}

const CANARY_ROWS = [
  {
    id: 1,
    log_uuid: "canary-uuid-1",
    order_number: "999",
    customer_name: "Canary Customer",
    status: "done",
    prep_seconds: 120,
    created_at: "2026-06-01T12:00:00Z",
  },
];

test("Pages Function GET /api/stats fails closed (503) when STATS_PIN is unset or empty", async () => {
  for (const envPin of [undefined, "", "   "]) {
    const mockDB = createMockDB(CANARY_ROWS);
    const res = await pagesMod.onRequest({
      request: new Request("https://example.test/api/stats?from=2026-01-01T00:00:00Z&to=2026-12-31T23:59:59Z", {
        method: "GET",
        headers: {
          "x-stats-pin": "2026",
          "cf-connecting-ip": "198.51.100.1",
        },
      }),
      env: envPin === undefined ? { DB: mockDB } : { DB: mockDB, STATS_PIN: envPin },
    });

    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.rows, undefined);
    assert.equal(mockDB.queries.length, 0);
  }
});

test("Pages Function GET /api/stats rejects wrong PINs (401) and accepts valid PIN (200)", async () => {
  const mockDB = createMockDB(CANARY_ROWS);
  const env = { DB: mockDB, STATS_PIN: "8472" };

  for (const badPin of ["2026", "847", "84720", ""]) {
    const res = await pagesMod.onRequest({
      request: new Request("https://example.test/api/stats?from=2026-01-01T00:00:00Z&to=2026-12-31T23:59:59Z", {
        method: "GET",
        headers: {
          "x-stats-pin": badPin,
          "cf-connecting-ip": "198.51.100.2",
        },
      }),
      env,
    });
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(body.rows, undefined);
  }
  assert.equal(mockDB.queries.length, 0);

  const okRes = await pagesMod.onRequest({
    request: new Request("https://example.test/api/stats?from=2026-01-01T00:00:00Z&to=2026-12-31T23:59:59Z", {
      method: "GET",
      headers: {
        "x-stats-pin": "8472",
        "cf-connecting-ip": "198.51.100.2",
      },
    }),
    env,
  });
  assert.equal(okRes.status, 200);
  const okBody = await okRes.json();
  assert.equal(okBody.ok, true);
  assert.equal(okBody.rows.length, 1);
  assert.equal(okBody.rows[0].order_number, "999");
});

test("Pages Function GET /api/stats rate limits repeated failed attempts per IP (429)", async () => {
  const mockDB = createMockDB(CANARY_ROWS);
  const env = { DB: mockDB, STATS_PIN: "7391" };
  const attackerIp = "203.0.113.10";
  const otherIp = "203.0.113.11";

  for (let i = 0; i < 5; i++) {
    const res = await pagesMod.onRequest({
      request: new Request("https://example.test/api/stats", {
        method: "GET",
        headers: { "x-stats-pin": "0000", "cf-connecting-ip": attackerIp },
      }),
      env,
    });
    assert.equal(res.status, 401);
  }

  // 6th attempt from same IP must be rate-limited even with correct PIN
  const limitedRes = await pagesMod.onRequest({
    request: new Request("https://example.test/api/stats", {
      method: "GET",
      headers: { "x-stats-pin": "7391", "cf-connecting-ip": attackerIp },
    }),
    env,
  });
  assert.equal(limitedRes.status, 429);
  assert.ok(Number(limitedRes.headers.get("Retry-After")) > 0);
  assert.equal(mockDB.queries.length, 0);

  // A different IP is unaffected
  const otherRes = await pagesMod.onRequest({
    request: new Request("https://example.test/api/stats", {
      method: "GET",
      headers: { "x-stats-pin": "7391", "cf-connecting-ip": otherIp },
    }),
    env,
  });
  assert.equal(otherRes.status, 200);
});

test("Pages Function restricts CORS to same-origin and env.ALLOWED_ORIGINS (never *)", async () => {
  const mockDB = createMockDB(CANARY_ROWS);
  const env = {
    DB: mockDB,
    STATS_PIN: "5511",
    ALLOWED_ORIGINS: "https://emad-afandi-order.pages.dev, https://trusted.example",
  };

  // Disallowed origin preflight -> 403 and no ACAO
  const evilPreflight = await pagesMod.onRequest({
    request: new Request("https://example.test/api/stats", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    }),
    env,
  });
  assert.equal(evilPreflight.status, 403);
  assert.equal(evilPreflight.headers.get("Access-Control-Allow-Origin"), null);

  // Disallowed origin GET -> no ACAO (never *)
  const evilGet = await pagesMod.onRequest({
    request: new Request("https://example.test/api/stats", {
      method: "GET",
      headers: {
        Origin: "https://evil.example",
        "x-stats-pin": "5511",
        "cf-connecting-ip": "198.51.100.3",
      },
    }),
    env,
  });
  assert.equal(evilGet.headers.get("Access-Control-Allow-Origin"), null);

  // Allowed origin from env.ALLOWED_ORIGINS
  const allowedGet = await pagesMod.onRequest({
    request: new Request("https://example.test/api/stats", {
      method: "GET",
      headers: {
        Origin: "https://trusted.example",
        "x-stats-pin": "5511",
        "cf-connecting-ip": "198.51.100.3",
      },
    }),
    env,
  });
  assert.equal(allowedGet.status, 200);
  assert.equal(allowedGet.headers.get("Access-Control-Allow-Origin"), "https://trusted.example");
  assert.equal(allowedGet.headers.get("Vary"), "Origin");

  // Same-origin allowed even when env.ALLOWED_ORIGINS is unset
  const sameOriginPreflight = await pagesMod.onRequest({
    request: new Request("https://example.test/api/stats", {
      method: "OPTIONS",
      headers: { Origin: "https://example.test" },
    }),
    env: { DB: mockDB, STATS_PIN: "5511" },
  });
  assert.equal(sameOriginPreflight.status, 204);
  assert.equal(sameOriginPreflight.headers.get("Access-Control-Allow-Origin"), "https://example.test");
});

test("Standalone Worker GET /stats and POST /test-telegram fail closed (503) when STATS_PIN is unset and trigger zero Telegram calls", async () => {
  const mockDB = createMockDB(CANARY_ROWS);
  const originalFetch = globalThis.fetch;
  let telegramCalls = 0;
  globalThis.fetch = async () => {
    telegramCalls += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  try {
    const statsRes = await workerMod.fetch(
      new Request("https://example.test/stats?from=2026-01-01T00:00:00Z&to=2026-12-31T23:59:59Z", {
        method: "GET",
        headers: {
          "x-stats-pin": "2026",
          "cf-connecting-ip": "198.51.100.20",
        },
      }),
      { DB: mockDB }
    );
    assert.equal(statsRes.status, 503);
    assert.equal(statsRes.headers.get("Access-Control-Allow-Origin"), null);

    const tgRes = await workerMod.fetch(
      new Request("https://example.test/test-telegram", {
        method: "POST",
        headers: {
          "x-stats-pin": "2026",
          "cf-connecting-ip": "198.51.100.20",
        },
      }),
      {
        DB: mockDB,
        TELEGRAM_BOT_TOKEN: "INERT_MOCK_TOKEN",
        TELEGRAM_CHAT_ID: "INERT_MOCK_CHAT",
      }
    );
    assert.equal(tgRes.status, 503);
    assert.equal(mockDB.queries.length, 0);
    assert.equal(telegramCalls, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Standalone Worker rejects wrong PINs (401), rate limits (429), and allows valid PIN (200)", async () => {
  const mockDB = createMockDB(CANARY_ROWS);
  const originalFetch = globalThis.fetch;
  let telegramCalls = 0;
  globalThis.fetch = async () => {
    telegramCalls += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };

  const env = {
    DB: mockDB,
    STATS_PIN: "6194",
    TELEGRAM_BOT_TOKEN: "INERT_MOCK_TOKEN",
    TELEGRAM_CHAT_ID: "INERT_MOCK_CHAT",
    ALLOWED_ORIGINS: "https://emad-afandi-order.pages.dev",
  };

  try {
    // 5 failed attempts on POST /test-telegram
    for (let i = 0; i < 5; i++) {
      const res = await workerMod.fetch(
        new Request("https://example.test/test-telegram", {
          method: "POST",
          headers: {
            "x-stats-pin": "2026",
            "cf-connecting-ip": "203.0.113.50",
            Origin: "https://evil.example",
          },
        }),
        env
      );
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
    }
    assert.equal(telegramCalls, 0);
    assert.equal(mockDB.queries.length, 0);

    // 6th attempt -> 429
    const limited = await workerMod.fetch(
      new Request("https://example.test/stats", {
        method: "GET",
        headers: {
          "x-stats-pin": "6194",
          "cf-connecting-ip": "203.0.113.50",
        },
      }),
      env
    );
    assert.equal(limited.status, 429);
    assert.equal(telegramCalls, 0);

    // Valid PIN from a fresh IP with allowed origin -> 200
    const okTg = await workerMod.fetch(
      new Request("https://example.test/test-telegram", {
        method: "POST",
        headers: {
          "x-stats-pin": "6194",
          "cf-connecting-ip": "203.0.113.51",
          Origin: "https://emad-afandi-order.pages.dev",
        },
      }),
      env
    );
    assert.equal(okTg.status, 200);
    assert.equal(okTg.headers.get("Access-Control-Allow-Origin"), "https://emad-afandi-order.pages.dev");
    assert.equal(telegramCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Unauthenticated /log/create and scheduled() cron summaries continue working", async () => {
  const mockDB = createMockDB(CANARY_ROWS);

  const pagesLogRes = await pagesMod.onRequest({
    request: new Request("https://example.test/api/log/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ order_number: "42" }),
    }),
    env: { DB: mockDB },
  });
  assert.equal(pagesLogRes.status, 200);
  const pagesLogBody = await pagesLogRes.json();
  assert.equal(pagesLogBody.ok, true);

  const workerLogRes = await workerMod.fetch(
    new Request("https://example.test/log/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ order_number: "43" }),
    }),
    { DB: mockDB }
  );
  assert.equal(workerLogRes.status, 200);

  const originalFetch = globalThis.fetch;
  let cronTelegramCalls = 0;
  globalThis.fetch = async () => {
    cronTelegramCalls += 1;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    await workerMod.scheduled({}, {
      DB: mockDB,
      TELEGRAM_BOT_TOKEN: "INERT_MOCK_TOKEN",
      TELEGRAM_CHAT_ID: "INERT_MOCK_CHAT",
    });
    assert.equal(cronTelegramCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Client config, stats.js, and wrangler configs contain no hardcoded STATS_PIN or 2026 fallback", () => {
  const configJs = fs.readFileSync(path.join(rootDir, "config.js"), "utf8");
  const statsJs = fs.readFileSync(path.join(rootDir, "stats.js"), "utf8");
  const rootWrangler = fs.readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");
  const workerWrangler = fs.readFileSync(path.join(rootDir, "workers/stats-api/wrangler.toml"), "utf8");

  assert.doesNotMatch(configJs, /STATS_PIN/);
  assert.doesNotMatch(statsJs, /STATS_PIN/);
  assert.doesNotMatch(statsJs, /"2026"|'2026'/);
  assert.doesNotMatch(rootWrangler, /^\s*STATS_PIN\s*=/m);
  assert.doesNotMatch(workerWrangler, /^\s*STATS_PIN\s*=/m);
});
