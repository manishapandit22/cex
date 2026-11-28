'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { describeError } from './messages';

export interface Page<T> { items: T[]; nextCursor: string | null; }

interface PagedState<T> { items: T[]; cursor: string | null; status: 'idle' | 'loading' | 'ready' | 'error'; error: string | null; }
const empty = <T,>(): PagedState<T> => ({ items: [], cursor: null, status: 'idle', error: null });

/**
 * A list read from the server one page at a time (Section 6.1 cursors). It loads when `active` is true and again
 * whenever `resetKey` changes (a new filter), and `loadMore` appends the next page. An answer to a request made
 * for an earlier key is ignored, so a slow response cannot overwrite a newer list.
 */
export function usePaged<T>(fetchPage: (cursor: string | undefined) => Promise<Page<T>>, active: boolean, resetKey: string) {
  const [state, setState] = useState<PagedState<T>>(empty);
  const generation = useRef(0);
  const cursor = useRef<string | null>(null);
  cursor.current = state.cursor;

  const load = useCallback(async (more: boolean): Promise<void> => {
    const mine = generation.current;
    setState((current) => ({ ...current, status: 'loading', error: null }));
    try {
      const page = await fetchPage(more ? cursor.current ?? undefined : undefined);
      if (mine !== generation.current) return;
      setState((current) => ({ items: more ? [...current.items, ...page.items] : page.items, cursor: page.nextCursor, status: 'ready', error: null }));
    } catch (error) {
      if (mine === generation.current) setState((current) => ({ ...current, status: 'error', error: describeError(error) }));
    }
  }, [fetchPage]);

  useEffect(() => {
    generation.current += 1;
    setState(empty);
  }, [resetKey]);

  useEffect(() => {
    if (active && state.status === 'idle') void load(false);
  }, [active, state.status, load]);

  return { ...state, load, hasMore: state.cursor !== null };
}

/** Every page of a filtered list, for an export. Stops at `maxItems` and says whether it was cut short. */
export async function fetchAll<T>(fetchPage: (cursor: string | undefined) => Promise<Page<T>>, maxItems: number): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await fetchPage(cursor);
    items.push(...page.items);
    if (page.nextCursor === null) return { items, truncated: false };
    if (items.length >= maxItems) return { items: items.slice(0, maxItems), truncated: true };
    cursor = page.nextCursor;
  }
}
