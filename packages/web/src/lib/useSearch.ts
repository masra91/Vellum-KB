import { useCallback, useEffect, useRef, useState } from 'react';
import type { SearchHitItem, SearchResponse } from '@vellum/core';
import { isoTime } from '../../../core/src/webSource.js';
import { vellumClient } from '../api/client';
import { errorMessage, isAbortError } from './errors';

export type ResultKind = 'all' | SearchHitItem['kind'];
export type SearchSortBy = 'relevance' | 'recency';

export interface SearchFilterOptions {
  sortBy?: SearchSortBy;
  currentOnly?: boolean;
  since?: string;
  until?: string;
}

export const SEARCH_PAGE_LIMIT = 25;
export const MAX_SEARCH_QUERY_CHARS = 4096;
export const MAX_SEARCH_QUERY_WORDS = 64;

export interface SearchState {
  result?: SearchResponse;
  loading?: boolean;
  loadingMore?: boolean;
  error?: string;
  loadMoreError?: string;
  loadMore?: () => void;
}

/** The request a state answers. A result only carries over to a newer request in the same space. */
export interface TrackedSearch extends SearchState {
  spaceId: string;
  key: string;
}

const idle: TrackedSearch = { spaceId: '', key: '' };
const UPDATING_DELAY_MS = 150;
const WORD_RE = /[\p{L}\p{N}\p{Co}]+/gu;

export function countSearchWords(query: string): number {
  return (query.match(WORD_RE) ?? []).length;
}

function parseDateBound(value: string): number | null {
  try {
    return isoTime(value);
  } catch {
    return null;
  }
}

/** Validate query bounds and date range client-side before sending a request that would HTTP 400. */
export function validateSearchQuery(query: string, since?: string, until?: string): string | null {
  const trimmed = query.trim();
  if (trimmed.length > MAX_SEARCH_QUERY_CHARS) {
    return `Search query is too long (maximum ${MAX_SEARCH_QUERY_CHARS.toLocaleString('en-US')} characters).`;
  }
  if (trimmed && countSearchWords(trimmed) > MAX_SEARCH_QUERY_WORDS) {
    return `Search query has too many words (maximum ${MAX_SEARCH_QUERY_WORDS} words).`;
  }
  const sinceTrimmed = since?.trim();
  const untilTrimmed = until?.trim();
  const from = sinceTrimmed ? parseDateBound(sinceTrimmed) : undefined;
  if (sinceTrimmed && from === null) {
    return 'Enter a valid start date.';
  }
  const to = untilTrimmed ? parseDateBound(untilTrimmed) : undefined;
  if (untilTrimmed && to === null) {
    return 'Enter a valid end date.';
  }
  if (from !== undefined && from !== null && to !== undefined && to !== null && from > to) {
    return 'Start date must be on or before the end date.';
  }
  return null;
}

/** What to show while the latest request has not yet reached state. */
export function viewSearch(state: TrackedSearch, spaceId: string, query: string, key: string): SearchState {
  if (!query.trim()) return {};
  if (state.key === key) {
    const view: SearchState = { result: state.result, loading: state.loading, error: state.error };
    if (state.loadingMore) view.loadingMore = true;
    if (state.loadMoreError) view.loadMoreError = state.loadMoreError;
    return view;
  }
  return { result: state.spaceId === spaceId ? state.result : undefined, loading: true };
}

export function useSearch(
  spaceId: string,
  query: string,
  kind: ResultKind,
  limit: number,
  fallback: string,
  filters?: SearchFilterOptions,
): SearchState {
  const [state, setState] = useState(idle);
  const stateRef = useRef(state);
  stateRef.current = state;
  const moreAbortRef = useRef<AbortController | null>(null);

  const sortBy: SearchSortBy = filters?.sortBy ?? 'relevance';
  const currentOnly = Boolean(filters?.currentOnly);
  const since = filters?.since?.trim() || undefined;
  const until = filters?.until?.trim() || undefined;

  const trimmed = query.trim();
  const validationError = trimmed ? validateSearchQuery(trimmed, since, until) : null;
  const key = JSON.stringify([spaceId, trimmed, kind, limit, sortBy, currentOnly, since ?? '', until ?? '']);
  const keyRef = useRef(key);
  keyRef.current = key;

  useEffect(() => {
    moreAbortRef.current?.abort();
    moreAbortRef.current = null;

    if (!trimmed || validationError) {
      setState(idle);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    setState((prev) => ({
      spaceId, key, loading: true, result: prev.spaceId === spaceId ? prev.result : undefined,
    }));
    const timer = window.setTimeout(async () => {
      try {
        const kinds = kind === 'all' ? undefined : [kind];
        const result = await vellumClient.search(spaceId, trimmed, {
          kinds, limit, sortBy, currentOnly: currentOnly || undefined, since, until, signal,
        });
        if (!signal.aborted) setState({ spaceId, key, result });
      } catch (err) {
        if (!signal.aborted) {
          setState(isAbortError(err) ? idle : { spaceId, key, error: errorMessage(err, fallback) });
        }
      }
    }, 35);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
      moreAbortRef.current?.abort();
      moreAbortRef.current = null;
    };
  }, [spaceId, trimmed, validationError, kind, limit, sortBy, currentOnly, since, until, fallback, key]);

  const loadMore = useCallback(() => {
    const current = stateRef.current;
    if (
      validationError ||
      current.key !== keyRef.current ||
      current.loading ||
      current.loadingMore ||
      !current.result?.hasMore ||
      !current.result.nextCursor
    ) {
      return;
    }

    const requestKey = current.key;
    const cursor = current.result.nextCursor;
    moreAbortRef.current?.abort();
    const controller = new AbortController();
    moreAbortRef.current = controller;
    const { signal } = controller;

    setState((prev) => (prev.key === requestKey ? { ...prev, loadingMore: true, loadMoreError: undefined } : prev));

    void (async () => {
      try {
        const kinds = kind === 'all' ? undefined : [kind];
        const nextPage = await vellumClient.search(spaceId, trimmed, {
          kinds, limit, cursor, sortBy, currentOnly: currentOnly || undefined, since, until, signal,
        });
        if (signal.aborted || keyRef.current !== requestKey) return;
        setState((prev) => {
          if (prev.key !== requestKey || !prev.result) return prev;
          const seen = new Set(prev.result.hits.map((h) => `${h.kind}-${h.id}`));
          const merged = [...prev.result.hits];
          for (const hit of nextPage.hits) {
            const idKey = `${hit.kind}-${hit.id}`;
            if (seen.has(idKey)) continue;
            seen.add(idKey);
            merged.push(hit);
          }
          return {
            ...prev,
            loadingMore: false,
            loadMoreError: undefined,
            result: {
              ...prev.result,
              hits: merged,
              totalMatched: nextPage.totalMatched,
              hasMore: nextPage.hasMore,
              nextCursor: nextPage.nextCursor,
              elapsedMs: nextPage.elapsedMs,
            },
          };
        });
      } catch (err) {
        if (signal.aborted || isAbortError(err) || keyRef.current !== requestKey) return;
        setState((prev) => (prev.key === requestKey
          ? { ...prev, loadingMore: false, loadMoreError: errorMessage(err, 'Unable to load more results.') }
          : prev));
      } finally {
        if (moreAbortRef.current === controller) moreAbortRef.current = null;
      }
    })();
  }, [spaceId, trimmed, validationError, kind, limit, sortBy, currentOnly, since, until]);

  if (validationError) return { error: validationError };
  const viewed = viewSearch(state, spaceId, query, key);
  if (viewed.result?.hasMore && viewed.result.nextCursor && state.key === key) {
    return { ...viewed, loadMore };
  }
  return viewed;
}

/** True once a refresh is slow enough to mention, so fast answers do not flash a status. */
export function useSlowRefresh(refreshing: boolean) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!refreshing) return;
    const timer = window.setTimeout(() => setSlow(true), UPDATING_DELAY_MS);
    return () => {
      window.clearTimeout(timer);
      setSlow(false);
    };
  }, [refreshing]);
  return refreshing && slow;
}
