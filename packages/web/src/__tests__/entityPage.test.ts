import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { createSyntheticStore } from '../data/syntheticFallback';
import { EntityPage } from '../views/EntityPageView';

test('a standalone page shows the same evidence, open decisions and related entities', () => {
  const study = createSyntheticStore();
  const result = study.getEntityPage('personal-lab', 'ent-cascadia-charger');
  if (result.status !== 'found') throw Error('Missing charger');
  const html = renderToStaticMarkup(createElement(EntityPage, { page: result }));
  for (const label of ['Cascadia Shore Charger', 'Cascadia MCS-2400', 'Facts', 'Connections',
    'Open questions', 'Document', 'disputed', '<blockquote', '<time', '#entity?entity=']) expect(html).toContain(label);
  expect(html).not.toContain('target="_blank"');
  expect(study.getEntityPage('personal-lab', 'missing')).toMatchObject({ status: 'not_found' });
});

test('attributes each quote, renders approved guidance and reports shortening', () => {
  const page = createSyntheticStore().getEntityPage('personal-lab', 'ent-adr09');
  if (page.status !== 'found') throw Error('Missing decision');
  expect(page.directives).toHaveLength(1);
  const date = '2026-02-20';
  const citation = { sourceId: 'log', quote: 'The tide turned.', date, title: 'Tide log' };
  page.facts = [{
    id: 'reading', date, statement: 'High tide', status: 'fact', reviewState: 'reviewed',
    quotes: [
      { ...citation, attribution: 'owner' },
      { ...citation, attribution: 'model_extraction', extractionMethod: 'agent_ocr',
        url: 'https://example.org/river', capturedAt: '2025-02-01T17:01:01Z' },
      { ...citation, attribution: 'web', url: 'https://example.org/tide', capturedAt: date },
      { ...citation, attribution: 'web', url: 'javascript:alert(1)' },
    ],
  }];
  page.truncated = true;
  page.omitted.facts = 2;
  const html = renderToStaticMarkup(createElement(EntityPage, { page }));
  for (const label of ['Owner', 'Model description', 'Agent transcription (OCR)', 'Web page', 'as of', 'Feb 20, 2026',
    'href="https://example.org/tide"', '2 records were left out', 'Corrections and guidance']) expect(html).toContain(label);
  expect(html).toContain('</strong> · Agent transcription (OCR) · Captured');
  expect(html).toContain('href="https://example.org/river"');
  expect(html).toMatch(/Captured <time[^>]*>Feb 1, 2025<\/time> · Extracted <time[^>]*>Feb 20, 2026/);
  expect(html).not.toMatch(/javascript:|target="_blank"/);
});
