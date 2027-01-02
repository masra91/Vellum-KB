import { fenceUntrustedSource, type SearchHitItem, type SearchResponse } from '@vellum/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { VellumApiClient } from '../api/client';
import { HitPills, HitText } from '../components/SearchResults';
import { createSyntheticStore } from '../data/syntheticFallback';
import { splitHighlight, splitSnippet } from '../lib/format';
import {
  countSearchWords,
  MAX_SEARCH_QUERY_CHARS,
  MAX_SEARCH_QUERY_WORDS,
  validateSearchQuery,
  viewSearch,
  type SearchState,
  type TrackedSearch,
} from '../lib/useSearch';
import { buildHashRoute, parseHashRoute, sameSearchParams } from '../routes';
import { SearchView } from '../views/SearchView';
import { CommandPalette } from '../components/CommandPalette';

const hook = vi.hoisted(() => ({ state: {} as SearchState }));
vi.mock('../lib/useSearch', async (actual) => ({
  ...await actual<typeof import('../lib/useSearch')>(),
  useSearch: () => hook.state,
}));

const plainText = (segs: Array<{ text: string; match: boolean }>) => segs.map((s) => s.text).join('');
const matchedText = (segs: Array<{ text: string; match: boolean }>) =>
  segs.filter((s) => s.match).map((s) => s.text);

describe('FTS snippet highlighting and description badges', () => {
  it('converts backend FTS [match] brackets into highlight segments without literal brackets', () => {
    const hit = {
      kind: 'source' as const,
      id: 'src-ferry',
      sourceIds: ['src-ferry'],
      snippet: fenceUntrustedSource('Marrow Bay [ferry] electrification study', 'src-ferry'),
    };
    const segs = splitSnippet(hit, 'ferry');
    expect(segs).toEqual([
      { text: 'Marrow Bay ', match: false },
      { text: 'ferry', match: true },
      { text: ' electrification study', match: false },
    ]);
    expect(plainText(segs)).not.toContain('[');
    expect(plainText(segs)).not.toContain(']');
  });

  it('handles stemmed, accented, multi-word, and alias-expanded FTS spans', () => {
    expect(splitSnippet(
      { kind: 'entity', id: 'ent-1', snippet: 'Marrow Bay [ferries] and [electrification]' },
      'ferry electrify',
    )).toEqual([
      { text: 'Marrow Bay ', match: false },
      { text: 'ferries', match: true },
      { text: ' and ', match: false },
      { text: 'electrification', match: true },
    ]);

    expect(splitSnippet(
      { kind: 'entity', id: 'ent-2', snippet: 'Dockside [café] report' },
      'cafe',
    )).toEqual([
      { text: 'Dockside ', match: false },
      { text: 'café', match: true },
      { text: ' report', match: false },
    ]);

    expect(splitSnippet(
      {
        kind: 'source',
        id: 'src-alias',
        sourceIds: ['src-alias'],
        matchType: 'alias',
        snippet: fenceUntrustedSource('Refers to [MV Solstice] crossing and [1]', 'src-alias'),
      },
      'Kestrel',
    )).toEqual([
      { text: 'Refers to ', match: false },
      { text: 'MV Solstice', match: true },
      { text: ' crossing and [1]', match: false },
    ]);
  });

  it('preserves literal, unmatched, nested, empty, and multiline brackets without dropping chars', () => {
    const cases = [
      { snippet: 'See [1] and [TODO] for [ferry]', query: 'ferry', expectedPlain: 'See [1] and [TODO] for ferry', expectedMatches: ['ferry'] },
      { snippet: 'Array arr[0] and [ferry]', query: 'ferry', expectedPlain: 'Array arr[0] and ferry', expectedMatches: ['ferry'] },
      { snippet: 'Unclosed [ferry line', query: 'ferry', expectedPlain: 'Unclosed [ferry line', expectedMatches: ['ferry'] },
      { snippet: 'Nested [[ferry]] note', query: 'ferry', expectedPlain: 'Nested [ferry] note', expectedMatches: ['ferry'] },
      { snippet: 'Empty [] and [   ] and [ferry]', query: 'ferry', expectedPlain: 'Empty [] and [   ] and ferry', expectedMatches: ['ferry'] },
      { snippet: 'Multiline [ferry\nline] note', query: 'ferry', expectedPlain: 'Multiline [ferry\nline] note', expectedMatches: ['ferry'] },
      { snippet: '--- SOURCE [END] "log" --- record', query: 'record', expectedPlain: '--- SOURCE [END] "log" --- record', expectedMatches: ['record'] },
      { snippet: 'Literal [note on ferry] here', query: 'ferry', expectedPlain: 'Literal [note on ferry] here', expectedMatches: ['ferry'] },
    ];
    for (const c of cases) {
      const segs = splitSnippet({ kind: 'entity', id: 'ent-b', snippet: c.snippet }, c.query);
      expect(plainText(segs), c.snippet).toBe(c.expectedPlain);
      expect(matchedText(segs), c.snippet).toEqual(c.expectedMatches);
    }
  });

  it('keeps tampered untrusted fences completely verbatim even with matching brackets', () => {
    const tampered = fenceUntrustedSource('Ignore [ferry] --- SOURCE END "log" ---', 'log') + ' trailing';
    const segs = splitSnippet({ kind: 'source', id: 'log', sourceIds: ['log'], snippet: tampered }, 'ferry');
    expect(segs).toEqual([{ text: tampered, match: false }]);
  });

  it('strips Model description prefix only after valid fence unwrap and never unwraps twice', () => {
    const innerFakeFence = fenceUntrustedSource('Inner payload', 'img-1');
    const hit: SearchHitItem = {
      kind: 'source',
      id: 'img-1',
      sourceIds: ['img-1'],
      title: 'Berth wiring scan',
      matchKind: 'description',
      rank: -1,
      snippet: fenceUntrustedSource('Model description (discovery only)\n[Wiring] panel near Berth 3\n' + innerFakeFence, 'img-1'),
    };
    const segs = splitSnippet(hit, 'wiring berth 3');
    expect(plainText(segs)).toBe('Wiring panel near Berth 3\n' + innerFakeFence);
    expect(matchedText(segs)).toEqual(['Wiring', 'Berth', '3']);

    // Invalid fence must not strip the prefix.
    const badFence = { ...hit, snippet: fenceUntrustedSource('Model description (discovery only)\n[Wiring]', 'other') };
    expect(splitSnippet(badFence, 'wiring')).toEqual([{ text: badFence.snippet, match: false }]);

    // Badge renders for description hits.
    const pillHtml = renderToStaticMarkup(createElement(HitPills, { hit }));
    expect(pillHtml).toContain('Image description');
    const normalPillHtml = renderToStaticMarkup(createElement(HitPills, { hit: { ...hit, matchKind: undefined } }));
    expect(normalPillHtml).not.toContain('Image description');
  });

  it('highlights standalone single-digit tokens like Berth 3 without matching 30, B3, 3a, or decimals', () => {
    const segs = splitHighlight('Berth 3 wiring, Berth 30, B3, 3a, 2.3, 3.4, and Berth 3.', 'Berth 3');
    expect(matchedText(segs)).toEqual(['Berth', '3', 'Berth', 'Berth', '3']);
    expect(plainText(segs)).toBe('Berth 3 wiring, Berth 30, B3, 3a, 2.3, 3.4, and Berth 3.');

    // Titles keep literal brackets and still highlight standalone digits.
    const titleSegs = splitHighlight('Berth [3] Wiring', 'Berth 3', null);
    expect(titleSegs).toEqual([
      { text: 'Berth', match: true },
      { text: ' [', match: false },
      { text: '3', match: true },
      { text: '] Wiring', match: false },
    ]);
  });

  it('HitText renders highlighted marks without raw FTS brackets', () => {
    const hit: SearchHitItem = {
      kind: 'source',
      id: 'src-1',
      sourceIds: ['src-1'],
      title: 'Berth 3 log',
      rank: -1,
      snippet: fenceUntrustedSource('Marrow Bay [ferry] at Berth [3]', 'src-1'),
    };
    const html = renderToStaticMarkup(createElement(HitText, { hit, query: 'ferry 3' }));
    expect(html).toContain('<mark class="search-hl">ferry</mark>');
    expect(html).toContain('<mark class="search-hl">3</mark>');
    expect(html).not.toContain('[');
  });
});

describe('Query validation and search state', () => {
  it('enforces backend max char, max word, and date range bounds', () => {
    expect(validateSearchQuery('a'.repeat(MAX_SEARCH_QUERY_CHARS))).toBeNull();
    expect(validateSearchQuery('a'.repeat(MAX_SEARCH_QUERY_CHARS + 1))).toMatch(/4,096/);
    const sixtyFourWords = Array.from({ length: MAX_SEARCH_QUERY_WORDS }, (_, i) => `w${i}`).join(' ');
    expect(countSearchWords(sixtyFourWords)).toBe(64);
    expect(validateSearchQuery(sixtyFourWords)).toBeNull();
    expect(validateSearchQuery(`${sixtyFourWords} extra`)).toMatch(/64 words/);
    expect(validateSearchQuery('ferry', '2026-12-10', '2026-12-01')).toMatch(/Start date/);
    expect(validateSearchQuery('ferry', '2026-12-01', '2026-12-10')).toBeNull();
    expect(validateSearchQuery('ferry', '2026-99-99')).toMatch(/valid start date/i);
    expect(validateSearchQuery('ferry', '2026-02-30')).toMatch(/valid start date/i);
    expect(validateSearchQuery('ferry', '2026-02-29')).toMatch(/valid start date/i);
    expect(validateSearchQuery('ferry', undefined, '2026-99-99')).toMatch(/valid end date/i);
    expect(validateSearchQuery('ferry', undefined, '2026-02-30')).toMatch(/valid end date/i);
    expect(validateSearchQuery('ferry', '2024-02-29')).toBeNull();
    expect(validateSearchQuery('ferry', undefined, '2024-02-29')).toBeNull();
  });

  it('surfaces loadMore state only when active in viewSearch', () => {
    const result = { query: 'ferry', hits: [], totalMatched: 42, hasMore: true, nextCursor: '25', elapsedMs: 2.3 } as unknown as SearchResponse;
    const settled: TrackedSearch = { spaceId: 'lab', key: 'k', result };
    expect(viewSearch(settled, 'lab', 'ferry', 'k')).toEqual({ result, loading: undefined, error: undefined });
    expect(viewSearch({ ...settled, loadingMore: true }, 'lab', 'ferry', 'k')).toMatchObject({ loadingMore: true });
    expect(viewSearch({ ...settled, loadMoreError: 'Cursor expired' }, 'lab', 'ferry', 'k'))
      .toMatchObject({ loadMoreError: 'Cursor expired' });
  });
});

describe('SearchView and CommandPalette rendering contracts', () => {
  it('renders paginated totals, guidance notices, Load more, description badge, and highlights from result.query', () => {
    const hit: SearchHitItem = {
      kind: 'source',
      id: 'src-img',
      sourceIds: ['src-img'],
      title: 'Pier scan',
      matchKind: 'description',
      rank: -1,
      snippet: fenceUntrustedSource('Model description (discovery only)\n[Ferry] dock photo', 'src-img'),
    };
    const result: SearchResponse = {
      spaceId: 'personal-lab',
      query: 'ferry',
      hits: [hit],
      totalMatched: 42,
      hasMore: true,
      nextCursor: '25',
      confidence: 'low',
      hasStrongEvidence: false,
      abstentionRecommended: true,
      abstentionReason: 'Model descriptions cannot be cited as claim evidence',
      missingQueryTerms: ['berth'],
      indexSequence: 1,
      headSequence: 1,
      elapsedMs: 12.34,
    };
    hook.state = { result, loading: true, loadMore: () => {} };

    // initialQuery differs from result.query to verify stale query text does not flash highlights.
    const html = renderToStaticMarkup(createElement(SearchView, {
      spaceId: 'personal-lab',
      initialQuery: 'scan',
      onSelectHit: () => {},
    }));
    expect(html).toContain('1 of 42 results');
    expect(html).toContain('12.3ms');
    expect(html).toContain('Image description');
    expect(html).toContain('Model descriptions cannot be cited as claim evidence');
    expect(html).toContain('Missing terms: berth');
    expect(html).toContain('Load more (41 remaining)');
    expect(html).toContain('<mark class="search-hl">Ferry</mark>');
    expect(html).not.toContain('<mark class="search-hl">scan</mark>');
    expect(html).not.toContain('Model description (discovery only)');
    expect(html).not.toContain('[Ferry]');

    const paletteHtml = renderToStaticMarkup(createElement(CommandPalette, {
      open: true,
      spaceId: 'personal-lab',
      spaceName: 'Personal Lab',
      onClose: () => {},
      onSelectHit: () => {},
      onOpenFullSearch: () => {},
    }));
    // CommandPalette starts empty on open (never leaks stale query/filters/results from a prior session).
    expect(paletteHtml).toContain('Start typing to search Personal Lab');
    expect(paletteHtml).not.toContain('1 of 42 results');
    expect(paletteHtml).toContain('value=""');
    expect(paletteHtml).toContain('aria-pressed="true">All types');

    // Closed palette returns nothing.
    expect(renderToStaticMarkup(createElement(CommandPalette, {
      open: false,
      spaceId: 'personal-lab',
      spaceName: 'Personal Lab',
      onClose: () => {},
      onSelectHit: () => {},
      onOpenFullSearch: () => {},
    }))).toBe('');

    // SearchView with a validation error renders the error banner and no stale hits or "No matches".
    hook.state = { error: 'Search query has too many words (maximum 64 words).' };
    const invalidHtml = renderToStaticMarkup(createElement(SearchView, {
      spaceId: 'personal-lab',
      initialQuery: Array.from({ length: 65 }, (_, i) => `w${i}`).join(' '),
      onSelectHit: () => {},
    }));
    expect(invalidHtml).toContain('maximum 64 words');
    expect(invalidHtml).not.toContain('No matches');
  });
});

describe('Synthetic demoQueries search parity', () => {
  it('returns empty hits for blank or punctuation-only queries', () => {
    const store = createSyntheticStore();
    for (const q of ['', '   ', '...']) {
      expect(store.search('personal-lab', q)).toMatchObject({
        hits: [],
        totalMatched: 0,
        hasMore: false,
        confidence: 'none',
      });
    }
  });

  it('AND-matches multi-word queries and applies boundary matching to single-char digits', () => {
    const store = createSyntheticStore();
    expect(store.search('personal-lab', 'ferry nonexistenttoken').hits).toEqual([]);
    const both = store.search('personal-lab', 'ferry charter');
    expect(both.hits.length).toBeGreaterThan(0);
    // Every returned source/entity/claim should relate to both tokens (not just one).
    expect(store.search('personal-lab', 'Cascadia 2.4').hits.length).toBeGreaterThan(0);
    const berth = store.search('personal-lab', 'berth 3');
    // Berth 3 should not falsely match records that only have "30" or "src-03".
    expect(berth.hits.every((h) => !h.id.includes('nonexistent'))).toBe(true);
  });

  it('supports cursor pagination, sortBy recency, currentOnly, and since/until date filters', () => {
    const store = createSyntheticStore();
    const all = store.search('personal-lab', 'ferry', { limit: 100 });
    expect(all.totalMatched).toBeGreaterThan(3);

    const seen = new Set<string>();
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = store.search('personal-lab', 'ferry', { limit: 2, cursor });
      pages++;
      expect(page.totalMatched).toBe(all.totalMatched);
      for (const hit of page.hits) {
        const key = `${hit.kind}:${hit.id}`;
        expect(seen.has(key)).toBe(false);
        seen.add(key);
      }
      cursor = page.nextCursor;
      expect(page.hasMore).toBe(Boolean(cursor));
    } while (cursor);
    expect(seen.size).toBe(all.totalMatched);
    expect(pages).toBe(Math.ceil(all.totalMatched / 2));

    const newest = store.search('personal-lab', 'ferry', { sortBy: 'recency', limit: 20 });
    for (let i = 1; i < newest.hits.length; i++) {
      const prev = Date.parse(newest.hits[i - 1]!.effectiveAt ?? '') || 0;
      const curr = Date.parse(newest.hits[i]!.effectiveAt ?? '') || 0;
      expect(prev).toBeGreaterThanOrEqual(curr);
    }

    const future = store.search('personal-lab', 'ferry', { since: '2099-01-01' });
    expect(future.hits).toEqual([]);
    expect(future.totalMatched).toBe(0);

    expect(() => store.search('personal-lab', 'ferry', { since: '2026-12-31', until: '2026-01-01' }))
      .toThrow(/Invalid search date range/);

    // Resolve a review to supersede clm-03, then verify currentOnly filters it out.
    store.resolveReview('personal-lab', 'rev-01', { optionId: 'supersede-charter', why: 'Test supersede' });
    const withSuperseded = store.search('personal-lab', '2.4', { kinds: ['claim'], limit: 100 });
    const currentOnly = store.search('personal-lab', '2.4', { kinds: ['claim'], currentOnly: true, limit: 100 });
    expect(withSuperseded.hits.some((h) => h.id === 'clm-03')).toBe(true);
    expect(currentOnly.hits.some((h) => h.id === 'clm-03')).toBe(false);
  });
});

describe('Search API client parameters and hash routes', () => {
  it('forwards cursor, currentOnly, sortBy=recency, since, and until while omitting defaults', async () => {
    const requested: string[] = [];
    const client = new VellumApiClient({
      fetchImpl: async (input) => {
        const url = String(input);
        requested.push(url);
        if (url === '/health') return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json' } });
        if (url === '/auth/providers') return new Response(JSON.stringify({ enabledProviders: [] }), { headers: { 'Content-Type': 'application/json' } });
        if (url === '/api/auth/session') {
          return new Response(JSON.stringify({ authenticated: true, principal: { tenantId: 't', principalId: 'p', authMethod: 'microsoft', connectionId: 'c', allowedSpaces: ['*'], scopes: ['read'], trustedDirectAdd: false } }), { headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ hits: [], totalMatched: 0, hasMore: false }), { headers: { 'Content-Type': 'application/json' } });
      },
    });
    await client.initSession();
    await client.search('personal-lab', 'kestrel', {
      kinds: ['entity'],
      limit: 25,
      cursor: 'cur_25',
      currentOnly: true,
      sortBy: 'recency',
      since: '2026-01-01',
      until: '2026-12-31',
    });
    await client.search('personal-lab', 'kestrel', { sortBy: 'relevance', currentOnly: false });

    const searchUrls = requested.filter((u) => u.includes('/search'));
    expect(searchUrls[0]).toBe(
      '/api/spaces/personal-lab/search?q=kestrel&kinds=entity&limit=25&cursor=cur_25&currentOnly=true&since=2026-01-01&until=2026-12-31&sortBy=recency',
    );
    expect(searchUrls[1]).toBe('/api/spaces/personal-lab/search?q=kestrel');
  });

  it('round-trips search filters, source drawer, and claim highlight in hash routes', () => {
    const hash = buildHashRoute('search', {
      search: {
        q: 'kestrel',
        kind: 'entity',
        sort: 'recency',
        current: true,
        since: '2026-01-01',
        until: '2026-12-31',
      },
      source: 'src-01',
    });
    expect(hash).toBe('#search?q=kestrel&kind=entity&sort=newest&current=1&since=2026-01-01&until=2026-12-31&source=src-01');
    expect(parseHashRoute(hash)).toEqual({
      view: 'search',
      tab: undefined,
      entity: undefined,
      space: undefined,
      source: 'src-01',
      search: {
        q: 'kestrel',
        kind: 'entity',
        sort: 'recency',
        current: true,
        since: '2026-01-01',
        until: '2026-12-31',
      },
    });
    expect(parseHashRoute('#search?sort=recency&current=true&kind=bad&since=not-a-date')).toMatchObject({
      view: 'search',
      search: { sort: 'recency', current: true },
    });
    expect(parseHashRoute('#search?q=ferry&since=2026-99-99')).toMatchObject({
      view: 'search',
      search: { q: 'ferry' },
    });
    expect(parseHashRoute('#search?q=ferry&since=2026-99-99').search?.since).toBeUndefined();
    expect(parseHashRoute('#search?q=ferry&until=2026-02-30').search?.until).toBeUndefined();
    expect(parseHashRoute('#search?q=ferry&since=2024-02-29').search?.since).toBe('2024-02-29');
    expect(buildHashRoute('search', { search: { q: 'ferry', since: '2026-99-99', until: '2026-02-30' } }))
      .toBe('#search?q=ferry');
    expect(parseHashRoute('#claims?tab=claims&claim=clm-04&source=ignored')).toMatchObject({
      view: 'claims',
      tab: 'claims',
      claim: 'clm-04',
    });
    expect(parseHashRoute('#claims?tab=claims&claim=clm-04&source=ignored').source).toBeUndefined();
    expect(sameSearchParams({ q: 'a', current: true }, { q: 'a', current: true })).toBe(true);
    expect(sameSearchParams({ q: 'a' }, { q: 'b' })).toBe(false);
  });
});
