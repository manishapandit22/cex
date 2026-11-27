import { OrderStatus, type Command, type RejectCode, type EngineReply, type Event, type OrderResponse } from '@cex/types';

/** Commands that produce no events (an unknown market to halt, a malformed MARKET_CONFIG) changed nothing. */
export const NO_EFFECT = 'INVALID_PAYLOAD';

function text(data: Record<string, unknown>, key: string): string | undefined {
  const value = data[key];
  return typeof value === 'string' ? value : undefined;
}

/** The order state the command leaves behind for the order it names, read from its own events. */
function orderOutcome(orderId: string, events: Event[]): OrderResponse | undefined {
  let outcome: OrderResponse | undefined;
  for (const event of events) {
    if (text(event.data, 'orderId') !== orderId) continue;
    const filledQuantity = text(event.data, 'filledQuantity') ?? outcome?.filledQuantity ?? '0';
    switch (event.type) {
      case 'ORDER_ACCEPTED':
        outcome = { orderId, status: OrderStatus.NEW, filledQuantity: '0' };
        break;
      case 'ORDER_PLACED':
      case 'ORDER_UPDATED': {
        const status = text(event.data, 'status') as OrderStatus | undefined;
        outcome = { orderId, status: status ?? OrderStatus.OPEN, filledQuantity };
        break;
      }
      case 'ORDER_CANCELLED':
        outcome = { orderId, status: OrderStatus.CANCELLED, filledQuantity };
        break;
      case 'ORDER_REJECTED': {
        const code = text(event.data, 'rejectCode');
        outcome = { orderId, status: OrderStatus.REJECTED, filledQuantity: '0', ...(code ? { rejectCode: code as RejectCode } : {}) };
        break;
      }
      default:
        break;
    }
  }
  return outcome;
}

function balanceOutcome(command: Command, events: Event[]): EngineReply['balance'] {
  const asset = typeof command.payload.asset === 'string' ? command.payload.asset : undefined;
  const update = events.find((event) => event.type === 'BALANCE_UPDATED'
    && (command.userId === undefined || event.data.userId === command.userId)
    && (asset === undefined || event.data.asset === asset));
  if (!update) return undefined;
  return { asset: String(update.data.asset), available: String(update.data.available), locked: String(update.data.locked) };
}

/**
 * Builds the engine.replies entry for one command from the events it produced (or, for a duplicate,
 * the events it produced the first time), so a duplicate always gets the original answer.
 */
export function buildReply(command: Command, events: Event[], lastSeq: bigint): EngineReply {
  const engineSeq = events.length > 0 ? (events[events.length - 1] as Event).engineSeq : lastSeq.toString();
  const base = { commandId: command.commandId, engineSeq };
  const rejection = events.find((event) => event.type === 'ORDER_REJECTED' || event.type === 'COMMAND_REJECTED');
  const code = rejection ? text(rejection.data, 'rejectCode') ?? NO_EFFECT : events.length === 0 ? NO_EFFECT : undefined;

  const reply: EngineReply = { ...base, status: code === undefined ? 'OK' : 'REJECTED', ...(code === undefined ? {} : { code }) };
  // A rejected cancel leaves the order as it was, so it reports no order state.
  if (command.type === 'PLACE_ORDER' || command.type === 'CANCEL_ORDER' && code === undefined) {
    // A PLACE_ORDER's first order event is about its own order. A duplicate clientOrderId with a new orderId
    // replays the original events, so the original order is the one to report, not the payload's orderId.
    const first = command.type === 'PLACE_ORDER' ? events.find((event) => typeof event.data.orderId === 'string') : undefined;
    const orderId = first ? (first.data.orderId as string) : typeof command.payload.orderId === 'string' ? command.payload.orderId : undefined;
    const order = orderId === undefined ? undefined : orderOutcome(orderId, events);
    if (order) reply.order = order;
  } else if (command.type === 'DEPOSIT' || command.type.startsWith('WITHDRAW_')) {
    const balance = balanceOutcome(command, events);
    if (balance) reply.balance = balance;
  }
  return reply;
}
