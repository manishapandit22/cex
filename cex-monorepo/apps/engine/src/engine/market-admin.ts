import { MarketStatus, type Command } from '@cex/types';
import { Book } from '../book/index.js';
import { draft, str, type Draft } from './events.js';
import { marketSymbol, parseMarketConfig } from './payload.js';
import type { EngineState } from './state.js';
import type { MarketConfigState } from './types.js';

function statusEvent(config: MarketConfigState): Draft {
  return draft('MARKET_STATUS', {
    market: config.symbol, status: config.status, baseAsset: config.baseAsset, quoteAsset: config.quoteAsset,
    tickSize: str(config.tickSize), lotSize: str(config.lotSize), minNotional: str(config.minNotional),
    makerFeeBps: config.makerFeeBps, takerFeeBps: config.takerFeeBps,
  });
}

/** Creates a market or updates an existing one's settings. An existing book is kept as it is. */
export function configureMarket(state: EngineState, command: Command): Draft[] {
  const config = parseMarketConfig(command.payload);
  if (!config) return [];
  const existing = state.markets.get(config.symbol);
  if (existing) existing.config = config;
  else state.markets.set(config.symbol, { config, book: new Book() });
  return [statusEvent(config)];
}

/** HALT_MARKET and RESUME_MARKET. An unknown market produces no events. */
export function setMarketStatus(state: EngineState, command: Command, status: MarketStatus): Draft[] {
  const symbol = marketSymbol(command.payload);
  const market = symbol === undefined ? undefined : state.markets.get(symbol);
  if (!market) return [];
  market.config = { ...market.config, status };
  return [statusEvent(market.config)];
}
