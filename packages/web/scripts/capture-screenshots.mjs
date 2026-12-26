import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(SCRIPT_DIR, '..');
const OUT_DIR =
  process.env.VELLUM_SHOTS_DIR ||
  '/Users/masonallen/.clubhouse/scratch/durable_1796088463808_4dr4jw/vellum-viewer-shots';
const PORT = Number(process.env.VELLUM_PREVIEW_PORT || 4178);
const EXTERNAL_URL = process.env.VELLUM_BASE_URL || '';
const BASE_URL = EXTERNAL_URL || `http://127.0.0.1:${PORT}`;

function findFallbackChromiumExecutable() {
  const cacheDir = path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright');
  if (!fs.existsSync(cacheDir)) return undefined;
  const candidates = fs
    .readdirSync(cacheDir)
    .filter((d) => d.startsWith('chromium-'))
    .sort()
    .reverse();
  for (const dir of candidates) {
    const possible = [
      path.join(cacheDir, dir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      path.join(cacheDir, dir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
      path.join(cacheDir, dir, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ];
    for (const p of possible) {
      if (fs.existsSync(p)) return p;
    }
  }
  return undefined;
}

async function waitForServer(url, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Preview server did not start at ${url} within ${timeoutMs}ms`);
}

async function assertNoOverflow(page, label) {
  const metrics = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  if (metrics.scrollWidth > metrics.innerWidth + 1) {
    throw new Error(
      `Horizontal overflow on ${label}: scrollWidth=${metrics.scrollWidth} > innerWidth=${metrics.innerWidth}`,
    );
  }
}

async function assertNoLeftBorderAccentStripes(page, label) {
  const offenders = await page.evaluate(() => {
    const found = [];
    const els = document.querySelectorAll('*');
    for (const el of els) {
      const style = window.getComputedStyle(el);
      const blw = parseFloat(style.borderLeftWidth || '0');
      const bls = style.borderLeftStyle;
      if (blw >= 2 && bls !== 'none' && bls !== 'hidden') {
        // Ignore elements that have identical uniform border on all 4 sides (e.g. a 2px full-border button or pill)
        const btw = parseFloat(style.borderTopWidth || '0');
        const brw = parseFloat(style.borderRightWidth || '0');
        const bbw = parseFloat(style.borderBottomWidth || '0');
        const uniform = Math.abs(blw - btw) < 0.2 && Math.abs(blw - brw) < 0.2 && Math.abs(blw - bbw) < 0.2;
        if (!uniform) {
          found.push({
            tag: el.tagName,
            cls: el.className?.toString?.() ?? '',
            borderLeft: `${style.borderLeftWidth} ${style.borderLeftStyle} ${style.borderLeftColor}`,
          });
        }
      }
    }
    return found;
  });
  if (offenders.length > 0) {
    throw new Error(`Left-border accent stripe detected on ${label}: ${JSON.stringify(offenders)}`);
  }
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const server = EXTERNAL_URL
    ? null
    : spawn(
        'npx',
        ['vite', 'preview', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort'],
        { cwd: WEB_DIR, stdio: ['ignore', 'pipe', 'pipe'] },
      );

  const consoleErrors = [];
  const pageErrors = [];
  let browser;

  try {
    await waitForServer(BASE_URL);

    try {
      browser = await chromium.launch({ headless: true });
    } catch {
      const executablePath = findFallbackChromiumExecutable();
      if (!executablePath) throw new Error('No Chromium executable available in ms-playwright cache.');
      browser = await chromium.launch({ headless: true, executablePath });
    }

    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    async function capture(filename, label) {
      await page.waitForTimeout(420);
      await assertNoOverflow(page, label);
      await assertNoLeftBorderAccentStripes(page, label);
      const outPath = path.join(OUT_DIR, filename);
      await page.screenshot({ path: outPath, fullPage: false });
      console.log(`Captured ${filename}`);
    }

    const nav = page.locator('.sidebar__nav');

    // 01: Overview Light
    await page.goto(`${BASE_URL}/#overview`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.kpi-grid');
    await capture('01-overview-light.png', 'Overview Light');

    // 02: Knowledge Graph Light
    await nav.getByRole('button', { name: 'Knowledge Graph' }).click();
    await page.waitForSelector('.graph-svg');
    await capture('02-graph-light.png', 'Graph Light');

    // 03: Knowledge Graph with Entity Inspector open
    const targetNode = page.locator('[data-graph-node="true"]').filter({ hasText: 'Cascadia Shore Charger' });
    if ((await targetNode.count()) > 0) {
      await targetNode.first().click();
    } else {
      await page.locator('[data-graph-node="true"]').first().click();
    }
    await page.waitForSelector('.graph-inspector');
    await capture('03-graph-inspector-light.png', 'Graph Inspector Light');

    // 04: Instant ⌘K Search Command Palette
    await page.getByRole('button', { name: /Open instant search command palette/i }).click();
    await page.waitForSelector('.palette-panel');
    await page.locator('.palette-input').fill(EXTERNAL_URL ? 'ferry' : 'Cascadia');
    await page.waitForTimeout(200);
    await capture('04-search-palette-light.png', 'Search Palette Light');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);

    // 05: Sources Light (with Reader Drawer closed so grid shines)
    await nav.getByRole('button', { name: 'Sources' }).click();
    await page.waitForSelector('.sources-grid');
    await capture('05-sources-light.png', 'Sources Light');

    // 06: Claims — Disputed / Contradictions tab
    await nav.getByRole('button', { name: 'Entities & Claims' }).click();
    await page.waitForSelector('.segmented');
    await page.getByRole('tab', { name: /Disputed \/ Contradictions/i }).click();
    await page.waitForSelector('.contradiction-pair');
    await capture('06-claims-disputed-light.png', 'Claims Disputed Light');

    // 07: Reviews Light
    await nav.getByRole('button', { name: /Review Queue/i }).click();
    await page.waitForSelector('.review-card');
    await capture('07-reviews-light.png', 'Reviews Light');

    // 08: Work Queue Monitor Light
    await nav.getByRole('button', { name: /Work Queue/i }).click();
    await page.waitForSelector('.queue-kpi-grid');
    await capture('08-queue-monitor-light.png', 'Queue Monitor Light');

    // 09: Audit Explorer Light
    await nav.getByRole('button', { name: 'Audit Explorer' }).click();
    await page.waitForSelector('.audit-verify-grid');
    await capture('09-audit-explorer-light.png', 'Audit Explorer Light');

    // 10: Sign-In & MCP Tokens Light
    await page.locator('.sidebar__footer').getByRole('button', { name: /Sign-In & MCP Tokens/i }).click();
    await page.waitForSelector('.signin-grid');
    await capture('10-signin-light.png', 'Sign-In Light');

    // Toggle to Night-Study Dark Theme
    await page.getByRole('button', { name: /Switch to night-study dark theme/i }).click();
    await page.waitForTimeout(200);

    // 11: Overview Dark
    await nav.getByRole('button', { name: 'Overview' }).click();
    await page.waitForSelector('.kpi-grid');
    await capture('11-overview-dark.png', 'Overview Dark');

    // 12: Knowledge Graph Dark (with inspector closed for wide vista)
    await nav.getByRole('button', { name: 'Knowledge Graph' }).click();
    await page.waitForSelector('.graph-svg');
    const closeInspectorBtn = page.getByRole('button', { name: 'Close entity inspector' });
    await closeInspectorBtn.waitFor({ state: 'visible', timeout: 1500 }).catch(() => {});
    if (await closeInspectorBtn.isVisible()) {
      await closeInspectorBtn.click();
    }
    await page.locator('.graph-inspector').waitFor({ state: 'detached', timeout: 5000 });
    await page.waitForTimeout(420);
    const inspectorCount = await page.locator('.graph-inspector').count();
    if (inspectorCount !== 0) {
      throw new Error(`Expected .graph-inspector count to be 0 before shot 12, got ${inspectorCount}`);
    }
    await capture('12-graph-dark.png', 'Graph Dark');

    // 13: Mobile Overview Light (390x844)
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
    });
    const mobilePage = await mobileCtx.newPage();
    mobilePage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`[mobile] ${msg.text()}`);
    });
    mobilePage.on('pageerror', (err) => {
      pageErrors.push(`[mobile] ${err.message}`);
    });

    await mobilePage.goto(`${BASE_URL}/#overview`, { waitUntil: 'networkidle' });
    await mobilePage.waitForSelector('.kpi-grid');
    await mobilePage.waitForTimeout(420);
    await assertNoOverflow(mobilePage, 'Mobile Overview Light (390x844)');
    await assertNoLeftBorderAccentStripes(mobilePage, 'Mobile Overview Light');
    await mobilePage.screenshot({
      path: path.join(OUT_DIR, '13-mobile-overview-light.png'),
      fullPage: false,
    });
    console.log('Captured 13-mobile-overview-light.png');

    await mobileCtx.close();
    await context.close();

    if (consoleErrors.length > 0) {
      throw new Error(`Console errors detected:\n${consoleErrors.join('\n')}`);
    }
    if (pageErrors.length > 0) {
      throw new Error(`Uncaught page errors detected:\n${pageErrors.join('\n')}`);
    }

    console.log('ALL 13 SCREENSHOTS CAPTURED WITH ZERO ERRORS, ZERO OVERFLOW, AND ZERO LEFT-BORDER STRIPES!');
  } finally {
    if (browser) await browser.close();
    if (server) server.kill('SIGTERM');
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
