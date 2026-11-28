'use client';

import { useEffect } from 'react';
import { api, ws } from '@/lib/client';
import { useBalances } from '@/stores/balances';
import { useBook } from '@/stores/book';
import { useConnection } from '@/stores/connection';
import { useMarket } from '@/stores/market';
import { useOrders } from '@/stores/orders';
import { useTrades } from '@/stores/trades';

const STALE_AFTER_MS = 10_000;

/**
 * Connects the terminal's stores to the server for one market: depth, trades and ticker streams, the private
 * stream, and the REST reads that start them off. After a reconnect the private lists are read again from REST,
 * because frames sent while the socket was down are gone. The stale flag turns on when nothing has arrived for 10 s.
 */
export function useTerminal(symbol: string): void {
  useEffect(() => {
    const client = ws();
    client.connect();
    useBook.getState().setMarket(symbol);
    useTrades.getState().reset();

    const offs = [
      client.subscribe(`depth@${symbol}`, (event) => useBook.getState().onEvent(event)),
      client.subscribe(`trade@${symbol}`, (frame) => useTrades.getState().push(frame)),
      client.subscribe(`ticker@${symbol}`, (frame) => {
        useMarket.getState().setTicker({
          market: frame.market, last: frame.last, open24h: frame.open24h, high24h: frame.high24h, low24h: frame.low24h,
          volume24h: frame.volume24h, ts: frame.ts,
        });
      }),
      client.subscribe('user', (frame) => {
        if (frame.e === 'balanceUpdate') { useBalances.getState().apply(frame); return; }
        const known = useOrders.getState().open.some((order) => order.orderId === frame.orderId);
        // An order this page has not listed yet (placed in another tab, or just now): read the list.
        if (!known && (frame.status === 'OPEN' || frame.status === 'PARTIALLY_FILLED' || frame.status === 'NEW')) void useOrders.getState().load();
        else useOrders.getState().apply(frame);
      }),
    ];

    let cancelled = false;
    void api.recentTrades(symbol).then(({ trades }) => { if (!cancelled) useTrades.getState().setHistory(trades); })
      .catch(() => { if (!cancelled) useTrades.getState().setHistory([]); });
    void useBalances.getState().load();
    void useOrders.getState().load();

    // A drop followed by 'open' means we reconnected: read the lists again, since frames sent meanwhile are gone.
    let dropped = false;
    const offReconnect = client.onStatusChange((status) => {
      if (status === 'reconnecting') dropped = true;
      if (status === 'open' && dropped) {
        dropped = false;
        void useBalances.getState().load();
        void useOrders.getState().load();
        void api.recentTrades(symbol).then(({ trades }) => useTrades.getState().setHistory(trades)).catch(() => undefined);
      }
    });

    const stale = setInterval(() => useConnection.getState().set({ stale: client.isStale(STALE_AFTER_MS) }), 1000);

    return () => {
      cancelled = true;
      clearInterval(stale);
      offReconnect();
      for (const off of offs) off();
    };
  }, [symbol]);
}
