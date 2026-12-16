import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import module from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..");

// Resolve extensionless local TypeScript imports (e.g. "./supabase", "./token") in Node 22.
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !path.extname(specifier) &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentDir = path.dirname(fileURLToPath(context.parentURL));
      const tsPath = path.resolve(parentDir, `${specifier}.ts`);
      if (fs.existsSync(tsPath)) {
        return { url: pathToFileURL(tsPath).href, shortCircuit: true };
      }
    }
    return nextResolve(specifier, context);
  },
});

const savedEnv = {
  NEXT_PUBLIC_SUPABASE_URL: process.env.NEXT_PUBLIC_SUPABASE_URL,
  NEXT_PUBLIC_SUPABASE_ANON_KEY: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
  ORDER_STORE_FILE: process.env.ORDER_STORE_FILE,
  ORDER_TTL_MS: process.env.ORDER_TTL_MS,
  ORDER_TERMINAL_TTL_MINUTES: process.env.ORDER_TERMINAL_TTL_MINUTES,
};

// Point store to a scratch file BEFORE importing lib/store.ts so initial loadFromFile()
// never touches tracked data/orders.json.
const initialTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emad-store-init-"));
process.env.ORDER_STORE_FILE = path.join(initialTmpDir, "orders.json");
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

const store = await import(pathToFileURL(path.join(repoRoot, "lib", "store.ts")).href);
const tokenLib = await import(pathToFileURL(path.join(repoRoot, "lib", "token.ts")).href);

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
}

describe("lib/store.ts", () => {
  let tmpDir;
  let storeFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "emad-store-test-"));
    storeFile = path.join(tmpDir, "orders.json");
    process.env.ORDER_STORE_FILE = storeFile;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    delete process.env.ORDER_TTL_MS;
    delete process.env.ORDER_TERMINAL_TTL_MINUTES;
    store.__resetStoreForTests();
  });

  afterEach(async () => {
    await store.flushPendingWrites();
    store.__resetStoreForTests();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    restoreEnv();
  });

  it("skips local file reads and writes when Supabase is configured", async () => {
    // Seed a file on disk that should NOT be loaded in Supabase mode
    fs.writeFileSync(
      storeFile,
      JSON.stringify([
        {
          id: "disk-only-1",
          branch_slug: "emad-kafrelsheikh",
          order_number: "99",
          items: "Tea",
          status: "received",
          created_at: new Date().toISOString(),
          ready_at: null,
          token_hash: "hash-disk",
        },
      ]),
      "utf-8"
    );

    process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:1";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
    assert.equal(store.useSupabase(), true);

    store.loadFromFile();
    assert.equal(await store.getOrderById("disk-only-1"), null);

    // Point to a fresh non-existent file to verify zero disk writes occur
    const noWriteFile = path.join(tmpDir, "should-not-exist.json");
    process.env.ORDER_STORE_FILE = noWriteFile;

    let writeCalls = 0;
    const origWriteFile = fs.promises.writeFile;
    const origFetch = globalThis.fetch;
    fs.promises.writeFile = async (...args) => {
      writeCalls++;
      return origWriteFile(...args);
    };
    globalThis.fetch = async () => new Response(JSON.stringify({ message: "mock offline" }), {
      status: 400,
      headers: { "content-type": "application/json" },
    });

    try {
      const created = await store.createOrder({
        orderNumber: "10",
        items: "Latte",
        branchSlug: "emad-kafrelsheikh",
        rawToken: "tok-sb-1",
      });

      const advanced = await store.advanceOrder(created.id, "ready");
      assert.equal(advanced.status, "ready");

      const onWay = await store.setCustomerOnWay(created.id);
      assert.equal(onWay.customer_on_way, true);

      const updated = await store.updateCustomerDetails(created.id, {
        name: "Ali",
        phone: "01000000000",
      });
      assert.equal(updated.customer_name, "Ali");
      assert.equal(updated.customer_phone, "01000000000");

      await new Promise((r) => setTimeout(r, 320));
      await store.flushPendingWrites();

      assert.equal(writeCalls, 0, "expected zero disk writes when Supabase is configured");
      assert.equal(fs.existsSync(noWriteFile), false, "local fallback file should not be created");
    } finally {
      fs.promises.writeFile = origWriteFile;
      globalThis.fetch = origFetch;
    }
  });

  it("debounces rapid fallback writes into a single compact atomic write", async () => {
    const writeTargets = [];
    const renameCalls = [];
    const origWriteFile = fs.promises.writeFile;
    const origRename = fs.promises.rename;

    fs.promises.writeFile = async (target, data, ...rest) => {
      writeTargets.push({ target: String(target), data: String(data) });
      return origWriteFile(target, data, ...rest);
    };
    fs.promises.rename = async (src, dst) => {
      renameCalls.push({ src: String(src), dst: String(dst) });
      return origRename(src, dst);
    };

    try {
      const o1 = await store.createOrder({
        orderNumber: "1",
        items: "Espresso",
        branchSlug: "emad-kafrelsheikh",
        rawToken: "tok-1",
      });
      await store.advanceOrder(o1.id, "preparing");
      await store.setCustomerOnWay(o1.id);
      await store.updateCustomerDetails(o1.id, { name: "Mona" });

      // Immediately after mutations, debounce timer should not have flushed yet
      assert.equal(writeTargets.length, 0);
      assert.equal(fs.existsSync(storeFile), false);

      // Wait past the 250ms debounce window
      await new Promise((r) => setTimeout(r, 350));

      assert.equal(writeTargets.length, 1, "rapid mutations should coalesce into a single write");
      assert.equal(renameCalls.length, 1, "flush should atomically rename temp file into DATA_FILE");
      assert.ok(
        writeTargets[0].target.endsWith(`.${process.pid}.tmp`),
        `expected PID-scoped temp file, got ${writeTargets[0].target}`
      );
      assert.equal(renameCalls[0].src, writeTargets[0].target);
      assert.equal(renameCalls[0].dst, storeFile);

      // Compact JSON (no pretty-printed indentation)
      assert.equal(writeTargets[0].data.includes("\n"), false, "serialized JSON should be compact");

      // Temp file cleaned up by rename, final file readable
      assert.equal(fs.existsSync(writeTargets[0].target), false);
      const parsed = JSON.parse(fs.readFileSync(storeFile, "utf-8"));
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0].id, o1.id);
      assert.equal(parsed[0].status, "preparing");
      assert.equal(parsed[0].customer_name, "Mona");
      assert.equal(parsed[0].customer_on_way, true);
    } finally {
      fs.promises.writeFile = origWriteFile;
      fs.promises.rename = origRename;
    }
  });

  it("serializes overlapping flushes without losing updates or corrupting DATA_FILE", async () => {
    const origWriteFile = fs.promises.writeFile;
    let firstWriteStarted;
    let releaseFirstWrite;
    const firstWriteStartedPromise = new Promise((r) => {
      firstWriteStarted = r;
    });
    const firstWriteGate = new Promise((r) => {
      releaseFirstWrite = r;
    });
    let callCount = 0;

    fs.promises.writeFile = async (target, data, ...rest) => {
      callCount++;
      if (callCount === 1) {
        firstWriteStarted();
        await firstWriteGate;
      }
      return origWriteFile(target, data, ...rest);
    };

    try {
      const o1 = await store.createOrder({
        orderNumber: "5",
        items: "Mocha",
        branchSlug: "emad-kafrelsheikh",
        rawToken: "tok-overlap-1",
      });

      const flushPromise = store.flushPendingWrites();
      await firstWriteStartedPromise;

      // Mutate while the first write is still in flight
      await store.updateCustomerDetails(o1.id, { name: "Updated While Writing" });

      releaseFirstWrite();
      await flushPromise;
      await store.flushPendingWrites();

      const parsed = JSON.parse(fs.readFileSync(storeFile, "utf-8"));
      assert.equal(parsed.length, 1);
      assert.equal(parsed[0].customer_name, "Updated While Writing");
      assert.equal(callCount, 2, "dirty mutation during in-flight write should trigger a serialized follow-up flush");
    } finally {
      fs.promises.writeFile = origWriteFile;
    }
  });

  it("evicts expired picked_up and cancelled orders while preserving active orders and order_number collisions", async () => {
    const active = await store.createOrder({
      orderNumber: "11",
      items: "Cappuccino",
      branchSlug: "emad-kafrelsheikh",
      rawToken: "tok-active",
    });

    const pickedUp = await store.createOrder({
      orderNumber: "42",
      items: "Americano",
      branchSlug: "emad-kafrelsheikh",
      rawToken: "tok-picked",
    });
    await store.advanceOrder(pickedUp.id, "ready");
    const pickedUpFinal = await store.advanceOrder(pickedUp.id, "picked_up");
    assert.ok(pickedUpFinal.completed_at, "completed_at should be recorded on picked_up");

    const cancelled = await store.createOrder({
      orderNumber: "43",
      items: "Latte",
      branchSlug: "emad-kafrelsheikh",
      rawToken: "tok-cancelled",
    });
    const cancelledFinal = await store.advanceOrder(cancelled.id, "cancelled");
    assert.ok(cancelledFinal.completed_at, "completed_at should be recorded on cancelled");

    // Reuse order_number "42" for a new active order
    const reusedActive = await store.createOrder({
      orderNumber: "42",
      items: "Flat White",
      branchSlug: "emad-kafrelsheikh",
      rawToken: "tok-reused-42",
    });

    // Before TTL (30 minutes later): nothing evicted
    const thirtyMinLater = Date.now() + 30 * 60 * 1000;
    assert.equal(store.pruneExpiredOrders(thirtyMinLater, true), 0);
    assert.ok(await store.getOrderById(pickedUp.id));
    assert.ok(await store.getOrderById(cancelled.id));

    // After default 60-minute TTL (61 minutes later): both terminal orders evicted
    const sixtyOneMinLater = Date.now() + 61 * 60 * 1000;
    const evicted = store.pruneExpiredOrders(sixtyOneMinLater, true);
    assert.equal(evicted, 2);

    assert.equal(await store.getOrderById(pickedUp.id), null);
    assert.equal(await store.getOrderById(cancelled.id), null);
    assert.equal(await store.getOrderByTokenHash(tokenLib.hashToken("tok-picked")), null);
    assert.equal(await store.getOrderByTokenHash(tokenLib.hashToken("tok-cancelled")), null);

    // Active orders and reused order_number index remain intact
    assert.ok(await store.getOrderById(active.id));
    assert.ok(await store.getOrderById(reusedActive.id));
    const lookup42 = await store.getOrderByNumber("42");
    assert.equal(lookup42?.id, reusedActive.id);
  });

  it("falls back to ready_at ?? created_at when pruning terminal orders reloaded from disk", async () => {
    const now = Date.now();
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000).toISOString();
    const tenMinAgo = new Date(now - 10 * 60 * 1000).toISOString();

    const persisted = [
      {
        id: "old-picked-ready-at",
        branch_slug: "emad-kafrelsheikh",
        order_number: "1",
        items: "Old Picked",
        status: "picked_up",
        created_at: twoHoursAgo,
        ready_at: twoHoursAgo,
        token_hash: "h1",
      },
      {
        id: "old-cancelled-created-at",
        branch_slug: "emad-kafrelsheikh",
        order_number: "2",
        items: "Old Cancelled",
        status: "cancelled",
        created_at: twoHoursAgo,
        ready_at: null,
        token_hash: "h2",
      },
      {
        id: "recent-picked-ready-at",
        branch_slug: "emad-kafrelsheikh",
        order_number: "3",
        items: "Recent Picked",
        status: "picked_up",
        created_at: twoHoursAgo,
        ready_at: tenMinAgo,
        token_hash: "h3",
      },
    ];
    fs.writeFileSync(storeFile, JSON.stringify(persisted), "utf-8");

    store.loadFromFile();

    assert.equal(await store.getOrderById("old-picked-ready-at"), null);
    assert.equal(await store.getOrderById("old-cancelled-created-at"), null);
    assert.ok(await store.getOrderById("recent-picked-ready-at"));
  });

  it("regression: never calls saveToFile or fs.writeFileSync on the request path", async () => {
    // 1. Static source check
    const source = fs.readFileSync(path.join(repoRoot, "lib", "store.ts"), "utf-8");
    assert.equal(
      /\bwriteFileSync\b/.test(source),
      false,
      "lib/store.ts must not reference fs.writeFileSync"
    );
    assert.equal(
      /\bsaveToFile\s*\(/.test(source),
      false,
      "lib/store.ts must not define or call saveToFile()"
    );

    // 2. Runtime spy check across all mutations
    let syncWriteCalls = 0;
    const origWriteFileSync = fs.writeFileSync;
    fs.writeFileSync = (...args) => {
      syncWriteCalls++;
      return origWriteFileSync(...args);
    };

    try {
      const order = await store.createOrder({
        orderNumber: "77",
        items: "Turkish Coffee",
        branchSlug: "emad-kafrelsheikh",
        rawToken: "tok-reg-1",
      });
      await store.advanceOrder(order.id, "preparing");
      await store.advanceOrder(order.id, "ready");
      await store.setCustomerOnWay(order.id);
      await store.updateCustomerDetails(order.id, { name: "Sara", phone: "0111" });
      await store.advanceOrder(order.id, "picked_up");
      await store.flushPendingWrites();

      assert.equal(syncWriteCalls, 0, "fs.writeFileSync must never be invoked on the request path");
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
  });
});

// Clean up initial scratch dir on exit
process.on("exit", () => {
  fs.rmSync(initialTmpDir, { recursive: true, force: true });
});
