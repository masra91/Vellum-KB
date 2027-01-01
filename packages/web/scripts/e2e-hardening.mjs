// From the repo root, build core, mcp-server and web, then run:
// node packages/web/scripts/e2e-hardening.mjs
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { clipLine } from '@vellum/core';
import { assertViewerLayout, launchChromium, withLocalServer, withPreviewServer } from './browser.mjs';
import { fileJourney, fileLayouts } from './file-journey.mjs';

const desktop = { width: 1440, height: 900 };
const personal = '/api/spaces/personal-lab';
const sourcePath = personal + '/sources';
const button = (root, name) => root.getByRole('button', { name, exact: typeof name === 'string' });
const nav = (page, name) => button(page.locator('.sidebar__nav'), name);
const reviewBadge = (page) => nav(page, /Reviews/).locator('.nav-badge');

async function submit(page, locator, path, status, why) {
  const [response] = await Promise.all([
    page.waitForResponse((r) => new URL(r.url()).pathname === path && r.request().method() === 'POST'),
    locator.click(),
  ]);
  assert.equal(response.status(), status, path);
  assert.equal(response.request().postDataJSON().why, why);
  return response.json();
}

async function checkAudit(page, action, why) {
  await nav(page, 'Audit log').click();
  const row = page.locator('.audit-row').filter({ hasText: why });
  await expect(row).toHaveCount(1);
  await expect(row.getByText(action, { exact: true })).toBeVisible();
  assert.equal(await row.locator('.audit-row__why').evaluate((el) => el.lastChild.textContent), why);
  await page.getByLabel('Filter by audit action').selectOption(action);
  await page.getByLabel('Search audit trail text').fill(why);
  await expect(page.locator('.audit-row')).toHaveCount(1);
  await expect(row).toBeVisible();
}

async function checkLocalFonts(page) {
  const fonts = await page.evaluate(async () => {
    const requests = [];
    for (const family of ['Inter', 'Spectral', 'IBM Plex Mono']) {
      for (const weight of [400, 500, 600]) requests.push(`${weight} 14px "${family}"`);
    }
    requests.push('italic 400 14px "Spectral"');
    for (const face of requests) {
      const faces = await document.fonts.load(face, 'AŁ');
      if (faces.length !== 2 || faces.some((f) => f.status !== 'loaded')) {
        throw new Error('Missing Latin or Latin Extended font: ' + face);
      }
    }
    return performance.getEntriesByType('resource')
      .filter((r) => r.initiatorType === 'css' && /\.woff/.test(r.name))
      .map((r) => r.name);
  });
  assert.equal(new Set(fonts).size, 20);
  for (const font of fonts) {
    assert.equal(new URL(font).origin, new URL(page.url()).origin);
    assert.match(font, /-latin(?:-ext)?-.*\.woff2$/);
  }
  console.log('PASS 20 local WOFF2 faces, Latin and Latin Extended at all requested weights');
}

async function knowledgeJourney(page) {
  await page.keyboard.press('Meta+k');
  const palette = page.getByRole('dialog', { name: 'Quick search' });
  const query = palette.getByRole('combobox');
  await expect(query).toBeFocused();
  await query.fill('ferry');
  const project = 'Marrow Bay Ferry Electrification';
  const hit = palette.getByRole('option', { name: /Marrow Bay Ferry Electrification Project/ });
  await expect(hit).toContainText('Project');
  await button(palette, 'Entities').click();
  await expect(palette.getByRole('option')).toHaveCount(2);
  await hit.click();
  await expect(palette).toBeHidden();
  await expect(nav(page, 'Knowledge Graph')).toHaveAttribute('aria-current', 'page');

  const inspector = page.locator('.graph-inspector');
  await expect(inspector.locator('h2')).toHaveText(project);
  const quote = inspector.locator('.quote-card').first();
  await expect(quote).toContainText('Exact quote');
  await expect(quote.locator('.quote-card__text')).toHaveText('“A second round trip is deferred until the January load survey.”');
  await button(inspector, /Kestrel.*Hop/).click();
  await expect(inspector.locator('h2')).toHaveText('Kestrel');
  await expect(page).toHaveURL(/#graph\?entity=kestrel$/);
  const cited = 'The Kestrel covered 4.8 nautical miles from Glass Pier to Tern Island.';
  const citation = inspector.locator('.quote-card').filter({ hasText: cited }).getByRole('button');
  await citation.click();
  const drawer = page.getByRole('dialog');
  await expect(drawer.locator('.untrusted-frame__banner')).toContainText('Read-only original');
  await expect(drawer.locator('.untrusted-frame__banner')).toContainText('Source text is never run as instructions.');
  await expect(drawer.locator('.untrusted-frame__body')).toContainText(cited);
  await assertViewerLayout(page, 'source reader');
  await page.keyboard.press('Escape');
  await expect(citation).toBeFocused();
  await button(inspector, 'Close entity inspector').click();
  await expect(page).toHaveURL(/#graph$/);
  console.log('PASS ⌘K → ferry entity → quote → Kestrel → fenced source and focus return');
}

async function reviewJourney(page) {
  await nav(page, /Reviews/).click();
  const count = Number(await reviewBadge(page).textContent());
  assert.ok(count > 1);
  const review = page.locator('.review-card').filter({ hasText: 'merge-lantern' });
  await expect(review).toBeVisible();
  await expect(page.locator('.review-card [aria-pressed="true"]')).toHaveCount(0);
  await expect(review.locator('textarea')).toBeHidden();
  const result = await submit(page, button(review, /Keep separate records/), personal + '/reviews/merge-lantern/resolve', 200);
  assert.equal(result.review.resolution.optionId, 'separate');
  assert.equal(result.review.resolution.why, undefined);
  await expect(reviewBadge(page)).toHaveText(String(count - 1));
  await expect(review).toHaveCount(0);
  await page.getByRole('tab', { name: /Resolved/ }).click();
  await expect(review).toBeVisible();
  const { label } = result.review.options.find((option) => option.id === 'separate');
  await checkAudit(page, 'review.resolve', clipLine(`Chose "${clipLine(label, 80)}": ${result.review.question}`));
  // Lookups stay out of the way until asked for.
  await button(page, 'Clear filters').click();
  const tab = (name) => page.getByRole('tab', { name, exact: true });
  await expect(tab('Changes')).toHaveAttribute('aria-selected', 'true');
  await page.getByLabel('Filter by audit action').selectOption('kb.search');
  await expect(tab('Show reads')).toHaveAttribute('aria-selected', 'true');
  await tab('Changes').click();
  await expect(page.getByLabel('Filter by audit action')).toHaveValue('all');
  await expect(page.locator('.audit-row').filter({ hasText: result.review.question })).not.toHaveCount(0);
  console.log('PASS one-click decision without a reason or a preselected option, badge decrement and exact review.resolve audit');
}

async function sourceJourney(page, url) {
  await nav(page, 'Sources').click();
  await button(page.locator('.topbar'), 'Add Source').click();
  const modal = page.getByRole('dialog');
  const title = 'Pier log · Łódź calibration';
  const why = 'Record the pier calibration before the next crossing.';
  const fields = {
    'src-title': title,
    'src-origin': 'pier/calibration.md',
    'src-content': 'Reference gauge reading on the morning watch.\nCompare on Friday.',
    'src-why': why,
  };
  await expect(modal.locator('#src-origin')).toBeHidden();
  await modal.getByText('More details').click();
  for (const [id, value] of Object.entries(fields)) await modal.locator('#' + id).fill(value);
  await modal.getByLabel('Source kind').selectOption('document');
  const save = button(modal, 'Save source');
  const deny = (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 403, json: { error: 'Draft permission denied' } })
    : route.continue();
  await page.route(url + sourcePath, deny);
  try {
    await submit(page, save, sourcePath, 403, why);
    await expect(modal.getByRole('alert')).toHaveText('HTTP 403: Draft permission denied');
    await expect(page.locator('.toast')).toContainText('Failed to save source');
    await expect(page.getByText(/Saved source/)).toHaveCount(0);
    await expect(page.locator('.source-card').filter({ hasText: title })).toHaveCount(0);
    for (const [id, value] of Object.entries(fields)) await expect(modal.locator('#' + id)).toHaveValue(value);
    await expect(modal.getByLabel('Source kind')).toHaveValue('document');
  } finally {
    await page.unroute(url + sourcePath, deny);
  }
  const saved = await submit(page, save, sourcePath, 201, why);
  assert.equal(saved.source.title, title);
  await expect(modal).toBeHidden();
  await expect(page.locator('.source-card').filter({ hasText: title })).toHaveCount(1);
  await checkAudit(page, 'kb.source.add', why);
  // A quick note is paste and save: no title, no further fields.
  await nav(page, 'Sources').click();
  await button(page.locator('.topbar'), 'Add Source').click();
  await expect(modal.locator('#src-content')).toBeFocused();
  await expect(modal.locator('#src-kind')).toBeHidden();
  await page.keyboard.insertText('## Call the harbor office\nAsk about berth 4.');
  const quick = await submit(page, save, sourcePath, 201, undefined);
  assert.equal(quick.source.title, 'Call the harbor office');
  await expect(page.locator('.source-card').filter({ hasText: 'Call the harbor office' })).toHaveCount(1);
  console.log('PASS untitled quick note, injected 403 preserves draft, retry returns 201, Sources and kb.source.add agree');
}

async function queueJourney(page) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await nav(page, /Work queue/).click();
  const dead = button(page, /^Failed\b/);
  const value = dead.locator('.kpi-card__value');
  const count = Number(await value.textContent());
  assert.ok(count > 0);
  await dead.click();
  await expect(dead).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.queue-row')).toHaveCount(count);
  const row = page.locator('.queue-row').filter({ hasText: 'work-8' });
  await button(row, /Errors/).click();
  const history = row.locator('.error-history');
  await expect(history.locator('.error-entry')).toHaveCount(3);
  await expect(history).toContainText('Sequence reconciliation stopped at missing frame 216.');
  await expect(history).not.toContainText(/alignFrames|decodeTransect|replay\.ts|survey\.ts/);
  const result = await submit(page, button(row, 'Retry job'), personal + '/queue/work-8/requeue', 200);
  assert.equal(result.workItem.status, 'queued');
  await expect(value).toHaveText(String(count - 1));
  await expect(page.locator('.queue-row')).toHaveCount(count - 1);
  await expect(nav(page, /Work queue/)).not.toContainText('failed');
  await checkAudit(page, 'queue.requeue', 'Retried job work-8');
  console.log('PASS redacted failure history, one-click retry, count drop and queue.requeue audit');
}

async function isolationJourney(page) {
  const openPalette = async () => {
    await page.keyboard.press('Control+k');
    await expect(page.locator('.palette-input')).toBeFocused();
  };
  const query = page.locator('.palette-input');
  const hits = page.locator('.palette-item');
  const add = button(page.locator('.topbar'), 'Add Source');
  const title = page.getByLabel('Title (optional)', { exact: true });
  const study = page.getByLabel('Search study', { exact: true });
  const switchSpace = async (name) => {
    await page.getByLabel('Active Space', { exact: true }).selectOption({ label: name });
    await expect(page.locator('.topbar__space-chip')).toContainText(name);
    await expect(study).toHaveValue('');
    await expect(page.locator('.claim-card')).toHaveCount(0);
    await expect(page.locator('.toast')).toHaveCount(0);
    await openPalette();
    await expect(query).toHaveValue('');
    await expect(hits).toHaveCount(0);
  };

  await openPalette();
  await query.fill('ferry');
  await expect(hits.filter({ hasText: 'Kestrel' }).first()).toBeVisible();
  await page.keyboard.press('ArrowDown');
  await expect(query).toHaveAttribute('aria-activedescendant', 'search-option-1');
  await button(page.getByRole('dialog'), /Open full Search/).click();
  await expect(study).toHaveValue('ferry');
  await expect(page.locator('.claim-card').first()).toBeVisible();
  await add.click();
  await title.fill('Personal draft');
  await page.keyboard.press('Escape');
  await add.click();
  await expect(title).toHaveValue('Personal draft');
  await page.keyboard.press('Escape');

  await switchSpace('Harbor Research');
  await query.fill('ferry');
  await expect(page.getByText('No matches', { exact: true })).toBeVisible();
  await expect(hits).toHaveCount(0);
  await query.fill('Reed');
  await expect(hits.filter({ hasText: 'Reed Sound' }).first()).toBeVisible();
  await expect(hits.filter({ hasText: /Kestrel|Marrow Bay/ })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await add.click();
  await expect(title).toHaveValue('');
  await expect(page.getByRole('dialog')).toContainText('Harbor Research');
  await title.fill('Harbor draft');
  await page.keyboard.press('Escape');

  await switchSpace('Personal Lab');
  await query.fill('ferry');
  await expect(hits.filter({ hasText: 'Kestrel' }).first()).toBeVisible();
  await expect(hits.filter({ hasText: 'Reed Sound' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await add.click();
  await expect(title).toHaveValue('');
  await page.keyboard.press('Escape');
  console.log('PASS Personal Lab ↔ Harbor Research reload, full search, palette and draft isolation');
}

async function graphJourney(page) {
  await nav(page, 'Knowledge Graph').click();
  const canvas = page.locator('.graph-svg');
  const kestrel = canvas.locator('[data-entity-id="kestrel"]');
  const dot = kestrel.locator('circle').last();
  const center = async () => {
    const { x, y, width, height } = await dot.boundingBox();
    return { x: x + width / 2, y: y + height / 2 };
  };
  await dot.hover();
  await expect(canvas.locator('.graph-edge text').first()).toBeVisible();
  await page.getByLabel('Highlight nodes in graph').fill('Kestrel');
  await expect(kestrel.locator('.graph-node__ring-pulse')).toBeVisible();
  await page.getByLabel('Highlight nodes in graph').clear();
  const original = await center();
  const bounds = await canvas.boundingBox();
  for (const [name, start] of [
    ['drag', original],
    ['pan', { x: bounds.x + 18, y: bounds.y + bounds.height / 2 }],
  ]) {
    const before = await center();
    await page.mouse.move(start.x, start.y);
    await page.mouse.down();
    await page.mouse.move(start.x + 52, start.y + 54, { steps: 12 });
    await page.mouse.up();
    await expect.poll(async () => {
      const after = await center();
      return Math.hypot(after.x - before.x - 52, after.y - before.y - 54);
    }, { message: name + ' should track the pointer in CSS pixels' }).toBeLessThan(1);
    await expect(page.locator('.graph-inspector')).toHaveCount(0);
  }
  const size = (await dot.boundingBox()).width;
  await page.mouse.wheel(0, -100);
  await expect.poll(async () => (await dot.boundingBox()).width).toBeGreaterThan(size);
  await button(page, 'Reset').click();
  await expect.poll(async () => (await center()).x).toBeCloseTo(original.x, 1);
  await kestrel.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.graph-inspector__title')).toHaveText('Kestrel');
  await expect(page.locator('.graph-inspector')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(kestrel).toBeFocused();
  await expect(page.locator('.graph-inspector')).toHaveCount(0);
  console.log('PASS drag, pan, wheel, reset and keyboard inspection');
}

const views = {
  overview: '.kpi-grid',
  graph: '.graph-node',
  search: 'main input[type=search]',
  sources: '.source-card',
  claims: '.claims-list .claim-card',
  reviews: '.review-list > .review-card',
  queue: '.queue-kpi-grid',
  audit: '.audit-verify-grid',
  signin: '.signin-grid',
  connect: '.connect-endpoint',
};

async function responsiveJourney(page, url) {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const widths = [desktop, { width: 1280, height: 800 }, { width: 900, height: 700 }, { width: 390, height: 844 }];
  const sidebar = page.locator('.sidebar');
  let checked = 0;
  for (const theme of ['dark', 'light']) {
    await page.setViewportSize(desktop);
    const dark = theme === 'dark';
    await button(page, dark ? /Switch to dark theme/ : /Switch to light theme/).click();
    await expect.poll(() => page.evaluate(() => localStorage.getItem('vellum-theme'))).toBe(theme);
    await page.reload();
    await expect(page.locator('.sidebar__mode-pill')).toHaveText('Live study');
    await expect(page.locator('.search-trigger')).toBeEnabled();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme || 'light'), theme);

    for (const viewport of widths) {
      await page.setViewportSize(viewport);
      const label = theme + ' ' + viewport.width + '×' + viewport.height;
      const check = async (view) => {
        await assertViewerLayout(page, label + ' ' + view, true);
        if (process.env.VELLUM_MATRIX_DIR) {
          await page.screenshot({ path: process.env.VELLUM_MATRIX_DIR + '/' + theme + '-' + viewport.width + '-' + view + '.png' });
        }
        checked++;
      };
      if (viewport.width === 390) {
        const menu = button(page, 'Open navigation menu');
        await expect(sidebar).toHaveJSProperty('inert', true);
        await menu.click();
        await expect(sidebar).toHaveJSProperty('inert', false);
        await expect(page.locator('.workspace')).toHaveJSProperty('inert', true);
        await expect(sidebar.locator('.sidebar__brand-btn')).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expect(sidebar.locator('.theme-btn')).toBeFocused();
        await check('drawer');
        await page.keyboard.press('Escape');
        await expect(sidebar).toHaveJSProperty('inert', true);
        await expect(page.locator('.workspace')).toHaveJSProperty('inert', false);
        await expect(menu).toBeFocused();
      }
      // Include the animated mark, not just the static watermark.
      for (const selector of ['.dmk .d-out', '.dmk.is-working .d-out', '.vmark']) {
        const styles = await page.locator(selector).evaluateAll((els) => els.map((el) => getComputedStyle(el).animationName));
        assert.ok(styles.length > 0 && styles.every((name) => name === 'none'), label + ' ' + selector);
      }

      for (const [view, selector] of Object.entries(views)) {
        await page.goto(url + '/#' + view);
        await expect(page.locator(selector).first()).toBeVisible();
        if (view === 'reviews') await expect(page.getByLabel('Select all pending sources')).toBeVisible();
        if (view === 'search') {
          await page.getByLabel('Search study', { exact: true }).fill('ferry');
          await expect(page.locator('.claim-card').first()).toBeVisible();
        }
        await check(view);
        if (view === 'overview') {
          await page.keyboard.press('Meta+k');
          await page.locator('.palette-input').fill('ferry');
          await expect(page.locator('.palette-item').first()).toBeVisible();
          await check('palette');
          await page.keyboard.press('Escape');
          await button(page.locator('.topbar'), 'Add Source').click();
          await expect(page.locator('#src-content')).toBeFocused();
          await check('add-source');
          await page.keyboard.press('Escape');
        } else if (view === 'graph') {
          await page.locator('[data-entity-id="kestrel"] circle').last().click();
          await expect(page.locator('.graph-inspector')).toBeVisible();
          await check('inspector');
          await page.locator('.quote-card__source-btn').first().click();
          await expect(page.locator('.untrusted-frame__body')).toBeVisible();
          await check('reader');
          await page.keyboard.press('Escape');
          await button(page, 'Close entity inspector').click();
        } else if (view === 'claims') {
          const tab = page.getByRole('tab', { name: /^Claims/ });
          await tab.focus();
          await page.keyboard.press('ArrowRight');
          await expect(page.locator('.contradiction-pair').first()).toBeVisible();
          await check('contradictions');
          await page.keyboard.press('Home');
          await expect(page.locator('.entity-card').first()).toBeVisible();
          await check('entities');
        }
      }
      console.log('PASS ' + label + ' all views and overlays, instant motion, overflow and stripe checks');
    }
  }
  console.log('PASS ' + checked + ' responsive checks, drawer inertness, Escape, focus and theme persistence');
}

// Failures are injected on separate pages, so their network diagnostics stay out of the clean-console check.
async function recoveryJourney(browser, url) {
  const offline = await browser.newPage({ viewport: desktop });
  const demos = [];
  offline.on('request', (req) => {
    if (/\/assets\/syntheticFallback-.*\.js$/.test(req.url())) demos.push(req.url());
  });
  const notice = offline.getByRole('alert').filter({ hasText: 'You are offline' });
  const maintenance = (route) => route.fulfill({ contentType: 'text/html', body: '<title>Vellum</title>' });
  for (const failure of [(route) => route.abort(), maintenance]) {
    await offline.route(url + '/health', failure);
    await offline.goto('about:blank'); // a hash-only goto would not reload the app
    await offline.goto(url + '/#sources');
    await expect(notice).toBeVisible();
    await expect(offline.locator('.sidebar__mode-pill')).toHaveText('Not connected');
    await expect(offline.locator('.source-card')).toHaveCount(0);
    await assertViewerLayout(offline, 'offline');
    await offline.unroute(url + '/health');
    await button(notice, 'Retry').click();
    await expect(offline.locator('.source-card').first()).toBeVisible();
    await expect(notice).toHaveCount(0);
  }
  await offline.route(url + '/health', (route) => route.abort());
  await offline.reload();
  await expect(notice).toBeVisible();
  assert.deepEqual(demos, [], 'Offline must not request the fixture bundle');
  await notice.getByRole('link', { name: 'Open sample study' }).click();
  await expect(offline.locator('.sidebar__mode-pill')).toHaveText('Sample study');
  assert.equal(new URL(offline.url()).searchParams.get('demo'), '1');
  await offline.close();
  console.log('PASS offline and maintenance states, Retry recovery and explicit demo link');

  const expired = await browser.newPage({ viewport: desktop });
  await expired.goto(url + '/#sources');
  await expect(expired.locator('.source-card').first()).toBeVisible();
  const title = await expired.locator('.source-card').first().locator('.source-card__title').textContent();
  await expired.route(url + '/auth/logout', (route) =>
    route.fulfill({ status: 401, json: { error: 'Authentication required' } }));
  await expired.locator('.account-btn').click();
  await button(expired, 'Sign out').click();
  await expect(expired.locator('.sidebar__mode-pill')).toHaveText('Live · Signed out');
  await expect(expired.locator('.account-meta__name')).toHaveText('Signed out');
  await expect(expired.getByRole('heading', { name: 'Sign in to Vellum' }).first()).toBeVisible();
  await expect(expired.getByText('Account details', { exact: true })).toHaveCount(0);
  await expect(expired.locator('.topbar__space-chip')).toHaveCount(0);
  await expired.evaluate(() => { location.hash = '#sources'; });
  await expect(expired.locator('.source-card')).toHaveCount(0);
  assert.ok(title && !(await expired.locator('body').innerText()).includes(title));
  const privateRequests = [];
  expired.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/connections') privateRequests.push(request.url());
  });
  await nav(expired, 'Connect apps').click();
  await expect(expired.locator('.connect-endpoint')).toHaveText(url + '/mcp');
  await expect(expired.locator('.connect-space-id')).toHaveCount(0);
  await expect(button(expired, 'Copy ID')).toHaveCount(0);
  await expect(expired.getByRole('heading', { name: 'Connections' })).toHaveCount(0);
  assert.deepEqual(privateRequests, []);
  await expired.close();
  console.log('PASS expired-session 401 sign-out clears private data and returns to sign-in');

  for (const ended of [false, true]) {
    const refused = await browser.newPage({ viewport: desktop });
    await refused.goto(url + '/#sources');
    await expect(refused.locator('.source-card').first()).toBeVisible();
    await refused.route(url + '/auth/logout', (route) =>
      route.fulfill({ status: 403, contentType: 'text/html', body: '<title>Sign in</title>' }));
    await refused.route(url + '/api/auth/session', (route) => ended
      ? route.fulfill({ status: 401, json: { error: 'Authentication required' } })
      : route.fulfill({ json: { authenticated: true } }));
    await refused.locator('.account-btn').click();
    const checked = refused.waitForResponse(url + '/api/auth/session');
    await button(refused, 'Sign out').click();
    await checked;
    if (ended) {
      await expect(refused.locator('.sidebar__mode-pill')).toHaveText('Live · Signed out');
    } else {
      await expect(refused.getByRole('alert')).toHaveText('HTTP 403');
      await expect(refused.locator('.sidebar__mode-pill')).not.toContainText('Signed out');
    }
    await refused.evaluate(() => { location.hash = '#sources'; });
    if (ended) await expect(refused.locator('.source-card')).toHaveCount(0);
    else await expect(refused.locator('.source-card').first()).toBeVisible();
    await refused.close();
  }
  console.log('PASS refused 403 sign-out stays signed in on a live session and signs out an ended one');
}

async function demoSpaceJourney(page) {
  const create = button(page, 'New space');
  const dialog = page.getByRole('dialog', { name: 'New space' });
  await create.click();
  await expect(dialog.getByLabel('Space name')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(create).toBeFocused();
  await create.click();
  await dialog.getByLabel('Space name').fill('Personal Lab');
  const slug = dialog.getByLabel('Space ID (optional)');
  await expect(slug).toHaveValue('personal-lab');
  await button(dialog, 'Create space').click();
  await expect(dialog.getByRole('alert')).toContainText('Space already exists');
  await expect(dialog.getByLabel('Space name')).toHaveValue('Personal Lab');
  await slug.fill('empty-field-lab');
  await button(dialog, 'Create space').click();
  await expect(dialog).toBeHidden();
  await expect(page.getByLabel('Active Space', { exact: true })).toHaveValue('empty-field-lab');
  await expect(page.getByRole('status').filter({ hasText: 'Created “Personal Lab”.' })).toBeVisible();
  await page.setViewportSize({ width: 360, height: 740 });
  await page.getByRole('button', { name: /open navigation/i }).click();
  await create.click();
  await expect(dialog.getByLabel('Space name')).toBeFocused();
  await assertViewerLayout(page, 'mobile new space modal');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  console.log('PASS demo space creation, duplicate correction, focus return and mobile layout');
}

async function connectJourney(page) {
  await page.locator('.account-btn').click();
  await button(page, 'Connect apps →').click();
  await expect(page).toHaveURL(/#connect$/);
  await expect(nav(page, 'Connect apps')).toHaveAttribute('aria-current', 'page');
  const endpoint = new URL(page.url()).origin + '/mcp';
  await expect(page.locator('.connect-endpoint')).toHaveText(endpoint);
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await button(page, 'Copy URL').click();
  await expect(button(page, 'Copied URL')).toBeVisible();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), endpoint);
  const spaceId = await page.getByLabel('Active Space', { exact: true }).inputValue();
  await expect(page.locator('.connect-space-id')).toHaveText(spaceId);
  await button(page, 'Copy ID').click();
  await expect(button(page, 'Copied ID')).toBeVisible();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), spaceId);
  await page.evaluate(() => navigator.clipboard.writeText(''));
  const chip = button(page.locator('.topbar'), new RegExp('^Copy active space ID ' + spaceId));
  await chip.click();
  await expect(page.locator('.toast')).toHaveText(`Copied space ID "${spaceId}".`);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), spaceId);
  const panel = page.getByRole('tabpanel');
  await page.getByRole('tab', { name: 'ChatGPT' }).focus();
  for (const [key, name, text] of [
    ['ArrowRight', 'Claude', 'Connect Claude'],
    ['ArrowRight', /CLI/, 'claude mcp add --transport http vellum ' + endpoint],
    ['End', 'Clubhouse', 'Connect Clubhouse'],
    ['Home', 'ChatGPT', 'Connect ChatGPT'],
  ]) {
    await page.keyboard.press(key);
    const tab = page.getByRole('tab', { name, exact: typeof name === 'string' });
    await expect(tab).toBeFocused();
    await expect(tab).toHaveAttribute('aria-selected', 'true');
    await expect(panel).toContainText(text);
  }
  await assertViewerLayout(page, 'connect');
  console.log('PASS connect setup from account, endpoint copy and keyboard client tabs');
}

async function connectionsJourney(page) {
  const manager = page.getByRole('region', { name: 'Connections' });
  const claude = manager.getByRole('article', { name: 'Claude' });
  const chatgpt = manager.getByRole('article', { name: 'ChatGPT' });
  await expect(manager.getByRole('article')).toHaveCount(2);
  await expect(claude.getByText('Active', { exact: true })).toBeVisible();
  await expect(chatgpt.getByText('Never used')).toBeVisible();
  await button(claude, 'Copy ID for Claude').click();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), 'conn_demo_claude');
  await expect(page.locator('.toast')).toHaveText('Copied connection ID "conn_demo_claude".');

  const personal = claude.getByRole('combobox', { name: /personal-lab/ });
  const harbor = claude.getByRole('combobox', { name: /harbor-research/ });
  await expect(personal).toHaveValue('worker+companion');
  await expect(harbor).toHaveValue('read');
  await expect(personal.locator('option[value=admin]')).toHaveCount(0);
  const trust = claude.getByRole('checkbox', { name: /Trust Claude to add sources directly/ });
  await expect(trust).not.toBeChecked();
  await trust.check();
  await expect(trust).toBeChecked();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await assertViewerLayout(page, 'connection trust ' + width);
  }
  await page.setViewportSize(desktop);
  await personal.selectOption('companion');
  await expect(page.locator('.toast')).toHaveText('Updated permissions for Claude.');
  await nav(page, 'Overview').click();
  await nav(page, 'Connect apps').click();
  await expect(personal).toHaveValue('companion');
  await expect(harbor).toHaveValue('read');
  await expect(trust).toBeChecked();
  await trust.uncheck();
  await expect(trust).not.toBeChecked();
  console.log('PASS demo connections list, Copy ID and saved per-space permission and trust changes');

  await button(claude, 'Revoke').click();
  await expect(button(claude, 'Confirm revoke')).toBeFocused();
  await button(claude, 'Cancel').click();
  await expect(button(claude, 'Revoke')).toBeFocused();
  await button(claude, 'Revoke').click();
  await button(claude, 'Confirm revoke').click();
  await expect(claude.getByText('Revoked', { exact: true })).toBeFocused();
  await expect(claude.getByRole('combobox')).toHaveCount(0);
  await expect(manager.getByRole('article').first()).toHaveAccessibleName('ChatGPT');
  await expect(page.locator('.toast')).toHaveText(
    'Revoked Claude. Existing tokens can no longer access Vellum or refresh.',
  );
  await assertViewerLayout(page, 'demo connections after revocation');
  console.log('PASS demo revoke confirmation, focus, disabled grants and active-first ordering');
}

const standalone = process.argv.includes('--standalone');
const withServer = standalone ? withPreviewServer : withLocalServer;
await withServer(async (url) => {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage({ viewport: desktop, reducedMotion: 'no-preference' });
    page.setDefaultTimeout(7000);
    const errors = [];
    const demos = [];
    let deniedResources = 0;
    page.on('pageerror', (err) => errors.push(err.message));
    page.on('console', (msg) => {
      if (msg.type() !== 'error') return;
      // Chromium also logs its own network diagnostic for intentional denial tests.
      if (!standalone && [url + sourcePath, url + personal + '/files'].includes(msg.location().url) && /^Failed to load resource: .*403/.test(msg.text())) {
        deniedResources++;
      } else {
        errors.push(msg.text());
      }
    });
    page.on('request', (req) => {
      if (/\/assets\/syntheticFallback-.*\.js$/.test(req.url())) demos.push(req.url());
    });
    if (standalone) {
      await page.goto(url + '/?demo=1#sources');
      await expect(page.locator('.sidebar__mode-pill')).toHaveText('Sample study');
      const why = await fileJourney(page);
      await checkAudit(page, 'kb.source.upload_file', why);
      await nav(page, 'Sources').click();
      await fileLayouts(page);
      await button(page, /Switch to dark theme/).click();
      await fileLayouts(page);
      await page.setViewportSize(desktop);
      await page.goto(url + '/?demo=1#overview');
      await connectJourney(page);
      await connectionsJourney(page);
      await page.goto(url + '/?demo=1#sources');
      await demoSpaceJourney(page);
      assert.equal(demos.length, 1);
      assert.deepEqual(errors, []);
      console.log('PASS standalone upload audit, both themes, one lazy demo request and zero console/page errors');
      return;
    }
    await page.goto(url + '/#overview');
    await expect(page.locator('.sidebar__mode-pill')).toHaveText('Live study');
    await expect(page.locator('.kpi-grid')).toBeVisible();
    await expect(button(page, 'New space')).toHaveCount(0);
    await assertViewerLayout(page, 'initial overview');
    await expect(page.locator('.dmk.is-working .d-out')).toHaveCSS('animation-name', 'dMeshOut');
    await checkLocalFonts(page);
    await knowledgeJourney(page);
    await reviewJourney(page);
    await sourceJourney(page, url);
    await nav(page, 'Sources').click();
    const why = await fileJourney(page, url + personal + '/files');
    await checkAudit(page, 'kb.source.upload_file', why);
    await queueJourney(page);
    await isolationJourney(page);
    await graphJourney(page);
    const pinnedConnectionRequests = [];
    const trackConnections = (request) => {
      if (new URL(request.url()).pathname === '/api/connections') pinnedConnectionRequests.push(request.url());
    };
    page.on('request', trackConnections);
    await connectJourney(page);
    page.off('request', trackConnections);
    await expect(page.getByRole('heading', { name: 'Connections' })).toHaveCount(0);
    assert.deepEqual(pinnedConnectionRequests, []);
    console.log('PASS space-pinned principal sees setup without requesting private connections');
    await responsiveJourney(page, url);
    assert.ok(deniedResources <= 2);
    assert.deepEqual(demos, [], 'Live sessions must not request the fixture bundle');
    await page.goto(url + '/?demo=1#overview');
    await expect(page.locator('.kpi-grid')).toBeVisible();
    await expect(page.locator('.sidebar__mode-pill')).toHaveText('Sample study');
    assert.equal(demos.length, 1);
    assert.deepEqual(errors, []);
    console.log('PASS demo chunk requested once, only after explicitly opening demo mode');
    console.log(`PASS zero application console/page errors (${deniedResources} intentional 403 network diagnostic)`);
    await recoveryJourney(browser, url);
  } finally {
    await browser.close();
  }
});
