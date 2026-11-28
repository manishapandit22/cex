import type {
  ApiErrorBody, BalanceDto, KlineDto, MarketDto, PublicTradeDto, TickerSnapshot, MoveFundsResponse, OrderDto, PlaceOrderRequest, PlaceOrderResponse, TradeDto, WalletHistoryItem,
} from '@cex/types';

export interface AdminWithdrawal { id: string; userId: string; email: string | null; asset: string; amount: string; status: string; createdAt: string; }
export interface AuditEntry { id: string; actorId: string | null; action: string; meta: Record<string, unknown>; createdAt: string; }

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Optional page parameters; undefined means "not set" and is left out of the URL. */
export interface PageQuery { [key: string]: string | number | undefined; market?: string | undefined; cursor?: string | undefined; limit?: number | undefined; }

export interface ApiClientOptions {
  /** Origin of the gateway, e.g. http://localhost:4000. Empty means same origin. */
  baseUrl: string;
  fetchFn?: typeof fetch;
  /** Reads a cookie by name; defaults to document.cookie. The CSRF token is readable on purpose. */
  readCookie?: (name: string) => string | undefined;
  /** Called when the session cannot be refreshed: send the user to sign in. */
  onSessionLost?: () => void;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'DELETE' | 'PATCH';
  body?: unknown;
  query?: { [key: string]: string | number | undefined };
  /** False for the endpoints that create or renew a session: a 401 from them is an answer, not an expired token. */
  auth?: boolean;
}

function cookieFromDocument(name: string): string | undefined {
  if (typeof document === 'undefined') return undefined;
  const match = document.cookie.split('; ').find((entry) => entry.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : undefined;
}

/**
 * Typed fetch wrapper for the gateway. The access token lives only in memory (a reload gets a new one from the
 * refresh cookie). A 401 on an authenticated call triggers one refresh, shared by every call that fails at once,
 * then one retry; if the refresh fails the session is over.
 */
export class ApiClient {
  private accessToken: string | null = null;
  private refreshing: Promise<boolean> | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly readCookie: (name: string) => string | undefined;

  constructor(private readonly options: ApiClientOptions) {
    this.fetchFn = options.fetchFn ?? ((...args) => fetch(...args));
    this.readCookie = options.readCookie ?? cookieFromDocument;
  }

  setAccessToken(token: string | null): void { this.accessToken = token; }
  getAccessToken(): string | null { return this.accessToken; }

  private url(path: string, query: RequestOptions['query']): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined) params.set(key, String(value));
    const text = params.toString();
    return `${this.options.baseUrl}/api/v1${path}${text ? `?${text}` : ''}`;
  }

  private async send(path: string, options: RequestOptions, headers: Record<string, string> = {}): Promise<Response> {
    const auth = options.auth !== false;
    return this.fetchFn(this.url(path, options.query), {
      method: options.method ?? 'GET',
      credentials: 'include',
      headers: {
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(auth && this.accessToken ? { authorization: `Bearer ${this.accessToken}` } : {}),
        ...headers,
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    });
  }

  /** One refresh at a time: callers that fail together wait for the same attempt. */
  refresh(): Promise<boolean> {
    this.refreshing ??= (async () => {
      try {
        const csrf = this.readCookie('csrfToken');
        const response = await this.send('/auth/refresh', { method: 'POST', auth: false }, csrf ? { 'x-csrf-token': csrf } : {});
        if (!response.ok) return false;
        const body = (await response.json()) as { accessToken?: unknown };
        if (typeof body.accessToken !== 'string') return false;
        this.accessToken = body.accessToken;
        return true;
      } catch {
        return false;
      } finally {
        this.refreshing = null;
      }
    })();
    return this.refreshing;
  }

  async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    let response = await this.send(path, options);
    if (response.status === 401 && options.auth !== false) {
      if (await this.refresh()) {
        response = await this.send(path, options);
      } else {
        this.accessToken = null;
        this.options.onSessionLost?.();
      }
    }
    if (response.status === 204) return undefined as T;
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = null;
    }
    if (!response.ok) {
      const error = (body as ApiErrorBody | null)?.error;
      throw new ApiError(response.status, error?.code ?? 'HTTP_ERROR', error?.message ?? `Request failed (${response.status}).`, error?.details ?? {});
    }
    return body as T;
  }

  // ----- auth -----
  signUp(email: string, password: string): Promise<{ user: { id: string; email: string } }> {
    return this.request('/auth/signup', { method: 'POST', body: { email, password }, auth: false });
  }

  async signIn(email: string, password: string): Promise<string> {
    const { accessToken } = await this.request<{ accessToken: string }>('/auth/signin', { method: 'POST', body: { email, password }, auth: false });
    this.accessToken = accessToken;
    return accessToken;
  }

  async signOut(): Promise<void> {
    const csrf = this.readCookie('csrfToken');
    try {
      await this.send('/auth/signout', { method: 'POST', auth: false }, csrf ? { 'x-csrf-token': csrf } : {});
    } finally {
      this.accessToken = null;
    }
  }

  me(): Promise<{ user: { id: string; email: string; role: string } }> { return this.request('/auth/me'); }

  // ----- trading -----
  markets(): Promise<{ markets: MarketDto[] }> { return this.request('/markets', { auth: false }); }
  placeOrder(order: PlaceOrderRequest & { quoteQuantity?: string }): Promise<PlaceOrderResponse> {
    return this.request('/order', { method: 'POST', body: order });
  }
  cancelOrder(orderId: string, market?: string | undefined): Promise<PlaceOrderResponse> {
    return this.request(`/order/${orderId}`, { method: 'DELETE', query: { market } });
  }
  order(orderId: string): Promise<OrderDto> { return this.request(`/order/${orderId}`); }
  openOrders(market?: string | undefined): Promise<{ orders: OrderDto[] }> { return this.request('/orders/open', { query: { market } }); }
  orderHistory(query: PageQuery = {}): Promise<{ orders: OrderDto[]; nextCursor: string | null }> {
    return this.request('/orders/history', { query });
  }
  myTrades(query: PageQuery = {}): Promise<{ trades: TradeDto[]; nextCursor: string | null }> {
    return this.request('/trades/mine', { query });
  }
  balances(): Promise<{ balances: BalanceDto[] }> { return this.request('/balances'); }

  // ----- admin -----
  adminFees(): Promise<{ fees: Array<{ asset: string; total: string }> }> { return this.request('/admin/fees'); }
  adminWithdrawals(status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'COMPLETED' = 'PENDING', limit = 100): Promise<{ withdrawals: AdminWithdrawal[] }> {
    return this.request('/admin/withdrawals', { query: { status, limit } });
  }
  adminAudit(limit = 50): Promise<{ entries: AuditEntry[] }> { return this.request('/admin/audit', { query: { limit } }); }
  decideWithdrawal(id: string, decision: 'approve' | 'reject'): Promise<{ ok: true; pending: boolean }> {
    return this.request(`/admin/withdrawals/${id}/${decision}`, { method: 'POST' });
  }
  setMarketStatus(symbol: string, action: 'halt' | 'resume'): Promise<{ ok: true; pending: boolean }> {
    return this.request(`/admin/markets/${symbol}/${action}`, { method: 'POST' });
  }
  updateMarketFees(symbol: string, fees: { makerFeeBps: number; takerFeeBps: number }): Promise<{ ok: true; pending: boolean }> {
    return this.request('/admin/markets', { method: 'PATCH', body: { symbol, ...fees } });
  }

  // ----- public market data -----
  tickers(): Promise<{ tickers: TickerSnapshot[] }> { return this.request('/ticker', { auth: false }); }
  klines(market: string, interval: string, limit = 500): Promise<{ klines: KlineDto[] }> { return this.request('/klines', { auth: false, query: { market, interval, limit } }); }
  recentTrades(market: string, limit = 50): Promise<{ trades: PublicTradeDto[] }> { return this.request('/trades', { auth: false, query: { market, limit } }); }

  // ----- wallet -----
  deposit(asset: string, amount: string): Promise<MoveFundsResponse> { return this.request('/wallet/deposit', { method: 'POST', body: { asset, amount } }); }
  withdraw(asset: string, amount: string): Promise<MoveFundsResponse> { return this.request('/wallet/withdraw', { method: 'POST', body: { asset, amount } }); }
  walletHistory(query: Omit<PageQuery, 'market'> = {}): Promise<{ items: WalletHistoryItem[]; nextCursor: string | null }> {
    return this.request('/wallet/history', { query });
  }
}
