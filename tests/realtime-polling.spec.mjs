import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.json': 'application/json'
};

function startStaticServer(dir) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
      const filePath = path.join(dir, urlPath === '/' ? 'index.html' : urlPath);
      if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        fs.createReadStream(filePath).pipe(res);
      } else {
        res.writeHead(404);
        res.end('Not found');
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

function buildMockSupabaseInitScript(options = {}) {
  const {
    initialRows = [],
    autoSubscribeStatus = 'SUBSCRIBED',
    customerFallbackPollMs = 150,
    kitchenFallbackPollMs = 150,
    branchId = '',
    disableSupabase = false
  } = options;

  return `(() => {
    window.__TEST_CFG_OVERRIDES__ = {
      CUSTOMER_FALLBACK_POLL_MS: ${JSON.stringify(customerFallbackPollMs)},
      KITCHEN_FALLBACK_POLL_MS: ${JSON.stringify(kitchenFallbackPollMs)},
      BRANCH_ID: ${JSON.stringify(branchId)}
    };

    // Mock WakeLock
    window.__MOCK_WAKELOCK__ = { requests: 0, releases: 0 };
    try {
      Object.defineProperty(navigator, 'wakeLock', {
        configurable: true,
        value: {
          request: async () => {
            window.__MOCK_WAKELOCK__.requests += 1;
            const listeners = {};
            return {
              released: false,
              addEventListener: (evt, fn) => { listeners[evt] = fn; },
              release: async () => {
                window.__MOCK_WAKELOCK__.releases += 1;
                if (listeners.release) listeners.release();
              }
            };
          }
        }
      });
    } catch {}

    // Mock visibility override helpers
    let mockHidden = false;
    Object.defineProperty(document, 'hidden', {
      configurable: true,
      get: () => mockHidden
    });
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => (mockHidden ? 'hidden' : 'visible')
    });
    window.__SET_HIDDEN__ = (hidden) => {
      mockHidden = Boolean(hidden);
      document.dispatchEvent(new Event('visibilitychange'));
    };

    // Mock EmadSound tracker
    window.__SOUND_LOG__ = { starts: 0, stops: 0 };

    if (${JSON.stringify(disableSupabase)}) {
      window.supabase = null;
      return;
    }

    const dbRows = new Map();
    for (const r of ${JSON.stringify(initialRows)}) {
      dbRows.set(String(r.order_number), { ...r });
    }

    const state = {
      selects: [],
      writes: [],
      channels: [],
      removedChannels: [],
      pendingSelectResolver: null,
      holdNextSelect: false,
      deliveredEvents: 0
    };
    window.__MOCK_SB__ = state;

    function matchesFilter(filterStr, row) {
      if (!filterStr) return true;
      const eqMatch = /^([^=]+)=eq\\.(.+)$/.exec(filterStr);
      if (eqMatch) {
        return String(row[eqMatch[1]]) === String(eqMatch[2]);
      }
      const neqMatch = /^([^=]+)=neq\\.(.+)$/.exec(filterStr);
      if (neqMatch) {
        return String(row[neqMatch[1]]) !== String(neqMatch[2]);
      }
      const inMatch = /^([^=]+)=in\\.\\((.+)\\)$/.exec(filterStr);
      if (inMatch) {
        const vals = inMatch[2].split(',').map((v) => v.trim());
        return vals.includes(String(row[inMatch[1]]));
      }
      return true;
    }

    function projectRow(row, cols) {
      if (!row) return null;
      if (!cols || cols === '*') return { ...row };
      const out = {};
      for (const c of cols.split(',').map((s) => s.trim()).filter(Boolean)) {
        if (c in row) out[c] = row[c];
      }
      return out;
    }

    window.__MOCK_SB_API__ = {
      setRow(row) {
        dbRows.set(String(row.order_number), { ...row });
      },
      deleteRow(orderNo) {
        dbRows.delete(String(orderNo));
      },
      emitStatus(status) {
        for (const ch of state.channels) {
          if (!ch.removed && ch.statusCb) ch.statusCb(status);
        }
      },
      emitRealtime(eventType, newRow, oldRow) {
        for (const ch of state.channels) {
          if (ch.removed) continue;
          for (const listener of ch.listeners) {
            if (listener.spec.event !== '*' && listener.spec.event !== eventType) continue;
            const targetRow = eventType === 'DELETE' ? (oldRow || {}) : (newRow || {});
            if (!matchesFilter(listener.spec.filter, targetRow)) continue;
            state.deliveredEvents += 1;
            listener.cb({ eventType, new: newRow || {}, old: oldRow || {} });
          }
        }
      },
      holdNextSelect() {
        state.holdNextSelect = true;
      },
      releasePendingSelect() {
        if (state.pendingSelectResolver) {
          const fn = state.pendingSelectResolver;
          state.pendingSelectResolver = null;
          fn();
        }
      }
    };

    window.supabase = {
      createClient() {
        return {
          from(table) {
            return {
              select(columns) {
                const q = {
                  table,
                  columns,
                  eqFilters: [],
                  neqFilters: [],
                  orderBy: null,
                  limitCount: null,
                  singleMode: false
                };
                const builder = {
                  eq(col, val) { q.eqFilters.push([col, val]); return builder; },
                  neq(col, val) { q.neqFilters.push([col, val]); return builder; },
                  order(col, opts) { q.orderBy = { col, opts }; return builder; },
                  limit(n) { q.limitCount = n; return builder; },
                  maybeSingle() {
                    q.singleMode = true;
                    return executeSelect(q);
                  },
                  then(resolve, reject) {
                    return executeSelect(q).then(resolve, reject);
                  }
                };
                return builder;
              },
              upsert(payload, opts) {
                state.writes.push({ op: 'upsert', table, payload, opts });
                dbRows.set(String(payload.order_number), { ...payload });
                return Promise.resolve({ data: payload, error: null });
              },
              update(payload) {
                return {
                  eq(col, val) {
                    state.writes.push({ op: 'update', table, payload, eq: [col, val] });
                    const existing = dbRows.get(String(val)) || { order_number: String(val) };
                    dbRows.set(String(val), { ...existing, ...payload });
                    return Promise.resolve({ data: null, error: null });
                  }
                };
              }
            };
          },
          channel(name) {
            const ch = {
              name,
              listeners: [],
              statusCb: null,
              removed: false,
              on(type, spec, cb) {
                ch.listeners.push({ type, spec, cb });
                return ch;
              },
              subscribe(cb) {
                ch.statusCb = cb || null;
                if (${JSON.stringify(autoSubscribeStatus)}) {
                  setTimeout(() => {
                    if (!ch.removed && ch.statusCb) ch.statusCb(${JSON.stringify(autoSubscribeStatus)});
                  }, 10);
                }
                return ch;
              }
            };
            state.channels.push(ch);
            return ch;
          },
          removeChannel(ch) {
            if (ch) ch.removed = true;
            state.removedChannels.push(ch ? ch.name : null);
            return Promise.resolve('ok');
          }
        };
      }
    };

    function executeSelect(q) {
      const record = {
        table: q.table,
        columns: q.columns,
        eqFilters: q.eqFilters,
        neqFilters: q.neqFilters,
        limitCount: q.limitCount,
        ts: Date.now()
      };
      state.selects.push(record);

      const buildResult = () => {
        let rows = Array.from(dbRows.values());
        for (const [col, val] of q.eqFilters) {
          rows = rows.filter((r) => String(r[col]) === String(val));
        }
        for (const [col, val] of q.neqFilters) {
          rows = rows.filter((r) => String(r[col]) !== String(val));
        }
        if (q.orderBy) {
          const { col, opts } = q.orderBy;
          const asc = !opts || opts.ascending !== false;
          rows.sort((a, b) => {
            const av = a[col] || '';
            const bv = b[col] || '';
            return asc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
          });
        }
        if (q.limitCount != null) {
          rows = rows.slice(0, q.limitCount);
        }
        const projected = rows.map((r) => projectRow(r, q.columns));
        if (q.singleMode) {
          return { data: projected[0] || null, error: null };
        }
        return { data: projected, error: null };
      };

      if (state.holdNextSelect) {
        state.holdNextSelect = false;
        return new Promise((resolve) => {
          state.pendingSelectResolver = () => resolve(buildResult());
        });
      }

      return Promise.resolve(buildResult());
    }
  })();`;
}

async function setupRouteIntercepts(page, configOverridesScript) {
  // Stub external CDN supabase script so it never hits the network
  await page.route('**/@supabase/supabase-js**', (route) => {
    route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: '/* mocked supabase-js */'
    });
  });
  // Stub Google Fonts / QR server so tests run completely offline and fast
  await page.route('https://fonts.googleapis.com/**', (route) => route.fulfill({ status: 200, body: '' }));
  await page.route('https://fonts.gstatic.com/**', (route) => route.fulfill({ status: 200, body: '' }));
  await page.route('https://api.qrserver.com/**', (route) => route.fulfill({ status: 200, body: '' }));

  // Intercept config.js to apply test polling intervals / branch overrides right after EMAD_CONFIG loads
  await page.route('**/config.js', async (route) => {
    const original = fs.readFileSync(path.join(rootDir, 'config.js'), 'utf8');
    const patched =
      original +
      '\nObject.assign(window.EMAD_CONFIG, window.__TEST_CFG_OVERRIDES__ || {});\n';
    await route.fulfill({
      status: 200,
      contentType: 'application/javascript; charset=utf-8',
      body: patched
    });
  });

  if (configOverridesScript) {
    await page.addInitScript(configOverridesScript);
  }
}

const { server: staticServer, baseUrl } = await startStaticServer(rootDir);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--no-sandbox']
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // =========================================================================
  // TEST 1: Customer server-side filter, column projection, 0 steady-state polling,
  //         alert preservation (ready, on_way silence, recall re-trigger)
  // =========================================================================
  {
    const context = await browser.newContext({ viewport: { width: 412, height: 915 } });
    const page = await context.newPage();
    await setupRouteIntercepts(
      page,
      buildMockSupabaseInitScript({
        initialRows: [
          {
            order_number: '42',
            status: 'preparing',
            on_way: false,
            name: 'أحمد',
            phone: '01000000000',
            items: 'لاتيه مثلج + كرواسون',
            created_at: '2026-12-15T10:00:00.000Z',
            updated_at: '2026-12-15T10:00:00.000Z'
          }
        ],
        customerFallbackPollMs: 120
      })
    );

    await page.goto(`${baseUrl}/index.html?order=42`, { waitUntil: 'domcontentloaded' });
    await sleep(60);

    // Close modal for clean screenshot of preparing ticket
    await page.evaluate(() => {
      const m = document.getElementById('howModal');
      if (m && m.open) m.close();
      if (window.EmadSound) {
        const origStart = window.EmadSound.startChimeLoop;
        const origStop = window.EmadSound.stopChimeLoop;
        window.EmadSound.startChimeLoop = (...args) => {
          window.__SOUND_LOG__.starts += 1;
          return origStart.apply(window.EmadSound, args);
        };
        window.EmadSound.stopChimeLoop = (...args) => {
          window.__SOUND_LOG__.stops += 1;
          return origStop.apply(window.EmadSound, args);
        };
      }
    });
    await page.screenshot({ path: '/tmp/customer-preparing.png', fullPage: true });

    // Check Realtime filter and explicit column projection
    const initState = await page.evaluate(() => ({
      channels: window.__MOCK_SB__.channels.map((c) => ({
        name: c.name,
        listeners: c.listeners.map((l) => l.spec)
      })),
      selects: window.__MOCK_SB__.selects
    }));

    assert.equal(initState.channels.length, 1, 'Expected 1 customer Realtime channel');
    assert.equal(
      initState.channels[0].listeners[0].filter,
      'order_number=eq.42',
      'Customer Realtime must filter by order_number=eq.42'
    );
    assert.equal(initState.selects.length, 1, 'Expected 1 initial REST select');
    assert.equal(
      initState.selects[0].columns,
      'order_number,status,on_way,name,items,updated_at',
      'Customer select must project only required columns'
    );

    // Wait > 3x fallback poll interval while SUBSCRIBED -> 0 additional REST requests
    await sleep(450);
    const selectsAfterIdle = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(selectsAfterIdle, 1, 'Connected customer tab must issue 0 periodic REST queries');

    // Emit mutation for OTHER order #99 -> 0 deliveries to tab #42
    await page.evaluate(() => {
      window.__MOCK_SB_API__.emitRealtime('UPDATE', {
        order_number: '99',
        status: 'ready',
        on_way: false,
        updated_at: '2026-12-15T10:01:00.000Z'
      });
    });
    const deliveredAfterOther = await page.evaluate(() => window.__MOCK_SB__.deliveredEvents);
    assert.equal(deliveredAfterOther, 0, 'Unrelated order mutation must deliver 0 Realtime events');

    // Emit ready for order #42 -> ready UI + chime starts
    await page.evaluate(() => {
      window.__MOCK_SB_API__.emitRealtime('UPDATE', {
        order_number: '42',
        status: 'ready',
        on_way: false,
        updated_at: '2026-12-15T10:02:00.000Z'
      });
    });
    const readyCheck = await page.evaluate(() => ({
      isReady: document.body.classList.contains('is-ready'),
      readyHidden: document.getElementById('readyWrapper').hidden,
      soundStarts: window.__SOUND_LOG__.starts
    }));
    assert.equal(readyCheck.isReady, true, 'Order #42 should enter ready state');
    assert.equal(readyCheck.readyHidden, false, 'readyWrapper should be visible');
    assert.ok(readyCheck.soundStarts >= 1, 'Chime should start when ready');
    await page.screenshot({ path: '/tmp/customer-ready.png', fullPage: true });

    // Test on_way silencing
    await page.evaluate(() => {
      window.__MOCK_SB_API__.emitRealtime('UPDATE', {
        order_number: '42',
        status: 'ready',
        on_way: true,
        updated_at: '2026-12-15T10:02:30.000Z'
      });
    });
    const silencedCheck = await page.evaluate(() => ({
      isSilenced: document.body.classList.contains('is-silenced'),
      btnDisabled: document.getElementById('onWayBtn').disabled,
      soundStops: window.__SOUND_LOG__.stops
    }));
    assert.equal(silencedCheck.isSilenced, true, 'on_way should silence alert');
    assert.equal(silencedCheck.btnDisabled, true, 'onWayBtn should be disabled');
    assert.ok(silencedCheck.soundStops >= 1, 'Chime should stop on on_way');

    // Test recall re-triggering
    await page.evaluate(() => {
      window.__MOCK_SB_API__.emitRealtime('UPDATE', {
        order_number: '42',
        status: 'ready',
        on_way: false,
        updated_at: '2026-12-15T10:03:00.000Z'
      });
    });
    const recallCheck = await page.evaluate(() => ({
      isSilenced: document.body.classList.contains('is-silenced'),
      btnDisabled: document.getElementById('onWayBtn').disabled,
      soundStarts: window.__SOUND_LOG__.starts
    }));
    assert.equal(recallCheck.isSilenced, false, 'Recall should un-silence alert');
    assert.equal(recallCheck.btnDisabled, false, 'Recall should re-enable onWayBtn');
    assert.ok(recallCheck.soundStarts >= 2, 'Recall should restart chime');

    await context.close();
    console.log('[PASS] Test 1: Customer server-side filter, projection, 0 steady-state polling, and alert behavior');
  }

  // =========================================================================
  // TEST 2: Disconnected fallback polling, in-flight deduplication,
  //         visibility pause/resume, and terminal-state cleanup (done & picked_up)
  // =========================================================================
  for (const terminalStatus of ['done', 'picked_up']) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await setupRouteIntercepts(
      page,
      buildMockSupabaseInitScript({
        initialRows: [
          {
            order_number: '50',
            status: 'preparing',
            on_way: false,
            updated_at: '2026-12-15T10:00:00.000Z'
          }
        ],
        customerFallbackPollMs: 100
      })
    );

    await page.goto(`${baseUrl}/index.html?order=50`, { waitUntil: 'domcontentloaded' });
    await sleep(60);

    const beforeDisconnect = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(beforeDisconnect, 1);

    // Trigger CHANNEL_ERROR -> fallback polling starts
    await page.evaluate(() => window.__MOCK_SB_API__.emitStatus('CHANNEL_ERROR'));
    await sleep(340);
    const afterDisconnect = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.ok(afterDisconnect >= 3, `Expected fallback polling to fire (>=3), got ${afterDisconnect}`);

    // In-flight deduplication: hold next select across 3 poll ticks
    await page.evaluate(() => window.__MOCK_SB_API__.holdNextSelect());
    const countBeforeHold = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    await sleep(360);
    const countDuringHold = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(
      countDuringHold,
      countBeforeHold + 1,
      `In-flight lock must allow only 1 pending request (before=${countBeforeHold}, during=${countDuringHold})`
    );
    await page.evaluate(() => window.__MOCK_SB_API__.releasePendingSelect());
    await sleep(30);

    // Visibility pause: document.hidden = true pauses polling
    await page.evaluate(() => window.__SET_HIDDEN__(true));
    const countWhenHidden = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    await sleep(340);
    const countStillHidden = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(countStillHidden, countWhenHidden, 'Hidden tab must pause fallback polling');

    // Visibility resume: document.hidden = false triggers 1 catch-up fetch immediately
    await page.evaluate(() => window.__SET_HIDDEN__(false));
    await sleep(40);
    const countAfterResume = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(countAfterResume, countWhenHidden + 1, 'Returning to visible must run 1 catch-up fetch');

    // Return to SUBSCRIBED -> stops fallback polling
    await page.evaluate(() => window.__MOCK_SB_API__.emitStatus('SUBSCRIBED'));
    const countAfterSubscribed = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    await sleep(340);
    const countStillSubscribed = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(countStillSubscribed, countAfterSubscribed, 'Returning to SUBSCRIBED must stop fallback polling');

    // Simulate CLOSED -> fallback resumes, then transition to terminal status
    await page.evaluate(() => window.__MOCK_SB_API__.emitStatus('CLOSED'));
    await sleep(160);
    const countAfterClosed = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.ok(countAfterClosed > countStillSubscribed, 'CLOSED must activate fallback polling');

    // Transition to terminal status (done or picked_up)
    await page.evaluate((st) => {
      window.__MOCK_SB_API__.setRow({
        order_number: '50',
        status: st,
        on_way: false,
        updated_at: '2026-12-15T10:10:00.000Z'
      });
    }, terminalStatus);
    await sleep(200);

    const terminalCheck = await page.evaluate(() => ({
      doneVisible: !document.getElementById('doneCard').hidden,
      removedChannels: window.__MOCK_SB__.removedChannels.length,
      wakeLockReleases: window.__MOCK_WAKELOCK__.releases,
      selectCountAtTerminal: window.__MOCK_SB__.selects.length
    }));
    assert.equal(terminalCheck.doneVisible, true, `doneCard should be visible for ${terminalStatus}`);
    assert.equal(terminalCheck.removedChannels, 1, `Channel must be removed on ${terminalStatus}`);
    assert.ok(terminalCheck.wakeLockReleases >= 1, `WakeLock must be released on ${terminalStatus}`);

    // Wait and toggle visibility -> 0 further requests!
    await page.evaluate(() => window.__SET_HIDDEN__(true));
    await page.evaluate(() => window.__SET_HIDDEN__(false));
    await sleep(350);
    const finalSelectCount = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(
      finalSelectCount,
      terminalCheck.selectCountAtTerminal,
      `Terminal ${terminalStatus} tab must make 0 further requests`
    );

    await context.close();
  }
  console.log('[PASS] Test 2: Fallback polling, in-flight lock, visibility pause/resume, and terminal cleanup (done & picked_up)');

  // =========================================================================
  // TEST 3: Kitchen scoped Realtime, direct cache reconciliation, 0 post-write
  //         refresh() reads, column projection + limit, visibility & fallback
  // =========================================================================
  {
    const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await context.newPage();
    await setupRouteIntercepts(
      page,
      buildMockSupabaseInitScript({
        initialRows: [
          {
            order_number: '11',
            status: 'preparing',
            name: 'سارة',
            items: 'كابتشينو',
            on_way: false,
            phone: '01111111111',
            created_at: '2026-12-15T10:00:00.000Z',
            updated_at: '2026-12-15T10:00:00.000Z'
          }
        ],
        kitchenFallbackPollMs: 120
      })
    );

    await page.goto(`${baseUrl}/kitchen.html`, { waitUntil: 'domcontentloaded' });
    // Unlock PIN 1919
    await page.fill('#p0', '1');
    await page.fill('#p1', '9');
    await page.fill('#p2', '1');
    await page.fill('#p3', '9');
    await page.click('#pinBtn');
    await sleep(80);

    // Verify initial select projection + limit + scoped Realtime listeners
    const kitchenInit = await page.evaluate(() => ({
      selects: window.__MOCK_SB__.selects,
      listeners: window.__MOCK_SB__.channels[0]?.listeners.map((l) => l.spec) || [],
      cards: Array.from(document.querySelectorAll('.order-card')).map((el) => el.dataset.order)
    }));

    assert.equal(kitchenInit.selects.length, 1, 'Kitchen should run 1 initial refresh');
    assert.equal(
      kitchenInit.selects[0].columns,
      'order_number,status,name,items,on_way,created_at,updated_at',
      'Kitchen select must project required columns only'
    );
    assert.equal(kitchenInit.selects[0].limitCount, 100, 'Kitchen query must apply .limit(100)');
    assert.ok(
      kitchenInit.listeners.some((l) => l.filter === 'status=in.(preparing,received,ready)'),
      'Kitchen Realtime must filter active statuses'
    );
    assert.ok(
      kitchenInit.listeners.some((l) => l.event === 'UPDATE' && l.filter === 'status=in.(done,picked_up)'),
      'Kitchen Realtime must reconcile terminal done/picked_up updates'
    );
    assert.deepEqual(kitchenInit.cards, ['11']);

    // Steady-state SUBSCRIBED: 0 periodic REST queries
    await sleep(400);
    assert.equal(
      await page.evaluate(() => window.__MOCK_SB__.selects.length),
      1,
      'Connected kitchen screen must issue 0 periodic REST queries'
    );

    // addOrder("77") -> 1 write, 0 follow-up refresh() reads, immediate UI update
    await page.evaluate(() => window.EmadKitchen.addOrder('77'));
    const afterAdd = await page.evaluate(() => ({
      selects: window.__MOCK_SB__.selects.length,
      writes: window.__MOCK_SB__.writes.length,
      cards: Array.from(document.querySelectorAll('.order-card')).map((el) => el.dataset.order)
    }));
    assert.equal(afterAdd.writes, 1, 'addOrder must execute 1 Supabase write');
    assert.equal(afterAdd.selects, 1, 'addOrder must execute 0 immediate refresh() reads');
    assert.deepEqual(afterAdd.cards, ['11', '77']);

    // setStatus("77", "ready") -> 1 write, 0 follow-up refresh() reads, immediate UI update
    await page.evaluate(() => window.EmadKitchen.setStatus('77', 'ready'));
    const afterReady = await page.evaluate(() => ({
      selects: window.__MOCK_SB__.selects.length,
      writes: window.__MOCK_SB__.writes.length,
      is77Ready: document.querySelector('.order-card[data-order="77"]')?.classList.contains('is-ready')
    }));
    assert.equal(afterReady.writes, 2, 'setStatus must execute 1 Supabase write');
    assert.equal(afterReady.selects, 1, 'setStatus must execute 0 immediate refresh() reads');
    assert.equal(afterReady.is77Ready, true, 'Order #77 card should immediately become ready');

    // Take screenshot of kitchen board with active orders
    await page.screenshot({ path: '/tmp/kitchen-board.png', fullPage: true });

    // Customer-initiated Realtime UPDATE to done clears #77 from kitchen board with 0 REST reads
    await page.evaluate(() => {
      window.__MOCK_SB_API__.emitRealtime('UPDATE', {
        order_number: '77',
        status: 'done',
        updated_at: '2026-12-15T10:05:00.000Z'
      });
    });
    const afterCustomerDone = await page.evaluate(() => ({
      selects: window.__MOCK_SB__.selects.length,
      cards: Array.from(document.querySelectorAll('.order-card')).map((el) => el.dataset.order)
    }));
    assert.equal(afterCustomerDone.selects, 1, 'Realtime payload must apply directly to cache with 0 REST reads');
    assert.deepEqual(afterCustomerDone.cards, ['11'], 'Customer-initiated done must clear #77 from kitchen board');

    // Realtime INSERT adds #88 directly to cache with 0 REST reads
    await page.evaluate(() => {
      window.__MOCK_SB_API__.emitRealtime('INSERT', {
        order_number: '88',
        status: 'preparing',
        name: 'عمر',
        items: 'اسبريسو',
        on_way: false,
        created_at: '2026-12-15T10:06:00.000Z',
        updated_at: '2026-12-15T10:06:00.000Z'
      });
    });
    const afterRtInsert = await page.evaluate(() => ({
      selects: window.__MOCK_SB__.selects.length,
      cards: Array.from(document.querySelectorAll('.order-card')).map((el) => el.dataset.order)
    }));
    assert.equal(afterRtInsert.selects, 1);
    assert.deepEqual(afterRtInsert.cards, ['11', '88']);

    // Kitchen CHANNEL_ERROR -> fallback polling starts; hidden pauses; visible catches up; SUBSCRIBED stops
    await page.evaluate(() => window.__MOCK_SB_API__.emitStatus('CHANNEL_ERROR'));
    await sleep(320);
    const kAfterErr = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.ok(kAfterErr >= 3, `Kitchen fallback polling should run on CHANNEL_ERROR (got ${kAfterErr})`);

    // In-flight deduplication on kitchen
    await page.evaluate(() => window.__MOCK_SB_API__.holdNextSelect());
    const kBeforeHold = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    await sleep(320);
    const kDuringHold = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    assert.equal(kDuringHold, kBeforeHold + 1, 'Kitchen in-flight lock must prevent overlapping refreshes');
    await page.evaluate(() => window.__MOCK_SB_API__.releasePendingSelect());
    await sleep(30);

    // Visibility pause/resume on kitchen
    await page.evaluate(() => window.__SET_HIDDEN__(true));
    const kHiddenCount = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    await sleep(320);
    assert.equal(
      await page.evaluate(() => window.__MOCK_SB__.selects.length),
      kHiddenCount,
      'Hidden kitchen tab must pause fallback polling'
    );
    await page.evaluate(() => window.__SET_HIDDEN__(false));
    await sleep(40);
    assert.equal(
      await page.evaluate(() => window.__MOCK_SB__.selects.length),
      kHiddenCount + 1,
      'Visible kitchen tab must run 1 catch-up fetch'
    );

    // SUBSCRIBED stops kitchen fallback polling
    await page.evaluate(() => window.__MOCK_SB_API__.emitStatus('SUBSCRIBED'));
    const kSubCount = await page.evaluate(() => window.__MOCK_SB__.selects.length);
    await sleep(320);
    assert.equal(
      await page.evaluate(() => window.__MOCK_SB__.selects.length),
      kSubCount,
      'Kitchen must stop fallback polling on SUBSCRIBED'
    );

    await context.close();
    console.log('[PASS] Test 3: Kitchen scoped Realtime, 0 post-write refreshes, projection+limit, in-flight lock, visibility & fallback');
  }

  // =========================================================================
  // TEST 4: Kitchen branch filter when CFG.BRANCH_ID is configured
  // =========================================================================
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await setupRouteIntercepts(
      page,
      buildMockSupabaseInitScript({
        initialRows: [],
        branchId: 'zamalek-1'
      })
    );
    await page.goto(`${baseUrl}/kitchen.html`, { waitUntil: 'domcontentloaded' });
    await page.fill('#p0', '1');
    await page.fill('#p1', '9');
    await page.fill('#p2', '1');
    await page.fill('#p3', '9');
    await page.click('#pinBtn');
    await sleep(60);

    const branchCheck = await page.evaluate(() => ({
      eqFilters: window.__MOCK_SB__.selects[0]?.eqFilters || [],
      listeners: window.__MOCK_SB__.channels[0]?.listeners.map((l) => l.spec) || []
    }));
    assert.ok(
      branchCheck.eqFilters.some(([c, v]) => c === 'branch_id' && v === 'zamalek-1'),
      'Kitchen query should filter by branch_id when BRANCH_ID is configured'
    );
    assert.equal(branchCheck.listeners.length, 1);
    assert.equal(branchCheck.listeners[0].filter, 'branch_id=eq.zamalek-1');
    await context.close();
    console.log('[PASS] Test 4: Kitchen optional branch filter');
  }

  // =========================================================================
  // TEST 5: Local-only mode preservation (no Supabase)
  // =========================================================================
  {
    const context = await browser.newContext();
    const page = await context.newPage();
    await setupRouteIntercepts(page, buildMockSupabaseInitScript({ disableSupabase: true }));
    await page.goto(`${baseUrl}/index.html?order=15`, { waitUntil: 'domcontentloaded' });
    await sleep(50);
    const localCheck = await page.evaluate(() => {
      const bc = new BroadcastChannel(window.EMAD_CONFIG.BC_NAME);
      bc.postMessage({ order: '15', status: 'ready', ts: Date.now() });
      return document.getElementById('orderNo').textContent;
    });
    await sleep(50);
    const isReadyLocal = await page.evaluate(() => document.body.classList.contains('is-ready'));
    assert.equal(localCheck, '15');
    assert.equal(isReadyLocal, true, 'Local-only BroadcastChannel mode must continue working');
    await context.close();
    console.log('[PASS] Test 5: Local-only mode preservation');
  }

  // =========================================================================
  // BENCHMARK: 10 customer tabs + 1 kitchen tab over steady-state window
  // =========================================================================
  {
    const context = await browser.newContext();
    const customerPages = [];
    const orders = Array.from({ length: 10 }, (_, i) => String(101 + i));
    const sampleRows = orders.map((n) => ({
      order_number: n,
      status: 'preparing',
      on_way: false,
      name: `عميل ${n}`,
      phone: '+201000000000',
      items: 'قهوة تركي سادة',
      notes: 'ملاحظات إضافية طويلة نسبياً لقياس حجم الاستعلام',
      created_at: '2026-12-15T10:00:00.000Z',
      updated_at: '2026-12-15T10:00:00.000Z'
    }));

    for (const orderNo of orders) {
      const p = await context.newPage();
      await setupRouteIntercepts(
        p,
        buildMockSupabaseInitScript({
          initialRows: sampleRows,
          customerFallbackPollMs: 3000
        })
      );
      await p.goto(`${baseUrl}/index.html?order=${orderNo}`, { waitUntil: 'domcontentloaded' });
      customerPages.push({ orderNo, page: p });
    }

    const kitchenPage = await context.newPage();
    await setupRouteIntercepts(
      kitchenPage,
      buildMockSupabaseInitScript({
        initialRows: sampleRows,
        kitchenFallbackPollMs: 4000
      })
    );
    await kitchenPage.goto(`${baseUrl}/kitchen.html`, { waitUntil: 'domcontentloaded' });
    await kitchenPage.fill('#p0', '1');
    await kitchenPage.fill('#p1', '9');
    await kitchenPage.fill('#p2', '1');
    await kitchenPage.fill('#p3', '9');
    await kitchenPage.click('#pinBtn');

    // Allow initial load + SUBSCRIBED handshake to settle
    await sleep(200);

    // Record initial counts right after SUBSCRIBED
    const initialSelects = await Promise.all([
      ...customerPages.map(({ page }) => page.evaluate(() => window.__MOCK_SB__.selects.length)),
      kitchenPage.evaluate(() => window.__MOCK_SB__.selects.length)
    ]);

    // Steady-state measurement window (3 seconds) with 5 order mutations broadcast
    const windowMs = 3000;
    const mutatedOrders = orders.slice(0, 5);
    for (const mutatedOrder of mutatedOrders) {
      const row = {
        order_number: mutatedOrder,
        status: 'ready',
        on_way: false,
        updated_at: new Date().toISOString()
      };
      for (const { page } of customerPages) {
        await page.evaluate((r) => window.__MOCK_SB_API__.emitRealtime('UPDATE', r), row);
      }
      await kitchenPage.evaluate((r) => window.__MOCK_SB_API__.emitRealtime('UPDATE', r), row);
    }
    await sleep(windowMs);

    const endSelects = await Promise.all([
      ...customerPages.map(({ page }) => page.evaluate(() => window.__MOCK_SB__.selects.length)),
      kitchenPage.evaluate(() => window.__MOCK_SB__.selects.length)
    ]);
    const customerDeliveries = await Promise.all(
      customerPages.map(({ page }) => page.evaluate(() => window.__MOCK_SB__.deliveredEvents))
    );

    const steadyStateRestDelta = endSelects.reduce((acc, v, i) => acc + (v - initialSelects[i]), 0);
    const totalCustomerDeliveries = customerDeliveries.reduce((a, b) => a + b, 0);

    // Compare projected vs wildcard payload bytes for a typical row
    const fullBytes = Buffer.byteLength(JSON.stringify(sampleRows[0]), 'utf8');
    const projectedCustomerRow = {
      order_number: sampleRows[0].order_number,
      status: sampleRows[0].status,
      on_way: sampleRows[0].on_way,
      name: sampleRows[0].name,
      items: sampleRows[0].items,
      updated_at: sampleRows[0].updated_at
    };
    const projectedBytes = Buffer.byteLength(JSON.stringify(projectedCustomerRow), 'utf8');

    // Baseline calculation: 10 customer tabs * (60000 / 1200 = 50/min) + 1 kitchen tab * (60000 / 3000 = 20/min) = 520/min
    const baselineRestPerMin = 10 * (60000 / 1200) + 1 * (60000 / 3000);
    const postFixRestPerMin = steadyStateRestDelta * (60000 / windowMs);
    const baselineRealtimeDeliveries = mutatedOrders.length * customerPages.length; // 5 * 10 = 50

    assert.equal(steadyStateRestDelta, 0, 'Post-fix connected steady state must issue 0 polling REST requests');
    assert.equal(totalCustomerDeliveries, 5, '5 order mutations must deliver only 5 targeted events total (1 per matching tab)');
    assert.ok(projectedBytes < fullBytes, 'Projected columns must transfer fewer bytes than select("*")');

    console.log('[BENCHMARK] 10 customer tabs + 1 kitchen tab (connected steady state):');
    console.log(`  - Baseline REST polling/min:       ${baselineRestPerMin} req/min`);
    console.log(`  - Post-fix REST polling/min:       ${postFixRestPerMin} req/min (100% reduction)`);
    console.log(`  - Baseline Realtime deliveries:    ${baselineRealtimeDeliveries} events for 5 mutations`);
    console.log(`  - Post-fix Realtime deliveries:    ${totalCustomerDeliveries} events for 5 mutations (90% reduction)`);
    console.log(`  - Per-row payload bytes (customer): ${fullBytes}B -> ${projectedBytes}B`);

    await context.close();
  }

  console.log('\nAll realtime-polling regression tests and benchmarks passed!');
} finally {
  await browser.close();
  staticServer.close();
}
