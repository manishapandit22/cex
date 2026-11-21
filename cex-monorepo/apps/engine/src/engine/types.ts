import type { Event, MarketStatus, OrderType, Side } from '@cex/types';

/** A validated, typed PLACE_ORDER payload. Scaled amounts are bigint; absent fields are undefined. */
export interface PlaceOrderInput {
  orderId: string;
  userId: string;
  market: string;
  side: Side;
  type: OrderType;
  price: bigint | undefined;
  quantity: bigint | undefined;
  quoteQuantity: bigint | undefined;
  clientOrderId: string | undefined;
  postOnly: boolean;
  ioc: boolean;
}

export interface MarketConfigState {
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  tickSize: bigint;
  lotSize: bigint;
  minNotional: bigint;
  makerFeeBps: number;
  takerFeeBps: number;
  status: MarketStatus;
}

/**
 * Supplied by the caller so that process() stays pure.
 * `engineSeq` is the sequence number given to the first event of this command; later events
 * of the same command take the following numbers.
 */
export interface ProcessContext {
  engineSeq: bigint;
  now: number;
}

export interface ProcessResult {
  events: Event[];
  /** True when the command was already applied and the original events are returned unchanged. */
  replayed: boolean;
}
