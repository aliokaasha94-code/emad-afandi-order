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
    .withRules(['label', 'select-name', 'form-field-multiple-labels', 'aria-input-field-name', 'autocomplete-valid'])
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

async function assertNonTextContrast(page, label, minRatio = 3.0) {
  const result = await page.evaluate((threshold) => {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    function parseColor(colorStr) {
      if (!colorStr || colorStr === 'transparent' || colorStr === 'none') {
        return { r: 0, g: 0, b: 0, a: 0 };
      }
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillStyle = 'rgba(0, 0, 0, 0)';
      ctx.fillStyle = colorStr;
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return { r, g, b, a: a / 255 };
    }

    function compositeOver(fg, bg) {
      const a = fg.a;
      return {
        r: Math.round(fg.r * a + bg.r * (1 - a)),
        g: Math.round(fg.g * a + bg.g * (1 - a)),
        b: Math.round(fg.b * a + bg.b * (1 - a)),
        a: 1
      };
    }

    function relLum({ r, g, b }) {
      const [rs, gs, bs] = [r, g, b].map((c) => {
        const s = c / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
    }

    function contrast(c1, c2) {
      const l1 = relLum(c1);
      const l2 = relLum(c2);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    function getEffectiveBg(el) {
      const layers = [];
      let cur = el;
      while (cur && cur.nodeType === 1) {
        const bg = parseColor(getComputedStyle(cur).backgroundColor);
        if (bg.a > 0) layers.push(bg);
        cur = cur.parentElement;
      }
      let base = { r: 255, g: 255, b: 255, a: 1 };
      for (let i = layers.length - 1; i >= 0; i--) {
        base = compositeOver(layers[i], base);
      }
      return base;
    }

    function describeEl(el) {
      if (el.id) return `${el.tagName.toLowerCase()}#${el.id}`;
      const cls = typeof el.className === 'string'
        ? el.className.trim().split(/\s+/).slice(0, 3).join('.')
        : '';
      return `${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}`;
    }

    const selector = 'input:not([type="hidden"]), select, textarea, button, [role="button"], [role="combobox"], [role="textbox"], [role="checkbox"], [role="radio"], [role="switch"]';
    const failures = [];
    let checked = 0;

    for (const el of document.querySelectorAll(selector)) {
      if (el.disabled || el.getAttribute('aria-disabled') === 'true') continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
      const rect = el.getBoundingClientRect();
      if (rect.width <= 2 || rect.height <= 2) continue;

      const isFormControl = ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName);
      const isNativeCheckRadio = el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(el.type) && cs.appearance !== 'none';

      const parentBg = getEffectiveBg(el.parentElement || document.body);
      const elBgRaw = parseColor(cs.backgroundColor);
      const elBg = elBgRaw.a > 0 ? compositeOver(elBgRaw, parentBg) : parentBg;
      const fillRatio = contrast(elBg, parentBg);

      const sides = [
        [parseFloat(cs.borderTopWidth), cs.borderTopStyle, cs.borderTopColor],
        [parseFloat(cs.borderRightWidth), cs.borderRightStyle, cs.borderRightColor],
        [parseFloat(cs.borderBottomWidth), cs.borderBottomStyle, cs.borderBottomColor],
        [parseFloat(cs.borderLeftWidth), cs.borderLeftStyle, cs.borderLeftColor]
      ];
      let hasBorder = false;
      let maxBorderRatio = 1.0;
      let borderColorStr = 'none';
      for (const [w, st, col] of sides) {
        if (w > 0 && st !== 'none') {
          const bc = parseColor(col);
          if (bc.a > 0) {
            hasBorder = true;
            borderColorStr = col;
            const comp = compositeOver(bc, parentBg);
            const r = contrast(comp, parentBg);
            if (r > maxBorderRatio) maxBorderRatio = r;
          }
        }
      }

      const hasBgImage = cs.backgroundImage && cs.backgroundImage !== 'none';
      if (!isFormControl && !hasBorder && elBgRaw.a === 0 && !hasBgImage) continue;
      if (isNativeCheckRadio && !hasBorder) continue;
      if (!isFormControl && hasBgImage && !hasBorder) continue;

      checked++;
      const ratio = Math.max(fillRatio, hasBorder ? maxBorderRatio : 1.0);
      if (ratio < threshold) {
        failures.push({
          selector: describeEl(el),
          ratio: Number(ratio.toFixed(2)),
          borderColor: borderColorStr,
          parentBg: `rgb(${parentBg.r}, ${parentBg.g}, ${parentBg.b})`
        });
      }
    }
    return { checked, failures };
  }, minRatio);

  if (result.failures.length > 0) {
    console.error(`[FAIL] ${label} non-text contrast: ${result.failures.length}/${result.checked} control(s) below ${minRatio}:1:`);
    for (const f of result.failures) {
      console.error(`  - ${f.selector}: ${f.ratio}:1 (border=${f.borderColor}, parent=${f.parentBg})`);
    }
    return result.failures.length;
  }
  console.log(`[PASS] ${label} non-text contrast: ${result.checked} control(s) >= ${minRatio}:1`);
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
  totalViolations += await assertNonTextContrast(page, 'emad-afandi-order: kitchen.html');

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

  // 2. Static index.html (both enterCard and trackWrapper visible; use ?order=24 so desktop viewport does not redirect to kitchen.html)
  await page.goto(`${staticBaseUrl}/index.html?order=24`, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    document.getElementById('enterCard')?.removeAttribute('hidden');
    document.getElementById('trackWrapper')?.removeAttribute('hidden');
  });
  totalViolations += await runAxe(page, 'emad-afandi-order: index.html');
  totalViolations += await assertNonTextContrast(page, 'emad-afandi-order: index.html');
  totalViolations += await assertAutocompleteTokens(
    page,
    'emad-afandi-order: index.html',
    AUTOCOMPLETE_CHECKS.staticIndex
  );

  // 3. Static take.html
  await page.goto(`${staticBaseUrl}/take.html`, { waitUntil: 'domcontentloaded' });
  totalViolations += await runAxe(page, 'emad-afandi-order: take.html');
  totalViolations += await assertNonTextContrast(page, 'emad-afandi-order: take.html');

  // 4. Next.js rendered routes (/ and /dashboard)
  const nextBaseUrl = `http://127.0.0.1:${nextPort}`;
  await waitForUrl(nextBaseUrl);

  await page.goto(`${nextBaseUrl}/`, { waitUntil: 'networkidle' });
  totalViolations += await runAxe(page, 'emad-afandi-order: Next.js /');
  totalViolations += await assertNonTextContrast(page, 'emad-afandi-order: Next.js /');

  await page.goto(`${nextBaseUrl}/dashboard`, { waitUntil: 'networkidle' });
  await page.locator('#staff-passcode').waitFor({ state: 'visible', timeout: 10000 });
  totalViolations += await runAxe(page, 'emad-afandi-order: Next.js /dashboard');
  totalViolations += await assertNonTextContrast(page, 'emad-afandi-order: Next.js /dashboard');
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
