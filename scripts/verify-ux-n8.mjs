import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

function resolvePlaywright() {
  try {
    return require(require.resolve('playwright'));
  } catch {
    const npxCache = path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx');
    if (fs.existsSync(npxCache)) {
      const entries = fs.readdirSync(npxCache, { withFileTypes: true }).filter(entry => entry.isDirectory());
      for (const entry of entries) {
        const candidate = path.join(npxCache, entry.name, 'node_modules', 'playwright');
        if (fs.existsSync(candidate)) {
          return require(candidate);
        }
      }
    }
    throw new Error('Playwright package could not be resolved from node_modules or npm-cache/_npx.');
  }
}

function resolveChromiumExecutable() {
  const msPlaywright = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  const preferred = path.join(
    msPlaywright,
    'chromium_headless_shell-1243',
    'chrome-headless-shell-win64',
    'chrome-headless-shell.exe',
  );
  if (fs.existsSync(preferred)) return preferred;
  if (fs.existsSync(msPlaywright)) {
    const dirs = fs
      .readdirSync(msPlaywright, { withFileTypes: true })
      .filter(entry => entry.isDirectory() && entry.name.startsWith('chromium_headless_shell-'))
      .map(entry => entry.name)
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidate = path.join(msPlaywright, dir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return undefined;
}

function parseArgs(argv) {
  let baseUrl = process.env.N8_BASE_URL || process.env.NEXT_PUBLIC_APP_URL || 'http://127.0.0.1:3191';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--url' && argv[i + 1]) {
      baseUrl = argv[i + 1];
      i += 1;
    } else if (argv[i]?.startsWith('--url=')) {
      baseUrl = argv[i].slice('--url='.length);
    }
  }
  return { baseUrl: baseUrl.replace(/\/$/, '') };
}

function srgbChannelToLinear(srgb) {
  return srgb <= 0.03928 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(colorString) {
  const rgbMatch = colorString.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i);
  if (rgbMatch) {
    const [r, g, b] = [Number(rgbMatch[1]), Number(rgbMatch[2]), Number(rgbMatch[3])].map(value =>
      srgbChannelToLinear(value / 255),
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  const srgbMatch = colorString.match(/color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/i);
  if (srgbMatch) {
    const [r, g, b] = [Number(srgbMatch[1]), Number(srgbMatch[2]), Number(srgbMatch[3])].map(value =>
      srgbChannelToLinear(Math.min(1, Math.max(0, value))),
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  const oklchMatch = colorString.match(/oklch\(\s*([\d.]+%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?/i);
  if (oklchMatch) {
    const lRaw = oklchMatch[1];
    const L = lRaw.endsWith('%') ? parseFloat(lRaw) / 100 : Number(lRaw);
    const C = Number(oklchMatch[2]);
    const hRad = Number(oklchMatch[3]) * (Math.PI / 180);
    const a = C * Math.cos(hRad);
    const b = C * Math.sin(hRad);
    const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
    const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
    const s_ = L - 0.0894841775 * a - 1.2914855480 * b;
    const l = l_ ** 3;
    const m = m_ ** 3;
    const s = s_ ** 3;
    const r = Math.min(1, Math.max(0, 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s));
    const g = Math.min(1, Math.max(0, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s));
    const bl = Math.min(1, Math.max(0, -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  }

  return null;
}

async function setColorMode(page, mode) {
  await page.evaluate(nextMode => {
    const root = document.documentElement;
    if (nextMode === 'dark') {
      root.classList.add('dark');
      root.classList.remove('light');
      root.style.colorScheme = 'dark';
    } else {
      root.classList.remove('dark');
      root.classList.add('light');
      root.style.colorScheme = 'light';
    }
  }, mode);
}

async function assertNoHorizontalOverflow(page, routeLabel, mode, viewport) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  assert(
    metrics.scrollWidth <= metrics.innerWidth,
    `Horizontal overflow on ${routeLabel} (${mode} @ ${viewport.width}x${viewport.height}): scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
  );
}

async function assertVisibleInputsAtLeast16px(page, routeLabel, mode, viewport) {
  const smallInputs = await page.evaluate(() => {
    const elements = Array.from(document.querySelectorAll('input, select, textarea'));
    return elements
      .filter(el => {
        if (el instanceof HTMLInputElement && (el.type === 'checkbox' || el.type === 'radio' || el.type === 'hidden' || el.type === 'file')) {
          return false;
        }
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return false;
        const style = getComputedStyle(el);
        return style.display !== 'none' && style.visibility !== 'hidden';
      })
      .map(el => ({
        tag: el.tagName,
        type: el.getAttribute('type') || '',
        ariaLabel: el.getAttribute('aria-label') || '',
        fontSize: parseFloat(getComputedStyle(el).fontSize),
      }))
      .filter(item => Number.isFinite(item.fontSize) && item.fontSize < 16);
  });
  assert.equal(
    smallInputs.length,
    0,
    `Expected all visible inputs >=16px on ${routeLabel} (${mode} @ ${viewport.width}x${viewport.height}), found: ${JSON.stringify(smallInputs)}`,
  );
}

async function main() {
  const { baseUrl } = parseArgs(process.argv.slice(2));
  const { chromium } = resolvePlaywright();
  const executablePath = resolveChromiumExecutable();
  const browser = await chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    ignoreHTTPSErrors: true,
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();

  const suffix = randomUUID().slice(0, 10);
  const email = `n8-ux-${suffix}@example.com`;
  const password = `${randomUUID()}a1`;
  const businessName = `N8 UX ${suffix}`;

  try {
    const signup = await page.request.post(`${baseUrl}/api/auth/signup`, {
      data: { business_name: businessName, full_name: 'N8 UX Owner', email, password, industry: 'retail' },
      timeout: 45000,
    });
    assert.equal(signup.status(), 201, `Disposable signup failed with HTTP ${signup.status()}`);
    const { organization_id: organizationId } = await signup.json();
    assert.match(organizationId, /^[a-f0-9-]{36}$/i);

    await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForLoadState('load', { timeout: 30000 }).catch(() => {});
    await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
    await page.waitForFunction(
      () => {
        const form = document.querySelector('form');
        const submit = document.querySelector('button[type="submit"]');
        return Boolean(
          form
            && submit
            && Object.keys(form).some(key => key.startsWith('__reactProps'))
            && Object.keys(submit).some(key => key.startsWith('__reactProps')),
        );
      },
      undefined,
      { timeout: 30000 },
    );
    await page.getByRole('textbox', { name: 'Email Address' }).fill(email);
    await page.locator('input[type=password]').fill(password);
    const signInBtn = page.getByRole('button', { name: 'Sign In', exact: true });
    await signInBtn.waitFor({ state: 'visible', timeout: 15000 });
    await signInBtn.click();
    assert.equal(new URL(page.url()).search, '', 'Sign In click must not trigger a pre-hydration GET query string');
    await page.waitForFunction(
      () => location.pathname === '/dashboard' || /(?:^|;\s*)sb-[^=;]+-auth-token(?:\.\d+)?=/.test(document.cookie),
      undefined,
      { timeout: 45000 },
    );
    assert.equal(new URL(page.url()).search, '', 'Post-login URL must not contain query credentials');
    if (new URL(page.url()).pathname !== '/dashboard') {
      await page.goto(`${baseUrl}/dashboard`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    }

    const viewports = [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
      { width: 1440, height: 900 },
    ];
    const routes = ['/dashboard', '/inventory', '/purchase-orders', '/pos', '/assistant', '/assistant#inventory'];
    const modes = ['light', 'dark'];

    for (const mode of modes) {
      for (const viewport of viewports) {
        await page.setViewportSize(viewport);
        for (const route of routes) {
          await page.goto(`${baseUrl}${route}`, { waitUntil: 'domcontentloaded', timeout: 60000 });
          await page.getByRole('button', { name: 'Settings', exact: true }).waitFor({ state: 'visible', timeout: 30000 });
          await setColorMode(page, mode);
          await page.waitForTimeout(150);
          await assertNoHorizontalOverflow(page, route, mode, viewport);

          const headerTrigger = page.locator('[data-assistant-header-trigger]');
          const floatingTrigger = page.locator('button[aria-label*="Trackasuwa assistant"]:not([data-assistant-header-trigger])');

          if (route.startsWith('/assistant')) {
            assert.equal(await headerTrigger.count(), 0, `Docked trigger must be absent on ${route}`);
            assert.equal(await floatingTrigger.count(), 0, `Floating trigger must be absent on ${route}`);
            if (viewport.width < 768) {
              await assertVisibleInputsAtLeast16px(page, route, mode, viewport);
            }
          } else if (route === '/pos') {
            assert.equal(await headerTrigger.count(), 0, `Docked trigger must be absent on ${route}`);
            if (viewport.width < 1024) {
              assert.equal(await floatingTrigger.isVisible(), false, `Floating trigger must be hidden on ${route} at ${viewport.width}px`);
            } else {
              assert.equal(await floatingTrigger.isVisible(), true, `Floating trigger must be visible on ${route} at ${viewport.width}px`);
              const floatBox = await floatingTrigger.boundingBox();
              assert(floatBox && floatBox.width >= 44 && floatBox.height >= 44, `Floating trigger <44x44 on ${route} at ${viewport.width}px: ${JSON.stringify(floatBox)}`);
            }
            if (viewport.width < 768) {
              await assertVisibleInputsAtLeast16px(page, route, mode, viewport);
            }
          } else {
            if (viewport.width < 1024) {
              assert.equal(await headerTrigger.isVisible(), true, `Docked trigger must be visible on ${route} at ${viewport.width}px`);
              const box = await headerTrigger.boundingBox();
              assert(box && box.width >= 44 && box.height >= 44, `Docked trigger <44x44 on ${route} at ${viewport.width}px: ${JSON.stringify(box)}`);
              assert.equal(await floatingTrigger.isVisible(), false, `Floating trigger must be hidden on ${route} at ${viewport.width}px`);
              await headerTrigger.click();
              const dialog = page.getByRole('dialog', { name: 'Trackasuwa assistant' });
              await dialog.waitFor({ state: 'visible', timeout: 5000 });
              const dialogBox = await dialog.boundingBox();
              assert(dialogBox && dialogBox.height > 120 && dialogBox.y + dialogBox.height <= viewport.height, `Assistant dialog clipped on ${route} at ${viewport.width}px: ${JSON.stringify(dialogBox)}`);
              if (viewport.width < 768) {
                await assertVisibleInputsAtLeast16px(page, `${route} (panel)`, mode, viewport);
              }
              await page.keyboard.press('Escape');
              await dialog.waitFor({ state: 'hidden', timeout: 5000 });
            } else {
              assert.equal(await headerTrigger.isVisible(), false, `Docked trigger must be hidden on ${route} at ${viewport.width}px`);
              assert.equal(await floatingTrigger.isVisible(), true, `Floating trigger must be visible on ${route} at ${viewport.width}px`);
              const floatBox = await floatingTrigger.boundingBox();
              assert(floatBox && floatBox.width >= 44 && floatBox.height >= 44, `Floating trigger <44x44 on ${route} at ${viewport.width}px: ${JSON.stringify(floatBox)}`);
            }
          }
        }
      }
    }

    // Check dark-mode .primary and .offline computed colors on /assistant#inventory
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${baseUrl}/assistant#inventory`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.getByRole('button', { name: 'Settings', exact: true }).waitFor({ state: 'visible', timeout: 30000 });
    await setColorMode(page, 'dark');
    await context.setOffline(true);
    const offlineBanner = page.locator('[role="status"]').filter({ hasText: 'You’re offline' }).first();
    await offlineBanner.waitFor({ state: 'visible', timeout: 10000 });
    const darkColors = await page.evaluate(() => {
      const toRgbString = cssColor => {
        if (!cssColor) return null;
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d');
        if (!ctx) return cssColor;
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = cssColor;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        return `rgb(${r}, ${g}, ${b})`;
      };
      const offline = Array.from(document.querySelectorAll('[role="status"]')).find(el => el.textContent?.includes('You’re offline'));
      const primaryBtn = Array.from(document.querySelectorAll('button')).find(btn => btn.textContent?.includes('Prepare stock draft'));
      const offlineBgRaw = offline ? getComputedStyle(offline).backgroundColor : null;
      const offlineColorRaw = offline ? getComputedStyle(offline).color : null;
      const primaryBgRaw = primaryBtn ? getComputedStyle(primaryBtn).backgroundColor : null;
      return {
        offlineBg: toRgbString(offlineBgRaw),
        offlineColor: toRgbString(offlineColorRaw),
        primaryBg: toRgbString(primaryBgRaw),
        offlineBgRaw,
        offlineColorRaw,
      };
    });
    assert.notEqual(darkColors.offlineBg, 'rgb(255, 247, 231)', '.offline must not stay hardcoded #fff7e7 in dark mode');
    assert.notEqual(darkColors.offlineColor, 'rgb(113, 74, 19)', '.offline ink must not stay hardcoded #714a13 in dark mode');
    assert.notEqual(darkColors.primaryBg, 'rgb(21, 88, 214)', '.primary must not stay hardcoded #1558d6 in dark mode');
    const offlineLum = darkColors.offlineBg ? relativeLuminance(darkColors.offlineBg) : null;
    assert(offlineLum !== null && offlineLum < 0.25, `Expected dark-mode .offline surface luminance <0.25, got ${offlineLum} (${darkColors.offlineBg} / ${darkColors.offlineBgRaw})`);
    const offlineInkLum = darkColors.offlineColor ? relativeLuminance(darkColors.offlineColor) : null;
    assert(offlineInkLum !== null && offlineInkLum > 0.45, `Expected dark-mode .offline ink luminance >0.45, got ${offlineInkLum} (${darkColors.offlineColor} / ${darkColors.offlineColorRaw})`);
    await context.setOffline(false);

    // Prepare a stock draft unconditionally to verify .itemSelection >=44x44, StockReceivingReview 16px inputs, and UX-9 sign-out warning & cleanup
    await offlineBanner.waitFor({ state: 'hidden', timeout: 10000 });
    const stockFileInput = page.getByLabel('Stock source file');
    await stockFileInput.waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForFunction(
      () => {
        const fs = document.querySelector('#inventory fieldset');
        return fs instanceof HTMLFieldSetElement && !fs.disabled;
      },
      undefined,
      { timeout: 20000 },
    ).catch(async err => {
      const alerts = await page.locator('[role="alert"]').allTextContents();
      throw new Error(`#inventory fieldset stayed disabled after reconnect (${err.message}); alerts=${JSON.stringify(alerts)}`);
    });

    await stockFileInput.setInputFiles({
      name: 'n8-sample.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('name,sku,opening_stock,cost_price,selling_price\nN8 Rice,N8-RICE,4,100,150'),
    });
    const prepareBtn = page.getByRole('button', { name: 'Prepare stock draft' });
    await prepareBtn.waitFor({ state: 'visible', timeout: 15000 });
    await page.waitForFunction(
      () => {
        const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Prepare stock draft'));
        return btn instanceof HTMLButtonElement && !btn.disabled;
      },
      undefined,
      { timeout: 15000 },
    );
    assert.equal(await prepareBtn.isEnabled(), true, 'Prepare stock draft must be enabled unconditionally');
    await prepareBtn.click();

    const checkboxCell = page.locator('label').filter({ hasText: 'Include this row' }).first();
    await checkboxCell.waitFor({ state: 'visible', timeout: 30000 });
    const box = await checkboxCell.boundingBox();
    assert(box && box.width >= 44 && box.height >= 44, `Expected .itemSelection >=44x44px, got ${JSON.stringify(box)}`);
    await assertVisibleInputsAtLeast16px(page, '/assistant#inventory (StockReceivingReview)', 'dark', { width: 390, height: 844 });

    // Create a real unsynced draft edit offline so onBlur persists dirty=true in IndexedDB cleanly
    await context.setOffline(true);
    const qtyInput = page.getByLabel(/Quantity physically received/).first();
    await qtyInput.fill('9');
    await qtyInput.press('Tab');
    await page.getByText('Corrections saved on this device; not yet saved to your account.', { exact: true }).waitFor({ state: 'visible', timeout: 10000 });
    await context.setOffline(false);

    // Seed AI pointers & verify read-only that IndexedDB app_meta contains the real dirty draft
    const { hasDirty: hasDirtyDraft, uiPrefs: uiPrefsBeforeSignOut } = await page.evaluate(async org => {
      window.localStorage.setItem('trackasuwa.ai.stockJob', 'n8-job');
      window.localStorage.setItem(`trackasuwa.ai.price-operation:${org}:owner:n8-job:0`, '00000000-0000-4000-8000-000000000001');
      window.localStorage.setItem('theme', 'dark');
      const uiPrefs = window.localStorage.getItem('TracKasuwa-ui');
      const ns = window.localStorage.getItem('TracKasuwa-offline-namespace') || 'default';
      const db = await new Promise((resolve, reject) => {
        const req = indexedDB.open(`TracKasuwa-offline-${ns}`);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        const tx = db.transaction('app_meta', 'readonly');
        const all = await new Promise((resolve, reject) => {
          const req = tx.objectStore('app_meta').getAll();
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const hasDirty = all.some(rec => typeof rec?.id === 'string'
          && rec.id.startsWith(`ai-stock-review:${encodeURIComponent(org)}:`)
          && rec.draft?.dirty === true);
        return { hasDirty, uiPrefs };
      } finally {
        db.close();
      }
    }, organizationId);
    assert.equal(hasDirtyDraft, true, 'Expected real UI edit to persist dirty=true draft in IndexedDB app_meta');

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('menuitem', { name: /Sign out/i }).click();
    const signOutDialog = page.getByRole('dialog', { name: 'Unsaved stock review edits on this device' });
    await signOutDialog.waitFor({ state: 'visible', timeout: 10000 });
    await signOutDialog.getByRole('button', { name: 'Stay signed in' }).click();
    await signOutDialog.waitFor({ state: 'hidden', timeout: 5000 });
    assert.equal(new URL(page.url()).pathname, '/assistant', 'Canceling sign-out must keep user on /assistant');
    assert.equal(
      await page.evaluate(() => window.localStorage.getItem('trackasuwa.ai.stockJob')),
      'n8-job',
      'Canceling sign-out must keep trackasuwa.ai.stockJob intact',
    );
    assert.equal(
      await page.evaluate(org => window.localStorage.getItem(`trackasuwa.ai.price-operation:${org}:owner:n8-job:0`), organizationId),
      '00000000-0000-4000-8000-000000000001',
      'Canceling sign-out must keep trackasuwa.ai.price-operation:* intact',
    );

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await page.getByRole('menuitem', { name: /Sign out/i }).click();
    await signOutDialog.waitFor({ state: 'visible', timeout: 10000 });
    await signOutDialog.getByRole('button', { name: 'Sign out anyway' }).click();
    await page.waitForURL('**/login', { timeout: 25000 });
    const remainingStorage = await page.evaluate(org => ({
      stockJob: window.localStorage.getItem('trackasuwa.ai.stockJob'),
      priceOp: window.localStorage.getItem(`trackasuwa.ai.price-operation:${org}:owner:n8-job:0`),
      anyAiKeys: Object.keys(window.localStorage).filter(k => k.startsWith('trackasuwa.ai.')),
      theme: window.localStorage.getItem('theme'),
      uiPrefs: window.localStorage.getItem('TracKasuwa-ui'),
    }), organizationId);
    assert.equal(remainingStorage.stockJob, null, 'trackasuwa.ai.stockJob must be cleared on explicit sign-out');
    assert.equal(remainingStorage.priceOp, null, 'trackasuwa.ai.price-operation:* must be cleared on explicit sign-out');
    assert.deepEqual(remainingStorage.anyAiKeys, [], 'All trackasuwa.ai.* keys must be cleared on explicit sign-out');
    assert.equal(remainingStorage.theme, 'dark', 'Unrelated theme preference must be preserved');
    assert.equal(remainingStorage.uiPrefs, uiPrefsBeforeSignOut, 'Unrelated UI preferences must be preserved');

    console.log('PASS: Playwright N8 light/dark responsive UX-1..UX-4 & UX-9 checks passed across 390x844, 768x1024, 1440x900.');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
    await browser.close();
  }
}

main().catch(error => {
  console.error(String(error?.message || error));
  process.exitCode = 1;
});
