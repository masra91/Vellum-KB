import type { SearchResponse } from '@vellum/core';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { viewSearch, type SearchState, type TrackedSearch } from '../lib/useSearch';
import { SearchView } from '../views/SearchView';

const hook = vi.hoisted(() => ({ state: {} as SearchState }));
vi.mock('../lib/useSearch', async (actual) => ({
  ...await actual<typeof import('../lib/useSearch')>(),
  useSearch: () => hook.state,
}));

const result = { query: 'tide', hits: [], elapsedMs: 1 } as unknown as SearchResponse;
const settled: TrackedSearch = { spaceId: 'lab', key: 'tide', result };

test('a refresh keeps results from the same space only, and drops an old error', () => {
  expect(viewSearch(settled, 'lab', 'tide', 'tide')).toMatchObject({ result });
  expect(viewSearch(settled, 'lab', 'tides', 'tides')).toEqual({ result, loading: true });
  expect(viewSearch(settled, 'harbor', 'tide', 'other')).toEqual({ result: undefined, loading: true });
  expect(viewSearch({ spaceId: 'lab', key: 'tide', error: 'Failed' }, 'lab', 'tides', 'tides'))
    .toEqual({ result: undefined, loading: true });
  expect(viewSearch(settled, 'lab', '  ', 'empty')).toEqual({});
});

const render = (state: SearchState) => {
  hook.state = state;
  return renderToStaticMarkup(createElement(SearchView,
    { spaceId: 'lab', initialQuery: 'tide', onSelectHit: () => {} }));
};

test('empty results offer a way back, without blanking while they refresh', () => {
  for (const state of [{ result }, { result, loading: true }]) {
    const html = render(state);
    expect(html).toContain('Clear search');
    expect(html).not.toContain('Searching…');
    expect(html).not.toContain('Show all kinds');
  }
  expect(render({ loading: true })).toContain('Searching…');
  const failed = render({ error: 'Search is unavailable' });
  expect(failed).toContain('Search is unavailable');
  expect(failed).not.toContain('No matches');
});
