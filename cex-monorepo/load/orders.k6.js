// NOT YET RUN: k6 is not installed here and the stack needs Docker. Written to the plan in cex.md Phase 18 step 5.
//
// 3,000 order requests per second for 10 minutes from 500 users, against the gateway.
//
//   1. Start the whole stack (see documentation/chaos.md, "Starting a run") and seed the database.
//      Start the gateway with RATE_LIMIT_IP_PER_SEC=100000, because one load generator is one address and the
//      default (100 requests a second per address) would answer almost everything with 429. Leave the per-user
//      order limit (20 a second) alone: 3,000 a second over 500 users is 6 each, well inside it.
//   2. Create and fund the users, which also writes their ids to load/users.json (sign-up and sign-in through the API
//      are limited to 5 a minute per address, so the script mints its own access tokens instead):
//        npm run load:users -- --count 500 --usdt 1000000 --base 5000
//   3. k6 run -e BASE_URL=http://localhost:4000 -e JWT_ACCESS_SECRET=<the gateway's secret> load/orders.k6.js
//
// Each virtual user signs in once, then places limit orders on both sides of a narrow band around the middle so
// that orders rest and cross, and cancels a share of what it placed. Results to record in documentation/perf.md:
// p50/p95/p99 of `order_latency`, the error rate, engine CPU and queue length (XLEN engine.commands), DB worker lag.

import http from 'k6/http';
import { sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import crypto from 'k6/crypto';
import encoding from 'k6/encoding';

const BASE = __ENV.BASE_URL || 'http://localhost:4000';
const API = `${BASE}/api/v1`;
const USERS = Number(__ENV.USERS || JSON.parse(open('./users.json')).length);
const RATE = Number(__ENV.RATE || 3000);
const DURATION = __ENV.DURATION || '10m';
const SECRET = __ENV.JWT_ACCESS_SECRET;
if (!SECRET) throw new Error('Set JWT_ACCESS_SECRET to the secret the gateway under test uses.');
const USER_IDS = JSON.parse(open('./users.json')); // written by `npm run load:users`
const MARKET = __ENV.MARKET || 'SOL_USDT';
const MID = 142_00; // in hundredths: 142.00

export const orderLatency = new Trend('order_latency', true);
export const accepted = new Counter('orders_accepted'); // 201
export const pending = new Counter('orders_pending'); // 202: the engine answered slowly
export const rejected = new Counter('orders_rejected'); // 422: a business rejection, which is a correct answer
export const failed = new Rate('order_failures'); // anything else: 5xx, 429, network

export const options = {
  scenarios: {
    orders: {
      executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: DURATION,
      preAllocatedVUs: USERS, maxVUs: USERS * 2,
    },
  },
  thresholds: {
    // Section 1.6 targets are set in the plan; these are the gates this script enforces. Tighten to the plan's figures.
    order_failures: ['rate<0.01'],
    order_latency: ['p(95)<250', 'p(99)<500'],
  },
};

const tokens = {};

// An HS256 access token for one of the load users, valid for two hours, signed the way the gateway signs them.
function token(user) {
  if (tokens[user]) return tokens[user];
  const part = (value) => encoding.b64encode(JSON.stringify(value), 'rawurl');
  const unsigned = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ sub: USER_IDS[user], role: 'USER', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 7200 })}`;
  tokens[user] = `${unsigned}.${crypto.hmac('sha256', SECRET, unsigned, 'base64rawurl')}`;
  return tokens[user];
}

const price = () => {
  const ticks = Math.floor(Math.random() * 21) - 10; // ten ticks either side
  const hundredths = MID + ticks;
  return String(hundredths * 1_000_000); // scaled: 1 hundredth = 0.01 = 1_000_000
};

export default function () {
  const user = (__VU - 1) % USERS;
  const t = token(user);
  if (!t) { failed.add(1); sleep(1); return; }
  const side = Math.random() < 0.5 ? 'BUY' : 'SELL';
  const body = JSON.stringify({ market: MARKET, side, type: 'LIMIT', price: price(), quantity: String(1_000_000 * (1 + Math.floor(Math.random() * 20))), clientOrderId: `k6-${__VU}-${__ITER}` });
  const res = http.post(`${API}/order`, body, { headers: { 'content-type': 'application/json', authorization: `Bearer ${t}` }, tags: { name: 'place_order' } });
  orderLatency.add(res.timings.duration);
  if (res.status === 201) accepted.add(1);
  else if (res.status === 202) pending.add(1);
  else if (res.status === 422) rejected.add(1);
  failed.add(res.status !== 201 && res.status !== 202 && res.status !== 422);

  // Cancel about a fifth of what rests, so books stay a realistic size.
  if (res.status === 201 && Math.random() < 0.2) {
    const id = res.json('orderId');
    http.del(`${API}/order/${id}?market=${MARKET}`, null, { headers: { authorization: `Bearer ${t}` }, tags: { name: 'cancel_order' } });
  }
}
