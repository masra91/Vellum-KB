import { useEffect, useState } from 'react';
import type { SearchHitItem, SearchResponse } from '@vellum/core';
import { vellumClient } from '../api/client';
import { errorMessage, isAbortError } from './errors';

export type ResultKind = 'all' | SearchHitItem['kind'];

export interface SearchState {
  result?: SearchResponse;
  loading?: boolean;
  error?: string;
}

/** The request a state answers. A result only carries over to a newer request in the same space. */
export interface TrackedSearch extends SearchState {
  spaceId: string;
  key: string;
}

const idle: TrackedSearch = { spaceId: '', key: '' };
const UPDATING_DELAY_MS = 150;

/** What to show while the latest request has not yet reached state. */
export function viewSearch(state: TrackedSearch, spaceId: string, query: string, key: string): SearchState {
  if (!query.trim()) return {};
  if (state.key === key) return { result: state.result, loading: state.loading, error: state.error };
  return { result: state.spaceId === spaceId ? state.result : undefined, loading: true };
}

export function useSearch(spaceId: string, query: string, kind: ResultKind, limit: number, fallback: string) {
  const [state, setState] = useState(idle);
  const trimmed = query.trim();
  const key = JSON.stringify([spaceId, trimmed, kind, limit]);

  useEffect(() => {
    if (!trimmed) {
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
        const result = await vellumClient.search(spaceId, trimmed, { kinds, limit, signal });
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
    };
  }, [spaceId, trimmed, kind, limit, fallback, key]);

  return viewSearch(state, spaceId, query, key);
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
