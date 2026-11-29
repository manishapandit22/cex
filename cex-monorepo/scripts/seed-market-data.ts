/**
 * NOT YET RUN against Redis (the seed it writes is tested: apps/market-data/src/market-data.test.ts).
 *
 * After the engine has been restored and the Redis streams reset, market data has no order books: the events that built
 * its mirror are gone. This rebuilds them from the engine's recovered state and writes them where market data resumes
 * from, plus the depth:{market} keys the API and the WebSocket server read, so depth is right from the first request.
 *
 *   npm run seed:market-data -- --dry-run
 *   npm run seed:market-data
 *
 * Run it after `docker compose` has brought up Redis and before market-data starts. The 24 hour statistics and the open
 * candles start empty and fill as trades happen; finished candles come from Postgres and are not affected.
 * The engine's data is only read.
 */
import { Redis } from 'ioredis';
import { loadConfig } from '@cex/config';
import { KEY, type DepthSnapshot } from '@cex/types';
import { recoverState } from '../apps/engine/src/persistence/index.js';
import { MarketData } from '../apps/market-data/src/market-data.js';

async function main(): Promise<number> {
  const config = loadConfig();
  const dryRun = process.argv.includes('--dry-run');
  const { state } = recoverState(config.ENGINE_DATA_DIR, false, undefined, true);

  const books = [...state.markets].map(([market, m]) => {
    const depth = m.book.depth(1_000_000);
    const text = (levels: Array<[bigint, bigint]>): Array<[string, string]> => levels.map(([price, quantity]) => [price.toString(), quantity.toString()]);
    return { market, bids: text(depth.bids), asks: text(depth.asks) };
  });
  const checkpoint = MarketData.checkpointFromBooks(books, state.seq);
  for (const { market, bids, asks } of books) console.log(`${market}: ${bids.length} bid levels, ${asks.length} ask levels`);
  console.log(`Engine sequence at the restore point: ${state.seq}.`);
  if (dryRun) return 0;

  const redis = new Redis(config.REDIS_URL);
  try {
    // streamId 0-0: market data re-reads engine.events from the start of the (new, empty) stream; anything at or below
    // lastEngineSeq is ignored, so nothing is counted twice.
    await redis.set(KEY.mdCheckpoint, JSON.stringify({ streamId: '0-0', state: checkpoint }));
    for (const { market, bids, asks } of books) {
      const snapshot: DepthSnapshot = {
        market, seq: 0,
        // best first: bids from the highest price down, asks from the lowest up
        bids: [...bids].sort(([a], [b]) => (BigInt(a) < BigInt(b) ? 1 : -1)).slice(0, 50),
        asks: [...asks].sort(([a], [b]) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, 50),
      };
      await redis.set(KEY.depth(market), JSON.stringify(snapshot));
    }
    console.log('Written. Start market-data now.');
    return 0;
  } finally {
    await redis.quit();
  }
}

main().then((code) => process.exit(code)).catch((error: unknown) => {
  console.error('Could not run:', error instanceof Error ? error.message : error);
  process.exit(2);
});
