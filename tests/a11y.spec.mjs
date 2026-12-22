import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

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

async function waitForUrl(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function runAxe(page, label) {
  const results = await new AxeBuilder({ page })
    .withRules(['label', 'select-name', 'form-field-multiple-labels', 'aria-input-field-name', 'autocomplete-valid', 'meta-viewport'])
    .analyze();
  if (results.violations.length > 0) {
    console.error(`[FAIL] ${label} had ${results.violations.length} axe violation(s):`);
    for (const v of results.violations) {
      console.error(`  - ${v.id}: ${v.help}`);
      for (const n of v.nodes) {
        console.error(`      ${n.target.join(' ')} :: ${n.failureSummary}`);
      }
    }
    return results.violations.length;
  }
  console.log(`[PASS] ${label}: 0 violations`);
  return 0;
}

const AUTOCOMPLETE_CHECKS = {
  staticIndex: { '#nameInput': 'name' },
  trackRoute: { '#track-customer-name': 'name' },
  dashboardRoute: { '#staff-passcode': 'current-password' }
};

async function assertAutocompleteTokens(page, label, expectedMap) {
  const failures = await page.evaluate((map) => {
    const errs = [];
    for (const [selector, expected] of Object.entries(map)) {
      const el = document.querySelector(selector);
      if (!el) {
        errs.push(`${selector}: element not found`);
        continue;
      }
      const actual = (el.getAttribute('autocomplete') || '').trim();
      if (!actual || actual.toLowerCase() === 'off' || actual !== expected) {
        errs.push(`${selector}: expected autocomplete="${expected}", got "${actual || '(missing)'}"`);
      }
    }
    return errs;
  }, expectedMap);

  if (failures.length > 0) {
    console.error(`[FAIL] ${label} autocomplete token check failed:`);
    for (const f of failures) {
      console.error(`  - ${f}`);
    }
    return failures.length;
  }
  console.log(`[PASS] ${label}: all ${Object.keys(expectedMap).length} personal-data autocomplete tokens verified`);
  return 0;
}

const { server: staticServer, baseUrl: staticBaseUrl } = await startStaticServer(rootDir);
const nextPort = 3219;
const nextProc = spawn(
  process.execPath,
  [path.join(rootDir, 'node_modules', 'next', 'dist', 'bin', 'next'), 'start', '-p', String(nextPort), '-H', '127.0.0.1'],
  { cwd: rootDir, stdio: 'pipe' }
);

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--no-sandbox']
});

let totalViolations = 0;

try {
  const context = await browser.newContext();
  const page = await context.newPage();

  // 1. Static kitchen.html
  await page.goto(`${staticBaseUrl}/kitchen.html`, { waitUntil: 'domcontentloaded' });
  totalViolations += await runAxe(page, 'emad-afandi-order: kitchen.html');

  // Verify PIN fieldset/legend and per-digit labels when the PIN gate is present
  const pinCheck = await page.evaluate(() => {
    const ids = ['p0', 'p1', 'p2', 'p3'];
    const presentIds = ids.filter((id) => Boolean(document.getElementById(id)));
    if (presentIds.length === 0) {
      return { hasPinInputs: false };
    }
    const fs = document.getElementById(presentIds[0])?.closest('fieldset');
    const legend = fs?.querySelector(':scope > legend');
    const missingLabels = presentIds.filter((id) => !document.querySelector(`label[for="${id}"]`)?.textContent.trim());
    return {
      hasPinInputs: true,
      hasFieldset: Boolean(fs),
      hasLegend: Boolean(legend && legend.textContent.trim()),
      missingLabels
    };
  });
  if (!pinCheck.hasPinInputs) {
    console.log('[SKIP] Kitchen PIN gate not present in kitchen.html');
  } else if (!pinCheck.hasFieldset || !pinCheck.hasLegend || pinCheck.missingLabels.length > 0) {
    console.error('[FAIL] Kitchen PIN fieldset/label check failed:', pinCheck);
    totalViolations += 1;
  } else {
    console.log('[PASS] Kitchen PIN inputs wrapped in <fieldset>/<legend> with 4 per-digit labels');
  }

  // 2. Static index.html (use ?order=24 so desktop viewport does not redirect to kitchen.html)
  await page.goto(`${staticBaseUrl}/index.html?order=24`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    document.getElementById('enterCard')?.removeAttribute('hidden');
    document.getElementById('trackWrapper')?.removeAttribute('hidden');
  });
  totalViolations += await runAxe(page, 'emad-afandi-order: index.html');
  totalViolations += await assertAutocompleteTokens(
    page,
    'emad-afandi-order: index.html',
    AUTOCOMPLETE_CHECKS.staticIndex
  );

  // 3. Static take.html
  await page.goto(`${staticBaseUrl}/take.html`, { waitUntil: 'domcontentloaded' });
  totalViolations += await runAxe(page, 'emad-afandi-order: take.html');

  // 4. Next.js rendered routes (/ and /dashboard)
  const nextBaseUrl = `http://127.0.0.1:${nextPort}`;
  await waitForUrl(nextBaseUrl);

  await page.goto(`${nextBaseUrl}/`, { waitUntil: 'networkidle' });
  totalViolations += await runAxe(page, 'emad-afandi-order: Next.js /');

  await page.goto(`${nextBaseUrl}/dashboard`, { waitUntil: 'networkidle' });
  await page.locator('#staff-passcode').waitFor({ state: 'visible', timeout: 10000 });
  totalViolations += await runAxe(page, 'emad-afandi-order: Next.js /dashboard');
  totalViolations += await assertAutocompleteTokens(
    page,
    'emad-afandi-order: Next.js /dashboard',
    AUTOCOMPLETE_CHECKS.dashboardRoute
  );

  // 5. Next.js rendered track route (/t/[token]) with mocked active order snapshot
  await page.route('**/api/v1/orders/status*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        id: 'a11y-order-1',
        order_number: '42',
        status: 'preparing',
        queue_ahead: 1
      })
    });
  });
  await page.addInitScript(() => {
    try {
      localStorage.setItem('emad_how_seen_v2', '1');
    } catch {
      // ignore
    }
  });
  await page.goto(`${nextBaseUrl}/t/a11y-test`, { waitUntil: 'networkidle' });
  await page.locator('#track-customer-name').waitFor({ state: 'visible', timeout: 10000 });
  totalViolations += await runAxe(page, 'emad-afandi-order: Next.js /t/[token]');
  totalViolations += await assertAutocompleteTokens(
    page,
    'emad-afandi-order: Next.js /t/[token]',
    AUTOCOMPLETE_CHECKS.trackRoute
  );
} finally {
  await browser.close();
  staticServer.close();
  nextProc.kill('SIGTERM');
}

if (totalViolations > 0) {
  process.exit(1);
}
