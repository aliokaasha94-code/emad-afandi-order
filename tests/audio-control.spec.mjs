import assert from 'node:assert/strict';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import AxeBuilder from '@axe-core/playwright';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const nextPort = 3221;
const nextBaseUrl = `http://127.0.0.1:${nextPort}`;

async function waitForUrl(url, timeoutMs = 20000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const nextProc = spawn(
  path.join(rootDir, 'node_modules', '.bin', 'next'),
  ['start', '-p', String(nextPort), '-H', '127.0.0.1'],
  { cwd: rootDir, stdio: 'ignore' }
);

const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH || undefined,
  args: ['--no-sandbox']
});

let failed = false;

try {
  await waitForUrl(nextBaseUrl);

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }
  });
  const page = await context.newPage();

  // Abort external Google Fonts requests so navigation never stalls offline
  await page.route(/https:\/\/fonts\.(googleapis|gstatic)\.com\/.*/, (route) => route.abort());

  // Instrument Web Audio API, navigator.vibrate, and skip onboarding modal
  await page.addInitScript(() => {
    localStorage.setItem('emad_how_seen_v2', '1');

    const log = {
      oscillators: [],
      suspendCalls: 0,
      resumeCalls: 0,
      vibrateCalls: [],
      immediateStops: 0
    };
    window.__audioLog = log;

    class MockAudioParam {
      value = 0;
      setValueAtTime() {}
      exponentialRampToValueAtTime() {}
    }

    class MockGainNode {
      gain = new MockAudioParam();
      connect() {}
      disconnect() {}
    }

    class MockOscillatorNode {
      type = 'sine';
      frequency = new MockAudioParam();
      detune = new MockAudioParam();
      onended = null;
      _entry = null;
      connect() {}
      disconnect() {}
      start(when = 0) {
        this._entry = { startAt: when, stopAt: null, stoppedImmediately: false };
        log.oscillators.push(this._entry);
      }
      stop(when) {
        if (when === undefined) {
          log.immediateStops += 1;
          if (this._entry) this._entry.stoppedImmediately = true;
        } else if (this._entry) {
          this._entry.stopAt = when;
        }
      }
    }

    class MockAudioContext {
      constructor() {
        this.state = 'running';
        this.destination = {};
        this._createdAt = performance.now();
      }
      get currentTime() {
        return (performance.now() - this._createdAt) / 1000;
      }
      createGain() {
        return new MockGainNode();
      }
      createOscillator() {
        return new MockOscillatorNode();
      }
      suspend() {
        log.suspendCalls += 1;
        this.state = 'suspended';
        return Promise.resolve();
      }
      resume() {
        log.resumeCalls += 1;
        this.state = 'running';
        return Promise.resolve();
      }
    }

    window.AudioContext = MockAudioContext;
    window.webkitAudioContext = MockAudioContext;

    Object.defineProperty(navigator, 'vibrate', {
      configurable: true,
      writable: true,
      value: (pattern) => {
        log.vibrateCalls.push(pattern);
        return true;
      }
    });
  });

  // Control order status snapshots across polls
  let currentStatus = 'preparing';
  let statusPolls = 0;
  let onWayCalls = 0;

  await page.route('**/api/v1/orders/status*', async (route) => {
    statusPolls += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        id: 'ord-test-1',
        order_number: '1042',
        items: '2x Turkish Coffee',
        status: currentStatus,
        queue_ahead: currentStatus === 'preparing' ? 1 : 0,
        customer_on_way: false
      })
    });
  });

  await page.route('**/api/v1/orders/on-way', async (route) => {
    onWayCalls += 1;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true })
    });
  });

  // 1. Load tracking page in "preparing" state
  await page.goto(`${nextBaseUrl}/t/test-token-1`, { waitUntil: 'domcontentloaded' });
  await page.getByText('1042').waitFor({ state: 'visible', timeout: 10000 });

  const initialLog = await page.evaluate(() => window.__audioLog);
  assert.equal(initialLog.oscillators.length, 0, 'No chime should play while preparing');

  // 1b. Manual "Test sound" while preparing must not be cut off or suspended by background 2.5s polls
  const testSoundBtn = page.getByRole('button', { name: /جرّب الصوت/ });
  await testSoundBtn.click();

  const afterTestSoundLog = await page.evaluate(() => window.__audioLog);
  assert.equal(afterTestSoundLog.oscillators.length, 4, 'Test sound should schedule 1 chime (4 oscillators)');
  assert.equal(afterTestSoundLog.suspendCalls, 0, 'Test sound should not suspend AudioContext');
  assert.equal(afterTestSoundLog.immediateStops, 0, 'Test sound should not stop oscillators immediately');

  const pollsBeforePreparingWait = statusPolls;
  await page.waitForTimeout(3200);
  assert.ok(
    statusPolls >= pollsBeforePreparingWait + 1,
    `Expected at least 1 background poll while preparing, got ${statusPolls - pollsBeforePreparingWait}`
  );

  const afterPreparingPollLog = await page.evaluate(() => window.__audioLog);
  assert.equal(
    afterPreparingPollLog.suspendCalls,
    0,
    'Background polling while preparing must NOT suspend AudioContext'
  );
  assert.equal(
    afterPreparingPollLog.immediateStops,
    0,
    'Background polling while preparing must NOT cut off active Test sound oscillators'
  );
  assert.notEqual(
    afterPreparingPollLog.vibrateCalls[afterPreparingPollLog.vibrateCalls.length - 1],
    0,
    'Background polling while preparing must NOT cancel vibration via navigator.vibrate(0)'
  );
  console.log('[PASS] Background polling while preparing did not cut off Test sound or suspend AudioContext');

  // 2. Transition to "ready" and verify single chime under 3 seconds
  const oscCountBeforeReady = afterPreparingPollLog.oscillators.length;
  currentStatus = 'ready';
  const muteBtn = page.locator('header button[aria-pressed]');
  await muteBtn.waitFor({ state: 'visible', timeout: 10000 });

  assert.equal(await muteBtn.getAttribute('aria-pressed'), 'false', 'Mute button should start unmuted');
  assert.match(await muteBtn.innerText(), /كتم الصوت/, 'Arabic static mute label should be shown');

  // Wait across multiple 2.5s polling intervals (~6s) to verify no indefinite looping
  const pollsBeforeWait = statusPolls;
  await page.waitForTimeout(5800);
  assert.ok(statusPolls >= pollsBeforeWait + 2, `Expected at least 2 polls while ready, got ${statusPolls - pollsBeforeWait}`);

  const readyLog = await page.evaluate(() => window.__audioLog);
  const readyOscillators = readyLog.oscillators.slice(oscCountBeforeReady);
  // playPagerChime schedules 2 tones x 2 twin oscillators = 4 oscillators total
  assert.equal(
    readyOscillators.length,
    4,
    `Expected exactly 1 chime (4 oscillators) after transition to ready and subsequent polls, got ${readyOscillators.length}`
  );
  const minStart = Math.min(...readyOscillators.map((o) => o.startAt));
  const maxStop = Math.max(...readyOscillators.map((o) => o.stopAt));
  const chimeDuration = maxStop - minStart;
  assert.ok(
    chimeDuration > 0 && chimeDuration < 3.0,
    `Expected single chime duration < 3.0s, got ${chimeDuration.toFixed(3)}s`
  );
  console.log(`[PASS] Ready transition played 1 chime (${chimeDuration.toFixed(2)}s < 3s) and did not loop across polls`);

  if (process.env.CAPTURE_SCREENSHOTS === '1') {
    await page.screenshot({ path: '/tmp/ready-view-ar-unmuted.png', fullPage: true });
  }

  // Run axe-core check on the ready-view header (including our mute toggle button)
  const axeHeader = await new AxeBuilder({ page }).include('header').analyze();
  assert.equal(
    axeHeader.violations.length,
    0,
    `Expected 0 axe violations on ready-view header, got: ${JSON.stringify(axeHeader.violations.map((v) => v.id))}`
  );
  console.log('[PASS] Ready-view header has 0 axe-core violations');

  // 3. Activate mute button with Space key — must silence audio without calling /api/v1/orders/on-way
  await muteBtn.focus();
  await page.keyboard.press('Space');

  assert.equal(await muteBtn.getAttribute('aria-pressed'), 'true', 'Space should toggle mute button to aria-pressed="true"');
  assert.match(await muteBtn.innerText(), /كتم الصوت/, 'Arabic mute label should remain static when muted');
  assert.equal(onWayCalls, 0, 'Muting with Space must NOT call /api/v1/orders/on-way');

  const mutedLog = await page.evaluate(() => window.__audioLog);
  assert.ok(mutedLog.suspendCalls >= 1, 'Muting must suspend AudioContext');
  assert.ok(mutedLog.immediateStops >= 1, 'Muting must stop in-flight oscillators');
  assert.equal(
    mutedLog.vibrateCalls[mutedLog.vibrateCalls.length - 1],
    0,
    'Muting must call navigator.vibrate(0)'
  );
  console.log('[PASS] Space on mute button silenced audio/vibration without calling /api/v1/orders/on-way');

  if (process.env.CAPTURE_SCREENSHOTS === '1') {
    await page.waitForTimeout(200);
    await page.screenshot({ path: '/tmp/ready-view-ar-muted.png', fullPage: true });
  }

  // 4. Verify polling preserves isMuted and never restarts muted audio
  const pollsBeforeMutedWait = statusPolls;
  const oscCountBeforeMutedWait = mutedLog.oscillators.length;
  await page.waitForTimeout(5500);
  assert.ok(
    statusPolls >= pollsBeforeMutedWait + 2,
    `Expected at least 2 polls while muted, got ${statusPolls - pollsBeforeMutedWait}`
  );
  assert.equal(await muteBtn.getAttribute('aria-pressed'), 'true', 'isMuted must remain true across polls');
  const afterMutedPollsLog = await page.evaluate(() => window.__audioLog);
  assert.equal(
    afterMutedPollsLog.oscillators.length,
    oscCountBeforeMutedWait,
    'Subsequent ready polls must NOT restart muted audio'
  );
  assert.equal(onWayCalls, 0, 'Polling while muted must NOT call /api/v1/orders/on-way');
  console.log('[PASS] Status polling preserved isMuted and did not restart muted audio');

  // 5. Switch to English and verify static bilingual label
  await page.locator('header button').first().click();
  assert.match(await muteBtn.innerText(), /Mute sound/, 'English mute label should remain static when muted');

  // 6. Activate with Enter key — must resume AudioContext (unlockAudio) and replay a single chime
  const resumeBefore = afterMutedPollsLog.resumeCalls;
  await muteBtn.focus();
  await page.keyboard.press('Enter');

  assert.equal(await muteBtn.getAttribute('aria-pressed'), 'false', 'Enter should toggle mute button back to aria-pressed="false"');
  assert.match(await muteBtn.innerText(), /Mute sound/, 'English mute label should remain static when unmuted');
  assert.equal(onWayCalls, 0, 'Unmuting/replaying with Enter must NOT call /api/v1/orders/on-way');

  const afterReplayLog = await page.evaluate(() => window.__audioLog);
  assert.ok(afterReplayLog.resumeCalls > resumeBefore, 'Manual replay must call AudioContext.resume() via unlockAudio()');
  assert.equal(
    afterReplayLog.oscillators.length,
    oscCountBeforeMutedWait + 4,
    'Manual replay should schedule exactly one chime (4 oscillators)'
  );
  console.log('[PASS] Enter unmuted, resumed AudioContext, and manually replayed a single chime');

  if (process.env.CAPTURE_SCREENSHOTS === '1') {
    await page.waitForTimeout(200);
    await page.screenshot({ path: '/tmp/ready-view-en-unmuted.png', fullPage: true });
  }

  // 7. Activate with Enter key again to verify Enter also mutes without calling on-way
  const suspendBeforeEnterMute = afterReplayLog.suspendCalls;
  await page.keyboard.press('Enter');
  assert.equal(await muteBtn.getAttribute('aria-pressed'), 'true', 'Enter should mute audio');
  assert.equal(onWayCalls, 0, 'Muting with Enter must NOT call /api/v1/orders/on-way');
  const afterEnterMuteLog = await page.evaluate(() => window.__audioLog);
  assert.ok(afterEnterMuteLog.suspendCalls > suspendBeforeEnterMute, 'Muting with Enter must suspend AudioContext');
  console.log('[PASS] Enter on mute button silenced audio without calling /api/v1/orders/on-way');

  // 8. Verify "I'm on my way" still works as before
  const onWayBtn = page.locator('footer button');
  await onWayBtn.click();
  await page.waitForTimeout(300);
  assert.equal(onWayCalls, 1, 'Clicking "I\'m on my way" should call /api/v1/orders/on-way once');
  assert.equal(await onWayBtn.isDisabled(), true, '"I\'m on my way" button should be disabled after click');
  console.log('[PASS] "I\'m on my way" flow remains intact');
} catch (err) {
  failed = true;
  console.error('[FAIL] audio-control.spec.mjs:', err);
} finally {
  await browser.close();
  nextProc.kill('SIGKILL');
}

process.exit(failed ? 1 : 0);
