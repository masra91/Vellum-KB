import fs from 'node:fs';
import path from 'node:path';
import { expect } from '@playwright/test';
import { assertViewerLayout, dropFile, launchChromium, scan, spec, withLocalServer, withPreviewServer } from './browser.mjs';

const OUT_DIR =
  process.env.VELLUM_SHOTS_DIR ||
  '/Users/masonallen/.clubhouse/scratch/durable_1796088463808_4dr4jw/vellum-viewer-shots';
const EXTERNAL_URL = process.env.VELLUM_BASE_URL || '';

async function captureViews(baseUrl, live, seedLocal = false) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const consoleErrors = [];
  const pageErrors = [];
  let browser;

  try {
    browser = await launchChromium();
    const context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);

    // Never write on VELLUM_BASE_URL. Only seed the disposable --live instance.
    if (seedLocal) {
      for (const { name, mimeType, buffer, title } of [scan, spec]) {
        const response = await context.request.post(baseUrl + '/api/spaces/personal-lab/files', {
          multipart: { file: { name, mimeType, buffer }, title, sensitivity: 'internal',
            why: 'Preserve the berth survey and interface specification.', autoEnqueue: String(name === scan.name) },
        });
        await expect(response).toBeOK();
      }
    }

    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        consoleErrors.push(msg.text());
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(err.message);
    });

    async function capture(filename, label) {
      await assertViewerLayout(page, label);
      const outPath = path.join(OUT_DIR, filename);
      await page.screenshot({ path: outPath, fullPage: false });
      console.log(`Captured ${filename}`);
    }

    const nav = page.locator('.sidebar__nav');

    // 01: Overview Light
    await page.goto(`${baseUrl}/#overview`, { waitUntil: 'networkidle' });
    await page.waitForSelector('.kpi-grid');
    if (live) await page.getByText('Live MCP Server', { exact: true }).waitFor();
    await capture('01-overview-light.png', 'Overview Light');

    // 02: Knowledge Graph Light
    await nav.getByRole('button', { name: 'Knowledge Graph' }).click();
    await page.waitForSelector('.graph-svg');
    await capture('02-graph-light.png', 'Graph Light');

    // 03: Knowledge Graph with Entity Inspector open
    const targetNode = page.locator('[data-graph-node="true"]').filter({
      hasText: live ? 'Kestrel' : 'Cascadia Shore Charger',
    });
    if ((await targetNode.count()) > 0) {
      await targetNode.first().locator('circle').last().click();
    } else {
      await page.locator('[data-graph-node="true"]').first().click();
    }
    await page.mouse.move(0, 0);
    await page.waitForSelector('.graph-inspector .quote-card');
    await capture('03-graph-inspector-light.png', 'Graph Inspector Light');

    // 04: Instant ⌘K Search Command Palette
    await page.getByRole('button', { name: /Open instant search command palette/i }).click();
    await page.waitForSelector('.palette-panel');
    await page.locator('.palette-input').fill(live ? 'ferry' : 'Cascadia');
    await page.locator('.palette-item').first().waitFor();
    await capture('04-search-palette-light.png', 'Search Palette Light');
    await page.keyboard.press('Escape');
    await page.locator('.palette-panel').waitFor({ state: 'detached' });

    // 05: Sources Light (with Reader Drawer closed so grid shines)
    await nav.getByRole('button', { name: 'Sources' }).click();
    await page.waitForSelector('.sources-grid');
    const photo = page.locator('.source-card').filter({ has: page.locator('[data-extraction="needs_ocr"]'), hasText: 'PNG' }).first();
    await expect(photo).toBeInViewport();
    await expect(page.locator('.source-card [data-extraction="ready"]').first()).toBeInViewport();
    await expect(page.locator('.source-card [data-extraction="ready"]').first()).toContainText('Text extracted');
    await page.mouse.move(0, 0);
    await capture('05-sources-light.png', 'Sources Light');

    // 14–15: Capture the selected draft without submitting it, then inspect the original.
    await page.locator('main').getByRole('button', { name: 'Add Source' }).click();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('tab', { name: 'Upload File' }).click();
    await dropFile(page, spec, true);
    await expect(dialog.getByLabel('Title (optional)')).toHaveValue(spec.name);
    await dialog.getByLabel('Sensitivity ceiling').selectOption('internal');
    await dialog.getByLabel(/Audit rationale/).fill('Record the shore interface and acceptance procedure for berth 04.');
    await dialog.getByLabel(/Audit rationale/).blur();
    await page.mouse.move(0, 0);
    await capture('14-upload-file-modal-light.png', 'Selected file and upload controls');
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();

    await photo.click();
    await page.mouse.move(0, 0);
    await expect(dialog.locator('[data-extraction="needs_ocr"]')).toContainText('Pending OCR');
    await expect(dialog.getByRole('link', { name: 'Download original' })).toBeVisible();
    const image = dialog.getByRole('img');
    await expect(image).toBeVisible();
    await image.evaluate((el) => el.decode());
    await capture('15-source-file-preview-light.png', 'Inline image and original download');
    await page.keyboard.press('Escape');
    await expect(photo).toBeFocused();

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
    await page.locator('html[data-theme=dark]').waitFor();

    // 11: Overview Dark
    await nav.getByRole('button', { name: 'Overview' }).click();
    await page.waitForSelector('.kpi-grid');
    await capture('11-overview-dark.png', 'Overview Dark');

    // 12: Knowledge Graph Dark (with inspector closed for wide vista)
    await nav.getByRole('button', { name: 'Knowledge Graph' }).click();
    await page.waitForSelector('.graph-svg');
    await page.locator('.graph-inspector').waitFor({ state: 'detached' });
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

    await mobilePage.goto(`${baseUrl}/#overview`, { waitUntil: 'networkidle' });
    await mobilePage.waitForSelector('.kpi-grid');
    await assertViewerLayout(mobilePage, 'Mobile Overview Light (390x844)');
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

    console.log('ALL 15 SCREENSHOTS CAPTURED WITH ZERO ERRORS, ZERO OVERFLOW, AND ZERO LEFT-BORDER STRIPES!');
  } finally {
    if (browser) await browser.close();
  }
}

async function main() {
  if (process.argv.includes('--live')) return withLocalServer((url) => captureViews(url, true, true));
  if (EXTERNAL_URL) return captureViews(EXTERNAL_URL, true);

  return withPreviewServer((url) => captureViews(url, false));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
