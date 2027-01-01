import assert from 'node:assert/strict';
import path from 'node:path';
import { expect } from '@playwright/test';
import { DEFAULT_DEV_PRINCIPAL, InMemorySpaceStore, seedSyntheticVault } from '@vellum/core';
import { createLocalDevAuthResolver, startVellumServer } from '@vellum/mcp-server';
import { assertViewerLayout, launchChromium, WEB_DIR } from './browser.mjs';

const store = new InMemorySpaceStore();
await seedSyntheticVault(store);
const spaceId = 'personal-lab';
const owner = DEFAULT_DEV_PRINCIPAL;
const agent = { ...owner, trustedDirectAdd: false, connectionId: 'conn_survey_importer' };
for (let n = 1; n <= 50; n++) {
  const title = 'Survey note ' + n;
  await store.addSource(agent, { spaceId, title, content: title, why: 'Import field notes' });
}
const server = await startVellumServer({
  store, auth: createLocalDevAuthResolver(owner), host: '127.0.0.1', port: 0,
  staticDir: path.join(WEB_DIR, 'dist'),
});
const browser = await launchChromium();
try {
  const page = await browser.newPage({ reducedMotion: 'reduce' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  page.on('popup', () => errors.push('Unexpected popup'));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', event => console.error(event.violatedDirective)));
  await page.goto(server.url + '/#reviews');
  const panel = page.getByRole('group', { name: 'Source approvals', exact: true });
  const all = panel.getByLabel('Select all pending sources');
  const one = panel.getByLabel('Select source draft-review');
  const approve = panel.getByRole('button', { name: /Approve selected/ });
  const reason = panel.getByLabel(/Shared note/);
  await one.check();
  await expect(approve).toHaveText('Approve selected (1)');
  await one.uncheck();
  const group = panel.locator('.source-import').filter({ hasText: agent.connectionId });
  for (const toggle of await group.getByLabel('Select this import').all()) await toggle.check();
  await expect(approve).toHaveText('Approve selected (50)');
  await all.check();
  await expect(approve).toHaveText('Approve selected (51)');
  await expect(reason).toBeHidden();
  await panel.getByText('Add a note to the selected sources').click();
  await reason.fill('  ');
  await expect(approve).toBeEnabled();
  const why = 'Compared the notes with the survey log';
  await reason.fill(why);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await assertViewerLayout(page, 'source approvals ' + width, true);
    const rows = group.locator('.source-import__item');
    await expect(rows.getByRole('button', { name: /^(Approve|Decline) Survey note / })).toHaveCount(100);
    if (width > 800) continue;
    for (const control of [...await rows.first().getByRole('button').all(), approve, panel.locator('summary')])
      assert.ok((await control.boundingBox()).height >= 44, 'Tap target below 44px at ' + width);
  }
  // Another owner session decides the older draft while the list is open.
  await store.resolveReview(owner, { spaceId, reviewId: 'draft-review', optionId: 'reject', why: 'Stale draft' });
  const response = page.waitForResponse(r => r.url().endsWith('/reviews/batch-resolve'));
  await approve.click();
  const result = await response;
  assert.equal(result.status(), 200);
  assert.equal(result.request().postDataJSON().why, why);
  const { succeeded, failed } = await result.json();
  assert.equal(succeeded.length, 50);
  assert.deepEqual(failed, [{ reviewId: 'draft-review', error: 'Review already resolved' }]);
  await expect(panel).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('draft-review');
  await assertViewerLayout(page, 'partial failure', true);
  const { entries } = await store.queryAudit(owner, { spaceId, action: 'review.resolve', limit: 100 });
  assert.equal(entries.filter(e => e.outcome === 'ok' && e.why === why && e.subjectIds.sourceId && e.subjectIds.reviewId).length, 50);
  // One click is enough: the audit log names the source when the owner gives no reason.
  const { source } = await store.addSource(agent, { spaceId, title: 'Late arrival', content: 'Buoy five reported in.' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.reload();
  await expect(panel).toBeVisible();
  await all.check();
  const quick = page.waitForResponse(r => r.url().endsWith('/reviews/batch-resolve'));
  await approve.click();
  const approved = await quick;
  assert.equal(approved.status(), 200);
  assert.equal(approved.request().postDataJSON().why, undefined);
  await expect(panel).toHaveCount(0);
  const { entries: latest } = await store.queryAudit(owner, { spaceId, action: 'review.resolve', limit: 1 });
  assert.equal(latest[0].why, 'Approved source: Late arrival');
  assert.equal(latest[0].subjectIds.sourceId, source.id);
  // Each row can be decided directly, without a checkbox.
  for (const [verb, status] of [['Approve', 'accepted'], ['Decline', 'blocked']]) {
    const title = verb + ' me';
    const { source } = await store.addSource(agent, { spaceId, title, content: title });
    await page.reload();
    const reply = page.waitForResponse(r => r.url().endsWith('/reviews/batch-resolve'));
    await panel.getByRole('button', { name: verb + ' ' + title, exact: true }).click();
    assert.equal((await reply).request().postDataJSON().reviewIds.length, 1);
    await expect(page.locator('.toast')).toContainText(verb + 'd “' + title + '”.');
    await expect(panel).toHaveCount(0);
    assert.equal((await store.getSource(owner, spaceId, source.id)).source.status, status);
  }
  assert.deepEqual(errors, []);
  console.log('PASS 50 approvals, 1 stale decision, 50 individual audits, one approval without a reason, one-click row decisions, reduced motion at 1440/390/320, zero console/page/CSP errors or popups');
} finally {
  await browser.close();
  await server.close();
  store.close();
}
