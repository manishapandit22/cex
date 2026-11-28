import { randomUUID } from 'node:crypto';
import { marketPayload } from './admin-service.js';
import type { MarketConfigCache } from './market-config-cache.js';
import type { EngineSender } from './order-service.js';

export interface SyncResult { sent: string[]; failed: Array<{ symbol: string; reason: string }>; }

/**
 * Tells the engine about every market Postgres holds. The engine learns a market only from a MARKET_CONFIG command,
 * so a market that was seeded or created while the engine was not running would reject every order
 * (MARKET_NOT_ACTIVE) until someone edited it. Sending the settings again is harmless: the engine replaces a market's
 * settings and keeps its book. Postgres is the source of truth for settings, so it wins.
 *
 * Run on gateway start. A failure for one market is reported and does not stop the others.
 */
export async function syncMarketsToEngine(engine: EngineSender, markets: MarketConfigCache, now: () => number = Date.now): Promise<SyncResult> {
  const result: SyncResult = { sent: [], failed: [] };
  for (const market of markets.list()) {
    try {
      const reply = await engine.send({ commandId: randomUUID(), type: 'MARKET_CONFIG', ts: now(), payload: marketPayload(market) });
      // A slow engine still gets the command: it is queued and will be applied.
      if (reply.status === 'REPLIED' && reply.reply.status === 'REJECTED') result.failed.push({ symbol: market.symbol, reason: reply.reply.code ?? 'REJECTED' });
      else result.sent.push(market.symbol);
    } catch (error) {
      result.failed.push({ symbol: market.symbol, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}
