import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { isReadAction } from '../../../core/src/auditContext.js';
import { createSyntheticStore } from '../data/syntheticFallback';
import { AuditView, auditDateRangeError, toIsoBoundary } from '../views/AuditView';

const spaceId = 'personal-lab';

/** The demo log already holds a search; add a few changes above it. */
function storeWithReads() {
  const store = createSyntheticStore();
  for (let n = 1; n <= 4; n++) store.addSource({ spaceId, content: `Change ${n}` });
  return store;
}

describe('Audit log', () => {
  it('opens on changes, with reads one click away', () => {
    const initialResult = storeWithReads().queryAudit({ spaceId, hideReads: true });
    const html = renderToStaticMarkup(createElement(AuditView, { spaceId, initialResult }));
    expect(html).toMatch(/role="tab"[^>]*aria-selected="true"[^>]*>Changes</);
    expect(html).toMatch(/role="tab"[^>]*aria-selected="false"[^>]*>Show reads</);
    expect(html).toContain('Added note: Change 4');
    for (const action of ['review.ask', 'review.claim', 'queue.undo_commit',
      'generation.start', 'generation.switch', 'generation.list', 'generation.compare']) {
      expect(html).toContain(`<option value="${action}">`);
    }
  });

  it('pages through every change when reads are hidden', () => {
    const store = storeWithReads();
    const all = store.queryAudit({ spaceId, limit: 500 }).entries;
    const changes = all.filter((e) => !isReadAction(e.action)).map((e) => e.id);
    expect(changes.length).toBeLessThan(all.length);
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = store.queryAudit({ spaceId, hideReads: true, limit: 3, cursor });
      expect(page.totalMatched).toBe(changes.length);
      seen.push(...page.entries.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(changes);
  });

  it('rejects impossible calendar dates and inverted date ranges client-side', () => {
    expect(toIsoBoundary('2026-02-28')).toBe('2026-02-28T00:00:00.000Z');
    expect(toIsoBoundary('2026-02-28', true)).toBe('2026-02-28T23:59:59.999Z');
    expect(toIsoBoundary('2024-02-29')).toBe('2024-02-29T00:00:00.000Z');
    expect(toIsoBoundary('2000-02-29')).toBe('2000-02-29T00:00:00.000Z');
    expect(toIsoBoundary('2100-02-29')).toBeUndefined();
    expect(toIsoBoundary('2026-02-29')).toBeUndefined();
    expect(toIsoBoundary('2026-02-31')).toBeUndefined();
    expect(toIsoBoundary('2026-02-31', true)).toBeUndefined();
    expect(toIsoBoundary('2026-02-31T10:30')).toBeUndefined();
    expect(toIsoBoundary('2026-02-31t10:30')).toBeUndefined();
    expect(toIsoBoundary('2026-02-31 10:30')).toBeUndefined();
    expect(toIsoBoundary('2026-04-31T10:30:00Z')).toBeUndefined();
    expect(toIsoBoundary('2026-05-01T10:30:00Z')).toBe('2026-05-01T10:30:00.000Z');
    expect(toIsoBoundary('2026-05-01t10:30:00Z')).toBe('2026-05-01T10:30:00.000Z');
    expect(toIsoBoundary('2026-05-01 10:30:00Z')).toBe('2026-05-01T10:30:00.000Z');
    expect(auditDateRangeError('2026-05-10T00:00:00.000Z', '2026-05-01T23:59:59.999Z'))
      .toBe('Start date must be on or before the end date.');
    expect(auditDateRangeError('2026-05-01T00:00:00.000Z', '2026-05-01T23:59:59.999Z')).toBeNull();
    expect(auditDateRangeError(undefined, '2026-05-01T23:59:59.999Z')).toBeNull();
  });
});
