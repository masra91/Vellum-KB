import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { expect } from '@playwright/test';
import { assertViewerLayout, dropFile, scan, spec } from './browser.mjs';

async function checkDownload(page, file) {
  const link = page.getByRole('dialog').getByRole('link', { name: 'Download original' });
  await expect(link).toHaveAttribute('download', file.name);
  const [download] = await Promise.all([page.waitForEvent('download'), link.click()]);
  assert.equal(download.suggestedFilename(), file.name);
  assert.deepEqual(await readFile(await download.path()), file.buffer);
}

// The only live writes here target withLocalServer's fresh loopback instance.
export async function fileJourney(page, liveUploadUrl) {
  const dialog = page.getByRole('dialog');
  const add = page.locator('main').getByRole('button', { name: 'Add Source' });
  const tab = (name) => dialog.getByRole('tab', { name });
  const card = (name) => page.locator('.source-card').filter({ hasText: name });
  const filter = (name) => page.getByRole('group', { name: 'Filter by extraction status' })
    .getByRole('button', { name, exact: true });
  const upload = dialog.getByRole('button', { name: 'Upload file', exact: true });
  const picker = dialog.locator('input[type=file]');
  const titleField = dialog.locator('#src-title');
  const rationale = dialog.getByLabel(/Audit rationale/);
  const select = dialog.getByLabel('Sensitivity ceiling');
  const queue = dialog.getByRole('checkbox', { name: 'Queue extraction / OCR automatically' });
  const imageTitle = 'December survey · loop 04';
  const pdfTitle = 'Commissioning procedure · berth 04';
  const why = 'Keep the wiring survey with the original field record.';

  async function fileTab() {
    await add.click();
    await expect(titleField).toBeFocused();
    await tab('Text Note').focus();
    await page.keyboard.press('ArrowRight');
    await expect(tab('Upload File')).toBeFocused();
    await expect(tab('Upload File')).toHaveAttribute('aria-selected', 'true');
    await expect(picker).toHaveAttribute('accept', '.pdf,.png,.jpg,.jpeg,.webp,.gif,.txt,.md,.json,.csv,.html');
    await expect(upload).toBeDisabled();
  }

  async function save(title, state) {
    if (liveUploadUrl) {
      const [res] = await Promise.all([
        page.waitForResponse((r) => r.url() === liveUploadUrl && r.request().method() === 'POST'),
        upload.click(),
      ]);
      assert.ok(res.ok(), 'Live file upload HTTP ' + res.status());
      assert.match(res.request().headers()['content-type'], /^multipart\/form-data; boundary=/);
      assert.equal((await res.json()).source.extractionStatus, state);
    } else {
      await upload.click();
    }
    await expect(dialog).toBeHidden();
    await expect(page.locator('.toast')).toContainText(state === 'ready' ? 'Text extracted' : 'Pending OCR');
    await expect(card(title).locator('[data-extraction]')).toHaveAttribute('data-extraction', state);
  }

  await fileTab();
  await page.keyboard.press('Tab');
  const browse = dialog.getByRole('button', { name: 'Browse file' });
  await expect(browse).toBeFocused();
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), browse.press('Enter')]);
  await chooser.setFiles({ name: 'too-large.txt', mimeType: 'text/plain', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) });
  await expect(dialog.getByRole('alert')).toContainText('10 MiB');
  await expect(upload).toBeDisabled();
  await dialog.getByRole('button', { name: 'Clear file' }).click();
  await expect(browse).toBeFocused();
  await expect(titleField).toHaveValue('');
  await dropFile(page, scan, true);
  await expect(titleField).toHaveValue(scan.name);
  await titleField.fill(imageTitle);
  await select.selectOption('internal');
  await expect(queue).toBeChecked();
  await upload.click();
  await expect(rationale).toBeFocused();
  await rationale.fill(why);
  await tab('Text Note').click();
  await expect(titleField).toHaveValue('');
  await tab('Upload File').click();
  await expect(titleField).toHaveValue(imageTitle);
  await assertViewerLayout(page, 'selected file draft');

  if (liveUploadUrl) {
    const deny = async (route) => {
      await expect(dialog.getByRole('progressbar')).toBeVisible();
      await expect(dialog.getByRole('button', { name: 'Uploading…' })).toBeDisabled();
      await route.fulfill({ status: 403, json: { error: 'File permission denied' } });
    };
    await page.route(liveUploadUrl, deny, { times: 1 });
    await upload.click();
    await expect(dialog.getByRole('alert')).toContainText('HTTP 403: File permission denied');
  } else {
    await dropFile(page, { ...scan, buffer: Buffer.from('not a PNG') });
    await upload.click();
    await expect(dialog.getByRole('alert')).toContainText('signature');
  }
  await expect(card(imageTitle)).toHaveCount(0);
  await expect(dialog.locator('.selected-file')).toContainText(scan.name);
  await expect(titleField).toHaveValue(imageTitle);
  await expect(select).toHaveValue('internal');
  await expect(rationale).toHaveValue(why);
  await assertViewerLayout(page, 'upload retry');
  if (!liveUploadUrl) await dropFile(page, scan);
  await save(imageTitle, 'needs_ocr');
  await expect(page.locator('.toast')).toContainText('agent OCR queued');
  await filter('Pending OCR').click();
  await expect(card(imageTitle)).toBeVisible();
  await expect(page.locator('.source-card:not(:has([data-extraction="needs_ocr"]))')).toHaveCount(0);
  await card(imageTitle).click();
  const image = dialog.getByRole('img', { name: imageTitle });
  await expect(image).toBeVisible();
  await image.evaluate((el) => el.decode());
  await expect(dialog).toContainText('queued for an external vision/OCR agent');
  await expect(dialog).toContainText('SHA-256');
  await checkDownload(page, scan);
  await assertViewerLayout(page, 'uploaded raster file');
  await page.keyboard.press('Escape');
  await expect(card(imageTitle)).toBeFocused();
  await filter('All').click();

  await fileTab();
  await picker.setInputFiles({ name: spec.name, mimeType: spec.mimeType, buffer: spec.buffer });
  await titleField.fill(pdfTitle);
  await rationale.fill('Attach the two-page Glass Pier procedure.');
  await queue.uncheck();
  await save(pdfTitle, 'ready');
  await filter('Text extracted').click();
  await expect(card(imageTitle)).toHaveCount(0);
  await expect(card(pdfTitle)).toContainText('2 pages');
  await card(pdfTitle).click();
  const pages = dialog.locator('.untrusted-frame .source-page');
  await expect(pages).toHaveCount(2);
  await expect(pages.first()).toContainText('Page 1');
  await expect(pages.last()).toContainText('Page 2');
  await expect(pages.last()).toContainText('Field acceptance record');
  await checkDownload(page, spec);
  await assertViewerLayout(page, 'PDF pages');
  await tab('Extracted Text (Pages)').focus();
  const response = liveUploadUrl && page.waitForResponse((r) => r.url().endsWith('/file?disposition=inline'));
  await page.keyboard.press('End');
  const frame = dialog.locator('iframe');
  await expect(frame).toBeVisible();
  // A viewport-centered native viewer can crop the document in a narrow iframe.
  await expect.poll(() => frame.evaluate((el) => el.clientWidth / document.documentElement.clientWidth)).toBeGreaterThan(0.95);
  await expect(frame).toHaveAttribute('title', /PDF preview/);
  await expect(frame).toHaveAttribute('src', liveUploadUrl ? /\/file\?disposition=inline$/ : /^blob:/);
  await expect(dialog.getByRole('link', { name: 'Open PDF in a new tab' })).toBeVisible();
  if (response) {
    const res = await response;
    assert.ok(res.ok());
    assert.match(res.headers()['content-disposition'], /^inline/i);
    assert.notEqual(res.headers()['x-frame-options']?.toUpperCase(), 'DENY');
  }
  await assertViewerLayout(page, 'PDF inline preview');
  await tab('Extracted Text (Pages)').click();
  await page.keyboard.press('Escape');
  await filter('All').click();

  const html = {
    name: 'pier-note.html', mimeType: 'text/html',
    buffer: Buffer.from('<p>Signal reference</p><script>window.unsafe = true</script>'),
  };
  await fileTab();
  await picker.setInputFiles(html);
  await rationale.fill('Keep a read-only copy of the berth log.');
  await queue.uncheck();
  await save(html.name, 'ready');
  await card(html.name).click();
  await expect(dialog.locator('.untrusted-frame__body')).toContainText('Signal reference');
  await expect(dialog.locator('iframe,img,script')).toHaveCount(0);
  await checkDownload(page, html);
  await page.keyboard.press('Escape');
  console.log('PASS keyboard picker, 10 MiB guard, drag/drop, draft retry, OCR, two PDF pages, preview, inert HTML, original bytes');
  return why;
}

export async function fileLayouts(page) {
  const dialog = page.getByRole('dialog');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
    await assertViewerLayout(page, 'sources ' + width, true);
    await page.locator('main').getByRole('button', { name: 'Add Source' }).click();
    await dialog.getByRole('tab', { name: 'Upload File' }).click();
    await dropFile(page, { ...spec, name: 'Glass-Pier-'.repeat(12) + 'spec.pdf' });
    await assertViewerLayout(page, 'file modal ' + width, true);
    await page.keyboard.press('Escape');
    for (const state of ['needs_ocr', 'ready']) {
      const file = page.locator('.source-card').filter({ has: page.locator('[data-extraction="' + state + '"]') })
        .filter({ hasText: state === 'ready' ? 'PDF' : 'PNG' }).first();
      await file.click();
      await expect(dialog.locator('[data-extraction]')).toBeVisible();
      if (state === 'ready') {
        await expect(dialog.locator('.source-page')).toHaveCount(2);
      } else {
        await dialog.getByRole('img').evaluate((el) => el.decode());
      }
      await assertViewerLayout(page, 'file drawer ' + state + ' ' + width, true);
      await page.keyboard.press('Escape');
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  console.log('PASS file grid, long filenames, upload and reader layouts at 1440, 390 and 320 px');
}
