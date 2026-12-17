import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { onRequest as pagesOnRequest } from "../functions/api/[[path]].js";
import statsWorker from "../workers/stats-api/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

const schemaPath = path.join(repoRoot, "workers/stats-api/schema.sql");
const migrationPath = path.join(
  repoRoot,
  "workers/stats-api/migrations/0001_add_order_logs_order_created_index.sql"
);

const schemaSql = fs.readFileSync(schemaPath, "utf8");
const migrationSql = fs.readFileSync(migrationPath, "utf8");

// Pre-migration schema (before idx_order_logs_order_created was added)
const legacySchemaSql = `
CREATE TABLE IF NOT EXISTS order_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  log_uuid TEXT UNIQUE NOT NULL,
  order_number TEXT NOT NULL,
  customer_name TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'preparing',
  created_at TEXT NOT NULL,
  ready_at TEXT,
  done_at TEXT,
  prep_seconds INTEGER,
  pickup_seconds INTEGER,
  call_count INTEGER DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_order_logs_created_at ON order_logs (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_order_logs_uuid ON order_logs (log_uuid);
`;

// Exact fallback queries from functions/api/[[path]].js and workers/stats-api/index.js
const FALLBACK_QUERIES = [
  {
    name: "pages /log/name fallback UPDATE (functions/api/[[path]].js:L53)",
    sql: "UPDATE order_logs SET customer_name = ? WHERE id = (SELECT id FROM order_logs WHERE order_number = ? AND status NOT IN ('done', 'no_show') ORDER BY created_at DESC LIMIT 1)",
    params: ["Ahmed", "105"],
  },
  {
    name: "pages /log/ready fallback SELECT (functions/api/[[path]].js:L73)",
    sql: "SELECT * FROM order_logs WHERE order_number = ? AND status NOT IN ('done', 'no_show') ORDER BY created_at DESC LIMIT 1",
    params: ["105"],
  },
  {
    name: "pages /log/done fallback SELECT (functions/api/[[path]].js:L109)",
    sql: "SELECT * FROM order_logs WHERE order_number = ? AND status NOT IN ('done', 'no_show') ORDER BY created_at DESC LIMIT 1",
    params: ["105"],
  },
  {
    name: "worker /log/name fallback UPDATE (workers/stats-api/index.js:L101)",
    sql: "UPDATE order_logs SET customer_name = ? WHERE id = (SELECT id FROM order_logs WHERE order_number = ? AND status != 'done' ORDER BY created_at DESC LIMIT 1)",
    params: ["Ahmed", "105"],
  },
  {
    name: "worker /log/ready fallback SELECT (workers/stats-api/index.js:L121)",
    sql: "SELECT * FROM order_logs WHERE order_number = ? AND status != 'done' ORDER BY created_at DESC LIMIT 1",
    params: ["105"],
  },
  {
    name: "worker /log/done fallback SELECT (workers/stats-api/index.js:L157)",
    sql: "SELECT * FROM order_logs WHERE order_number = ? AND status NOT IN ('done', 'no_show') ORDER BY created_at DESC LIMIT 1",
    params: ["105"],
  },
];

function getQueryPlanDetails(db, sql, params = []) {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params);
  return rows.map((row) => String(row.detail));
}

function assertIndexedFallbackPlan(db, querySpec) {
  const details = getQueryPlanDetails(db, querySpec.sql, querySpec.params);
  const joined = details.join(" | ");

  assert.ok(
    details.some((d) =>
      d.includes("SEARCH order_logs USING INDEX idx_order_logs_order_created (order_number=?)")
    ),
    `Expected idx_order_logs_order_created search for ${querySpec.name}, got: ${joined}`
  );
  assert.ok(
    !details.some((d) => d.includes("SCAN order_logs")),
    `Unexpected full-table SCAN order_logs for ${querySpec.name}: ${joined}`
  );
  assert.ok(
    !details.some((d) => d.includes("USE TEMP B-TREE FOR ORDER BY")),
    `Unexpected TEMP B-TREE sort for ${querySpec.name}: ${joined}`
  );

  return details;
}

function seedOrderLogs(db, totalRows, { activeOrderNumber = "42", activeRows = 1 } = {}) {
  const baseMs = Date.UTC(2026, 0, 1, 8, 0, 0);
  const insert = db.prepare(
    "INSERT INTO order_logs (log_uuid, order_number, customer_name, status, created_at, ready_at, done_at, prep_seconds, pickup_seconds, call_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  );

  db.exec("BEGIN");
  try {
    const historicalCount = totalRows - activeRows;
    for (let i = 0; i < historicalCount; i++) {
      const orderNum = String((i % 200) + 1);
      const createdIso = new Date(baseMs + i * 1000).toISOString();
      const readyIso = new Date(baseMs + i * 1000 + 120_000).toISOString();
      const doneIso = new Date(baseMs + i * 1000 + 240_000).toISOString();
      const status = i % 20 === 0 ? "no_show" : "done";
      insert.run(
        `hist-${totalRows}-${i}`,
        orderNum,
        `Customer ${i}`,
        status,
        createdIso,
        readyIso,
        doneIso,
        120,
        120,
        1
      );
    }

    for (let j = 0; j < activeRows; j++) {
      const createdIso = new Date(baseMs + (historicalCount + j) * 1000).toISOString();
      insert.run(
        `active-${totalRows}-${j}`,
        activeOrderNumber,
        "",
        "preparing",
        createdIso,
        null,
        null,
        null,
        null,
        0
      );
    }
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

function measureLookupMs(db, orderNumber, iterations) {
  const stmt = db.prepare(
    "SELECT * FROM order_logs WHERE order_number = ? AND status NOT IN ('done', 'no_show') ORDER BY created_at DESC LIMIT 1"
  );
  // Warmup
  for (let i = 0; i < 5; i++) {
    stmt.get(orderNumber);
  }
  const start = performance.now();
  let lastRow = null;
  for (let i = 0; i < iterations; i++) {
    lastRow = stmt.get(orderNumber);
  }
  const elapsedMs = performance.now() - start;
  return { avgMs: elapsedMs / iterations, lastRow };
}

function createD1Adapter(db) {
  return {
    prepare(sql) {
      let boundArgs = [];
      const stmt = db.prepare(sql);
      const wrapper = {
        bind(...args) {
          boundArgs = args;
          return wrapper;
        },
        async run() {
          const info = stmt.run(...boundArgs);
          return { success: true, meta: { changes: info.changes } };
        },
        async first() {
          const row = stmt.get(...boundArgs);
          return row ?? null;
        },
        async all() {
          const results = stmt.all(...boundArgs);
          return { results };
        },
      };
      return wrapper;
    },
  };
}

function testSchemaAndMigrationIdempotency() {
  // 1. Fresh DB from schema.sql + repeated migration run
  const freshDb = new DatabaseSync(":memory:");
  freshDb.exec(schemaSql);
  freshDb.exec(migrationSql);
  freshDb.exec(migrationSql);

  const freshIndexes = freshDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'order_logs'")
    .all()
    .map((r) => r.name);

  assert.ok(freshIndexes.includes("idx_order_logs_created_at"), "Missing idx_order_logs_created_at");
  assert.ok(freshIndexes.includes("idx_order_logs_uuid"), "Missing idx_order_logs_uuid");
  assert.ok(
    freshIndexes.includes("idx_order_logs_order_created"),
    "Missing idx_order_logs_order_created"
  );

  // Verify index column order and sort direction (order_number ASC, created_at DESC)
  const indexInfo = freshDb.prepare("PRAGMA index_xinfo('idx_order_logs_order_created')").all();
  const keyCols = indexInfo.filter((c) => c.key === 1);
  assert.equal(keyCols.length, 2, "Composite index should have 2 key columns");
  assert.equal(keyCols[0].name, "order_number");
  assert.equal(keyCols[0].desc, 0);
  assert.equal(keyCols[1].name, "created_at");
  assert.equal(keyCols[1].desc, 1);
  freshDb.close();

  // 2. Existing pre-migration DB with rows -> apply migration twice -> verify rows intact & index added
  const existingDb = new DatabaseSync(":memory:");
  existingDb.exec(legacySchemaSql);
  seedOrderLogs(existingDb, 50, { activeOrderNumber: "42", activeRows: 1 });
  const countBefore = existingDb.prepare("SELECT COUNT(*) AS c FROM order_logs").get().c;

  existingDb.exec(migrationSql);
  existingDb.exec(migrationSql);

  const countAfter = existingDb.prepare("SELECT COUNT(*) AS c FROM order_logs").get().c;
  assert.equal(countAfter, countBefore, "Migration must not alter existing rows");

  const existingIndexes = existingDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'order_logs'")
    .all()
    .map((r) => r.name);
  assert.ok(existingIndexes.includes("idx_order_logs_created_at"));
  assert.ok(existingIndexes.includes("idx_order_logs_uuid"));
  assert.ok(existingIndexes.includes("idx_order_logs_order_created"));

  // Verify clean rollback
  existingDb.exec("DROP INDEX IF EXISTS idx_order_logs_order_created;");
  const postRollbackIndexes = existingDb
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'order_logs'")
    .all()
    .map((r) => r.name);
  assert.ok(!postRollbackIndexes.includes("idx_order_logs_order_created"));
  assert.ok(postRollbackIndexes.includes("idx_order_logs_created_at"));
  assert.ok(postRollbackIndexes.includes("idx_order_logs_uuid"));
  existingDb.close();

  console.log("[PASS] Schema and D1 migration idempotency & rollback verified.");
}

function testQueryPlansAndRegression() {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  seedOrderLogs(db, 1000, { activeOrderNumber: "105", activeRows: 1 });

  // Verify all fallback queries use idx_order_logs_order_created with no SCAN or TEMP B-TREE
  for (const querySpec of FALLBACK_QUERIES) {
    const details = assertIndexedFallbackPlan(db, querySpec);
    console.log(`[PASS] EXPLAIN QUERY PLAN (${querySpec.name}): ${details.join(" | ")}`);
  }

  // Verify existing indexes remain used for /stats and log_uuid lookups
  const statsPlan = getQueryPlanDetails(
    db,
    "SELECT * FROM order_logs WHERE created_at >= ? AND created_at < ? ORDER BY created_at DESC LIMIT 500",
    ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"]
  );
  assert.ok(
    statsPlan.some((d) => d.includes("USING INDEX idx_order_logs_created_at")),
    `Expected /stats to use idx_order_logs_created_at, got: ${statsPlan.join(" | ")}`
  );
  assert.ok(
    !statsPlan.some((d) => d.includes("USE TEMP B-TREE FOR ORDER BY")),
    `Unexpected TEMP B-TREE for /stats: ${statsPlan.join(" | ")}`
  );

  const uuidPlan = getQueryPlanDetails(
    db,
    "SELECT * FROM order_logs WHERE log_uuid = ?",
    ["active-1000-0"]
  );
  assert.ok(
    uuidPlan.some((d) => d.includes("USING INDEX") && d.includes("log_uuid=?")),
    `Expected log_uuid lookup to remain indexed, got: ${uuidPlan.join(" | ")}`
  );

  // Regression test: dropping idx_order_logs_order_created MUST cause assertIndexedFallbackPlan to fail
  db.exec("DROP INDEX idx_order_logs_order_created;");
  for (const querySpec of FALLBACK_QUERIES) {
    const details = getQueryPlanDetails(db, querySpec.sql, querySpec.params);
    assert.ok(
      details.some((d) => d.includes("SCAN order_logs")),
      `Expected dropped index to revert to SCAN order_logs for ${querySpec.name}, got: ${details.join(" | ")}`
    );
    assert.throws(
      () => assertIndexedFallbackPlan(db, querySpec),
      /Expected idx_order_logs_order_created search/,
      `Regression guard failed to catch missing index for ${querySpec.name}`
    );
  }

  db.close();
  console.log("[PASS] Query plan assertions and missing-index regression guard verified.");
}

function testScalingBenchmarks() {
  const rowCounts = [1_000, 10_000, 50_000];
  console.log("\nScaling benchmark (before vs after idx_order_logs_order_created):");

  for (const count of rowCounts) {
    const db = new DatabaseSync(":memory:");
    db.exec(legacySchemaSql);
    seedOrderLogs(db, count, { activeOrderNumber: "42", activeRows: 1 });

    const beforeIterations = count >= 50_000 ? 25 : 100;
    const afterIterations = 500;

    const beforeHit = measureLookupMs(db, "42", beforeIterations);
    const beforeMiss = measureLookupMs(db, "9999", beforeIterations);
    assert.ok(beforeHit.lastRow && beforeHit.lastRow.order_number === "42");
    assert.equal(beforeMiss.lastRow, undefined);

    // Apply migration
    db.exec(migrationSql);

    const afterHit = measureLookupMs(db, "42", afterIterations);
    const afterMiss = measureLookupMs(db, "9999", afterIterations);
    assert.ok(afterHit.lastRow && afterHit.lastRow.order_number === "42");
    assert.equal(afterMiss.lastRow, undefined);

    const hitSpeedup = beforeHit.avgMs / Math.max(afterHit.avgMs, 1e-6);
    const missSpeedup = beforeMiss.avgMs / Math.max(afterMiss.avgMs, 1e-6);

    console.log(
      `  rows=${String(count).padStart(6)} | hit: ${beforeHit.avgMs.toFixed(4)}ms -> ${afterHit.avgMs.toFixed(4)}ms (${hitSpeedup.toFixed(1)}x) | miss: ${beforeMiss.avgMs.toFixed(4)}ms -> ${afterMiss.avgMs.toFixed(4)}ms (${missSpeedup.toFixed(1)}x)`
    );

    // Indexed lookups must stay well under 1ms across all scales
    assert.ok(
      afterHit.avgMs < 1.0,
      `Expected sub-millisecond indexed hit at ${count} rows, got ${afterHit.avgMs.toFixed(4)}ms`
    );
    assert.ok(
      afterMiss.avgMs < 1.0,
      `Expected sub-millisecond indexed miss at ${count} rows, got ${afterMiss.avgMs.toFixed(4)}ms`
    );

    db.close();
  }

  console.log("[PASS] Scaling benchmarks at 1,000 / 10,000 / 50,000 rows passed.\n");
}

async function runHandler(kind, method, pathStr, body, headers = {}) {
  const url = kind === "pages" ? `https://example.test/api${pathStr}` : `https://example.test${pathStr}`;
  const req = new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return req;
}

async function testApiEndpointBehavior(kind) {
  const db = new DatabaseSync(":memory:");
  db.exec(schemaSql);
  const env = { DB: createD1Adapter(db), STATS_PIN: "2026" };

  const invoke = async (method, pathStr, body, headers) => {
    const request = await runHandler(kind, method, pathStr, body, headers);
    const res =
      kind === "pages"
        ? await pagesOnRequest({ request, env })
        : await statsWorker.fetch(request, env);
    const data = res.status === 204 ? null : await res.json();
    return { status: res.status, data };
  };

  // Invalid inputs
  let res = await invoke("POST", "/log/create", { order_number: "   " });
  assert.equal(res.status, 400);
  assert.deepEqual(res.data, { ok: false, error: "missing order_number" });

  res = await invoke("POST", "/log/name", { order_number: "101" });
  assert.equal(res.status, 400);
  assert.deepEqual(res.data, { ok: false });

  res = await invoke("POST", "/log/ready", {});
  assert.equal(res.status, 400);
  assert.deepEqual(res.data, { ok: false });

  res = await invoke("POST", "/log/done", {});
  assert.equal(res.status, 400);
  assert.deepEqual(res.data, { ok: false });

  res = await invoke("GET", "/stats", undefined, { "x-stats-pin": "wrong" });
  assert.equal(res.status, 401);
  assert.deepEqual(res.data, { ok: false, error: "unauthorized" });

  // Full lifecycle via order_number fallback (without log_uuid)
  res = await invoke("POST", "/log/create", {
    order_number: "101",
    created_at: "2026-06-01T10:00:00.000Z",
  });
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.ok(typeof res.data.log_uuid === "string" && res.data.log_uuid.length > 0);

  res = await invoke("POST", "/log/name", {
    order_number: "101",
    customer_name: "Ali",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { ok: true });

  res = await invoke("POST", "/log/ready", {
    order_number: "101",
    ready_at: "2026-06-01T10:02:00.000Z",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { ok: true });

  // Recall increments call_count
  res = await invoke("POST", "/log/ready", {
    order_number: "101",
    ready_at: "2026-06-01T10:03:00.000Z",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { ok: true });

  res = await invoke("POST", "/log/done", {
    order_number: "101",
    done_at: "2026-06-01T10:04:00.000Z",
  });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { ok: true });

  // Miss on manual order with no D1 row still returns 200 { ok: true }
  res = await invoke("POST", "/log/ready", { order_number: "999" });
  assert.equal(res.status, 200);
  assert.deepEqual(res.data, { ok: true });

  // Verify /stats returns the updated row accurately
  res = await invoke(
    "GET",
    "/stats?from=2026-06-01T09:00:00.000Z&to=2026-06-01T11:00:00.000Z",
    undefined,
    { "x-stats-pin": "2026" }
  );
  assert.equal(res.status, 200);
  assert.equal(res.data.ok, true);
  assert.equal(res.data.rows.length, 1);
  const row = res.data.rows[0];
  assert.equal(row.order_number, "101");
  assert.equal(row.customer_name, "Ali");
  assert.equal(row.status, "done");
  assert.equal(row.prep_seconds, 120);
  assert.equal(row.pickup_seconds, 120);
  assert.equal(row.call_count, 2);

  db.close();
  console.log(`[PASS] API endpoint behavior verified for ${kind} handler.`);
}

async function main() {
  testSchemaAndMigrationIdempotency();
  testQueryPlansAndRegression();
  testScalingBenchmarks();
  await testApiEndpointBehavior("pages");
  await testApiEndpointBehavior("worker");
  console.log("\nAll order_logs composite index tests passed.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
