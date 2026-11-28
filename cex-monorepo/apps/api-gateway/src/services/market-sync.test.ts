import { describe, expect, it } from 'vitest';
import type { Command } from '@cex/types';
import { amt } from '../../../engine/src/test-utils/harness.js';
import { InProcessEngine } from '../test-utils/in-process-engine.js';
import { syncMarketsToEngine } from './market-sync.js';
import type { MarketConfigCache } from './market-config-cache.js';
import type { EngineSender } from './order-service.js';
import type { MarketRow } from './trading-repo.js';

const market = (symbol: string, over: Partial<MarketRow> = {}): MarketRow => {
  const [baseAsset = '', quoteAsset = ''] = symbol.split('_');
  return { symbol, baseAsset, quoteAsset, tickSize: BigInt(amt('0.01')), lotSize: BigInt(amt('0.001')), minNotional: BigInt(amt('1')), makerFeeBps: 8, takerFeeBps: 10, status: 'ACTIVE', ...over };
};
const cache = (...rows: MarketRow[]): MarketConfigCache => ({ list: () => rows }) as unknown as MarketConfigCache;

describe('syncMarketsToEngine', () => {
  it('teaches a fresh engine every market Postgres has, so orders are no longer rejected as MARKET_NOT_ACTIVE', async () => {
    const engine = new InProcessEngine();
    expect(engine.state.markets.size).toBe(0);
    const result = await syncMarketsToEngine(engine, cache(market('SOL_USDT'), market('BTC_USDT', { lotSize: 100_000n, makerFeeBps: 5 }), market('ETH_USDT', { status: 'HALTED' })));
    expect(result).toEqual({ sent: ['SOL_USDT', 'BTC_USDT', 'ETH_USDT'], failed: [] });
    expect([...engine.state.markets.keys()].sort()).toEqual(['BTC_USDT', 'ETH_USDT', 'SOL_USDT']);
    expect(engine.state.markets.get('BTC_USDT')!.config).toMatchObject({ lotSize: 100_000n, makerFeeBps: 5, status: 'ACTIVE' });
    expect(engine.state.markets.get('ETH_USDT')!.config.status).toBe('HALTED'); // a halt in Postgres is a halt in the engine
  });

  it('is safe to repeat: settings are replaced and resting orders are kept', async () => {
    const engine = new InProcessEngine();
    await syncMarketsToEngine(engine, cache(market('SOL_USDT')));
    await engine.run({ type: 'DEPOSIT', userId: 'u1', payload: { asset: 'USDT', amount: amt('1000') } });
    await engine.run({ type: 'PLACE_ORDER', userId: 'u1', payload: { orderId: 'o1', market: 'SOL_USDT', side: 'BUY', type: 'LIMIT', price: amt('100'), quantity: amt('1'), postOnly: false, ioc: false } });
    expect(engine.state.markets.get('SOL_USDT')!.book.size).toBe(1);
    await syncMarketsToEngine(engine, cache(market('SOL_USDT', { makerFeeBps: 3 })));
    expect(engine.state.markets.get('SOL_USDT')!.book.size).toBe(1);
    expect(engine.state.markets.get('SOL_USDT')!.config.makerFeeBps).toBe(3);
  });

  it('keeps going when one market fails, and says which', async () => {
    const seen: string[] = [];
    const flaky: EngineSender = {
      send: async (command: Command) => {
        const symbol = String(command.payload.symbol);
        seen.push(symbol);
        if (symbol === 'BAD_USDT') throw new Error('queue full');
        if (symbol === 'ODD_USDT') return { status: 'REPLIED', reply: { commandId: command.commandId, engineSeq: '1', status: 'REJECTED', code: 'INVALID_PAYLOAD' } };
        return { status: 'PENDING', commandId: command.commandId };
      },
    };
    const result = await syncMarketsToEngine(flaky, cache(market('BAD_USDT'), market('ODD_USDT'), market('OK_USDT')));
    expect(seen).toEqual(['BAD_USDT', 'ODD_USDT', 'OK_USDT']);
    expect(result.sent).toEqual(['OK_USDT']); // a slow engine still has the command queued
    expect(result.failed).toEqual([{ symbol: 'BAD_USDT', reason: 'queue full' }, { symbol: 'ODD_USDT', reason: 'INVALID_PAYLOAD' }]);
  });

  it('does nothing when there are no markets', async () => {
    expect(await syncMarketsToEngine(new InProcessEngine(), cache())).toEqual({ sent: [], failed: [] });
  });
});
