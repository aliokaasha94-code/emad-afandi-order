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
    .withRules(['label', 'select-name', 'form-field-multiple-labels', 'aria-input-field-name'])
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
    const hasPinGate = Boolean(document.getElementById('pinCard')) || ids.some((id) => Boolean(document.getElementById(id)));
    if (!hasPinGate) {
      return { hasPinGate: false, hasFieldset: true, hasLegend: true, missingLabels: [] };
    }
    const fs = document.querySelector('#p0')?.closest('fieldset');
    const legend = fs?.querySelector(':scope > legend');
    const missingLabels = ids.filter((id) => !document.querySelector(`label[for="${id}"]`)?.textContent.trim());
    return {
      hasPinGate: true,
      hasFieldset: Boolean(fs),
      hasLegend: Boolean(legend && legend.textContent.trim()),
      missingLabels
    };
  });
  if (!pinCheck.hasPinGate) {
    console.log('[PASS] Kitchen PIN gate not present (direct launch mode)');
  } else if (!pinCheck.hasFieldset || !pinCheck.hasLegend || pinCheck.missingLabels.length > 0) {
    console.error('[FAIL] Kitchen PIN fieldset/label check failed:', pinCheck);
    totalViolations += 1;
  } else {
    console.log('[PASS] Kitchen PIN inputs wrapped in <fieldset>/<legend> with 4 per-digit labels');
  }

  // 2. Static index.html (both enterCard and trackWrapper visible)
  await page.goto(`${staticBaseUrl}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    document.getElementById('enterCard')?.removeAttribute('hidden');
    document.getElementById('trackWrapper')?.removeAttribute('hidden');
  });
  totalViolations += await runAxe(page, 'emad-afandi-order: index.html');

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
} finally {
  await browser.close();
  staticServer.close();
  nextProc.kill('SIGTERM');
}

if (totalViolations > 0) {
  process.exit(1);
}
