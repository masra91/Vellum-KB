import { useEffect, useState } from 'react';
import type { SearchHitItem, SearchResponse } from '@vellum/core';
import { vellumClient } from '../api/client';
import { errorMessage, isAbortError } from './errors';

export type ResultKind = 'all' | SearchHitItem['kind'];

interface SearchState {
  result?: SearchResponse;
  loading?: boolean;
  error?: string;
}

const idle: SearchState = {};

export function useSearch(spaceId: string, query: string, kind: ResultKind, limit: number, fallback: string) {
  const [state, setState] = useState<SearchState>(idle);

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setState(idle);
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    setState({ loading: true });
    const timer = window.setTimeout(async () => {
      try {
        const kinds = kind === 'all' ? undefined : [kind];
        const result = await vellumClient.search(spaceId, trimmed, { kinds, limit, signal });
        if (!signal.aborted) setState({ result });
      } catch (err) {
        if (!signal.aborted) setState(isAbortError(err) ? idle : { error: errorMessage(err, fallback) });
      }
    }, 35);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [spaceId, query, kind, limit, fallback]);

  return state;
}
