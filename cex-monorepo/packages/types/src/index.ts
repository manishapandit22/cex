export enum Side { BUY = 'BUY', SELL = 'SELL' }
export enum OrderType { LIMIT = 'LIMIT', MARKET = 'MARKET' }
export enum OrderStatus { NEW = 'NEW', REJECTED = 'REJECTED', OPEN = 'OPEN', PARTIALLY_FILLED = 'PARTIALLY_FILLED', FILLED = 'FILLED', CANCELLED = 'CANCELLED' }
export enum MarketStatus { ACTIVE = 'ACTIVE', HALTED = 'HALTED', DELISTED = 'DELISTED' }
export enum RejectCode { INSUFFICIENT_FUNDS = 'INSUFFICIENT_FUNDS', MARKET_NOT_ACTIVE = 'MARKET_NOT_ACTIVE', INVALID_TICK = 'INVALID_TICK', INVALID_LOT = 'INVALID_LOT', BELOW_MIN_NOTIONAL = 'BELOW_MIN_NOTIONAL', INVALID_FLAGS = 'INVALID_FLAGS', POST_ONLY_WOULD_CROSS = 'POST_ONLY_WOULD_CROSS', SELF_TRADE = 'SELF_TRADE', DUPLICATE_ORDER = 'DUPLICATE_ORDER', ORDER_NOT_FOUND = 'ORDER_NOT_FOUND', NOT_OWNER = 'NOT_OWNER' }
export type CommandType = 'PLACE_ORDER' | 'CANCEL_ORDER' | 'DEPOSIT' | 'WITHDRAW_REQUEST' | 'WITHDRAW_COMPLETE' | 'WITHDRAW_REJECT' | 'MARKET_CONFIG' | 'HALT_MARKET' | 'RESUME_MARKET';
export type EventType = 'ORDER_ACCEPTED' | 'ORDER_REJECTED' | 'ORDER_PLACED' | 'ORDER_UPDATED' | 'ORDER_CANCELLED' | 'TRADE' | 'BALANCE_UPDATED' | 'DEPTH_DELTA' | 'MARKET_STATUS' | 'COMMAND_REJECTED';
export interface Command { commandId: string; type: CommandType; userId?: string; ts: number; payload: Record<string, string | boolean>; }
export interface Event { engineSeq: string; commandId: string; type: EventType; ts: number; data: Record<string, unknown>; }
export interface MarketConfig { symbol: string; baseAsset: string; quoteAsset: string; tickSize: string; lotSize: string; minNotional: string; makerFeeBps: number; takerFeeBps: number; status: MarketStatus; }
export interface PlaceOrderRequest { market: string; side: Side; type: OrderType; price?: string; quantity?: string; quoteQuantity?: string; clientOrderId?: string; postOnly?: boolean; ioc?: boolean; }
export interface OrderResponse { orderId: string; status: OrderStatus; filledQuantity: string; rejectCode?: RejectCode; }
export interface ApiErrorResponse { code: string; message: string; requestId: string; }

/** Redis stream and consumer-group names (Section 4.7). The only place these strings appear. */
export const STREAM = { COMMANDS: 'engine.commands', REPLIES: 'engine.replies', EVENTS: 'engine.events', DEAD: 'engine.events.dead' } as const;
export const GROUP = { ENGINE: 'engine', DBW: 'dbw', MD: 'md' } as const;
/** Every stream entry written by the engine or gateway carries its JSON body in this one field. */
export const STREAM_FIELD = 'data';

/** One entry on engine.replies per command: written by the engine runner, read by the gateway's EngineClient. */
export interface EngineReply {
  commandId: string;
  /** engineSeq of the command's last event, or the last processed seq when it produced none. */
  engineSeq: string;
  status: 'OK' | 'REJECTED';
  code?: string;
  /** PLACE_ORDER and CANCEL_ORDER. */
  order?: OrderResponse;
  /** DEPOSIT and WITHDRAW_*. */
  balance?: { asset: string; available: string; locked: string };
}

/** Redis keys and pub/sub channels (Section 4.7) other than the streams. */
export const KEY = {
  depth: (market: string): string => `depth:${market}`,
  ticker: (market: string): string => `ticker:${market}`,
  /** Market-data's own resume point (state plus the stream id it covers). */
  mdCheckpoint: 'md:checkpoint',
  marketCfg: (symbol: string): string => `marketcfg:${symbol}`,
  rl: (scope: string, id: string): string => `rl:${scope}:${id}`,
} as const;
export const CHAN = {
  depth: (market: string): string => `md:depth:${market}`,
  trade: (market: string): string => `md:trade:${market}`,
  ticker: (market: string): string => `md:ticker:${market}`,
  kline: (interval: string, market: string): string => `md:kline:${interval}:${market}`,
  user: (userId: string): string => `user:${userId}`,
} as const;

/** Candle intervals and their length in milliseconds. */
export const KLINE_INTERVALS = { '1m': 60_000, '5m': 300_000, '15m': 900_000, '1h': 3_600_000, '1d': 86_400_000 } as const;
export type KlineInterval = keyof typeof KLINE_INTERVALS;

/** JSON stored at depth:{market}. `seq` is the sequence of the last depthUpdate frame it includes. */
export interface DepthSnapshot { market: string; seq: number; bids: [string, string][]; asks: [string, string][]; }
/** JSON stored at ticker:{market}. Amounts are scaled integers as decimal strings; volume is in the base asset. */
export interface TickerSnapshot { market: string; last: string; open24h: string; high24h: string; low24h: string; volume24h: string; ts: number; }

/** Frames published on md:* and user:* channels; ws-server forwards them verbatim (Section 6.2). A level quantity of "0" removes it. */
export interface DepthUpdateFrame { e: 'depthUpdate'; seq: number; s: string; b: [string, string][]; a: [string, string][]; }
/** `m` is true when the buyer was the maker, i.e. the taker sold. */
export interface TradeFrame { e: 'trade'; s: string; p: string; q: string; t: number; m: boolean; }
export interface TickerFrame extends TickerSnapshot { e: 'ticker'; }
/** A candle, in progress (`x` false) or closed (`x` true). `t` is the open time of the candle. */
export interface KlineFrame { e: 'kline'; s: string; i: KlineInterval; t: number; o: string; h: string; l: string; c: string; v: string; x: boolean; }
export interface OrderUpdateFrame { e: 'orderUpdate'; orderId: string; market: string; status: string; filledQuantity: string; reason?: string; }
export interface BalanceUpdateFrame { e: 'balanceUpdate'; asset: string; available: string; locked: string; }

/** First frame of a depth subscription (and of every resync): the book as of `seq`. Later depthUpdate frames start at seq + 1. */
export interface DepthSnapshotFrame { e: 'depthSnapshot'; seq: number; s: string; b: [string, string][]; a: [string, string][]; }
export type WsErrorCode = 'INVALID_MESSAGE' | 'INVALID_STREAM' | 'UNAUTHENTICATED' | 'INVALID_TOKEN' | 'TOKEN_EXPIRED' | 'TOO_MANY_SUBSCRIPTIONS' | 'RESYNC_FAILED';
export interface WsErrorFrame { e: 'error'; code: WsErrorCode; message: string; }
export interface WsPongFrame { e: 'pong'; }

// ----- REST response bodies (Section 6.1). Money is a scaled integer in a decimal string; times are ISO-8601. -----
export interface ApiErrorBody { error: { code: string; message: string; details: Record<string, unknown> }; }
export interface OrderDto {
  orderId: string; clientOrderId: string | null; market: string; side: 'BUY' | 'SELL'; type: 'LIMIT' | 'MARKET';
  price: string | null; quantity: string; quoteQuantity: string | null; filledQuantity: string;
  status: 'NEW' | 'OPEN' | 'PARTIALLY_FILLED' | 'FILLED' | 'CANCELLED' | 'REJECTED';
  postOnly: boolean; ioc: boolean; rejectReason: string | null; createdAt: string; updatedAt: string;
}
export interface PlaceOrderResponse { orderId: string; status: 'PENDING' | OrderDto['status']; filledQuantity?: string; }
export interface TradeDto { tradeId: string; market: string; price: string; quantity: string; side: 'BUY' | 'SELL'; role: 'MAKER' | 'TAKER'; fee: string; orderId: string; createdAt: string; }
export interface BalanceDto { asset: string; available: string; locked: string; }
export interface MarketDto {
  symbol: string; baseAsset: string; quoteAsset: string; tickSize: string; lotSize: string; minNotional: string;
  makerFeeBps: number; takerFeeBps: number; status: MarketStatus | 'ACTIVE' | 'HALTED' | 'DELISTED';
}
export interface WalletHistoryItem { type: 'DEPOSIT' | 'WITHDRAWAL'; id: string; asset: string; amount: string; status: string; createdAt: string; }
export interface MoveFundsResponse { status: string; balance?: BalanceDto; depositId?: string; withdrawalId?: string; }
export interface KlineDto { t: number; o: string; h: string; l: string; c: string; v: string; }
export interface PublicTradeDto { tradeId: string; price: string; quantity: string; /** The taker's side. */ side: 'BUY' | 'SELL'; time: number; }
