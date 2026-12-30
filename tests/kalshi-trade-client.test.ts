import assert from "node:assert/strict";
import { test } from "node:test";
import { constants, generateKeyPairSync, verify } from "node:crypto";
import { buildKalshiOrderPayload, KalshiRequestError, KalshiTradeClient, signKalshiRequest, getKalshiTradeClient, kalshiCredentialFingerprint, type KalshiOrderInput } from "../src/lib/kalshi-trade-client.ts";

const ed = generateKeyPairSync("ed25519");
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = ed.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const cfg = { environment: "demo" as const, apiKeyId: "test-key", privateKeyPem: pem };
const timestamp = 1780000000000;
const base: KalshiOrderInput = { ticker: "KXBTC15M-EXAMPLE", action: "buy", outcome: "yes", count: "5", outcomePrice: "0.5600", clientOrderId: "intent-123" };
const ok = { order_id: "order-1", client_order_id: base.clientOrderId, fill_count: "2.50", remaining_count: "0.00", average_fill_price: "0.5500", average_fee_paid: "0.0100", ts_ms: timestamp };

test("all buy/sell and YES/NO directions map to the V2 YES book", () => {
  for (const [action, outcome, expectedSide, expectedPrice] of [
    ["buy", "yes", "bid", "0.5600"], ["buy", "no", "ask", "0.4400"],
    ["sell", "yes", "ask", "0.5600"], ["sell", "no", "bid", "0.4400"],
  ] as const) {
    const p = buildKalshiOrderPayload({ ...base, action, outcome, count: "5.25" }, 3);
    assert.deepEqual(p, { ticker: base.ticker, side: expectedSide, count: "5.25", price: expectedPrice,
      time_in_force: "immediate_or_cancel", self_trade_prevention_type: "taker_at_cross", client_order_id: base.clientOrderId,
      post_only: false, cancel_order_on_pause: true, reduce_only: action === "sell", subaccount: 3 });
  }
  assert.equal(buildKalshiOrderPayload({ ...base, outcome: "no", outcomePrice: "0.0001" }).price, "0.9999");
  assert.equal(buildKalshiOrderPayload({ ...base, outcome: "no", outcomePrice: "0.9999" }).price, "0.0001");
});

test("invalid inputs reject without clamping, rounding or sending", async () => {
  for (const change of [
    { count: "0" }, { count: "-1" }, { count: "1.001" }, { count: "1e2" },
    { outcomePrice: "1" }, { outcomePrice: "0" }, { outcomePrice: "0.12345" },
    { ticker: "../orders" }, { clientOrderId: "" }, { clientOrderId: "a".repeat(65) },
    { action: "hold" }, { outcome: "up" },
  ]) assert.throws(() => buildKalshiOrderPayload({ ...base, ...change } as KalshiOrderInput));
  assert.throws(() => buildKalshiOrderPayload(base, -1));
  assert.throws(() => buildKalshiOrderPayload(base, 0.5));
  let calls = 0;
  const client = new KalshiTradeClient(cfg, async () => { calls++; throw new Error("unexpected"); });
  await assert.rejects(client.createOrder({ ...base, count: "0" }));
  assert.equal(calls, 0);
});

test("real RSA-PSS and Ed25519 signatures verify with full pathname without query", () => {
  const message = Buffer.from(timestamp + "GET/trade-api/v2/portfolio/orders");
  for (const pair of [ed, rsa]) {
    const signature = Buffer.from(signKalshiRequest(pair.privateKey, String(timestamp), "get", "/trade-api/v2/portfolio/orders?limit=5"), "base64");
    const rsaKey = pair.privateKey.asymmetricKeyType === "rsa";
    assert.equal(verify(rsaKey ? "sha256" : null, message, rsaKey
      ? { key: pair.publicKey, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST }
      : pair.publicKey, signature), true);
  }
  const ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  assert.throws(() => signKalshiRequest(ec.privateKey, String(timestamp), "GET", "/trade-api/v2/markets"));
  assert.throws(() => new KalshiTradeClient({ ...cfg, privateKeyPem: "invalid" }));
  assert.throws(() => new KalshiTradeClient({ ...cfg, privateKeyPem: ec.privateKey.export({ type: "pkcs8", format: "pem" }).toString() }));
  assert.throws(() => new KalshiTradeClient({ ...cfg, apiKeyId: "" }));
  assert.throws(() => new KalshiTradeClient({ ...cfg, timeoutMs: 0 }));
  assert.throws(() => new KalshiTradeClient({ ...cfg, environment: "other" as "demo" }));
});

test("authenticated POST uses dedicated trading host, exact payload and actual partial fill", async () => {
  let calls = 0;
  const client = new KalshiTradeClient(cfg, async (url, init) => {
    calls++;
    assert.equal(url, "https://external-api.demo.kalshi.co/trade-api/v2/portfolio/events/orders");
    assert.equal(init?.method, "POST");
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("KALSHI-ACCESS-KEY"), cfg.apiKeyId);
    assert.equal(headers.get("KALSHI-ACCESS-TIMESTAMP"), String(timestamp));
    assert.ok(verify(null, Buffer.from(timestamp + "POST/trade-api/v2/portfolio/events/orders"), ed.publicKey,
      Buffer.from(headers.get("KALSHI-ACCESS-SIGNATURE")!, "base64")));
    assert.deepEqual(JSON.parse(String(init.body)), buildKalshiOrderPayload({ ...base, outcome: "no", outcomePrice: "0.4500" }));
    return Response.json(ok, { status: 201 });
  }, () => timestamp);
  assert.deepEqual(await client.createOrder({ ...base, outcome: "no", outcomePrice: "0.4500" }), {
    orderId: ok.order_id, clientOrderId: base.clientOrderId, fillCount: "2.50", remainingCount: "0.00",
    averageYesFillPrice: "0.5500", averageOutcomeFillPrice: "0.4500", averageFeePaid: "0.0100", timestampMs: timestamp,
  });
  assert.equal(calls, 1);
});

test("zero fills and missing price evidence never fabricate a price or fee", async () => {
  for (const count of ["0.00", "1.00"]) {
    const client = new KalshiTradeClient(cfg, async () => Response.json({
      order_id: "order-1", fill_count: count, remaining_count: "0.00", ts_ms: timestamp,
    }, { status: 201 }));
    const result = await client.createOrder(base);
    assert.equal(result.fillCount, count);
    assert.equal(result.averageYesFillPrice, null);
    assert.equal(result.averageOutcomeFillPrice, null);
    assert.equal(result.averageFeePaid, null);
  }
});

test("uncertain order responses are never automatically retried", async () => {
  for (const response of [
    () => { throw new Error("timeout"); },
    () => Response.json({ detail: "private data" }, { status: 503 }),
    () => Response.json({}, { status: 409 }),
    () => Response.json({}, { status: 429 }),
    () => Response.json({}, { status: 401 }),
    () => new Response("not JSON", { status: 201 }),
    () => Response.json({ ...ok, fill_count: "6.00" }, { status: 201 }),
    () => Response.json({ ...ok, client_order_id: "other" }, { status: 201 }),
    () => Response.json({ ...ok, average_fill_price: "1.1000" }, { status: 201 }),
    () => Response.json({ ...ok, fill_count: "0.00" }, { status: 201 }),
    () => Response.json({ ...ok, ts_ms: 0 }, { status: 201 }),
  ]) {
    let calls = 0;
    const client = new KalshiTradeClient(cfg, async () => { calls++; return response(); });
    await assert.rejects(client.createOrder(base), (e: unknown) =>
      e instanceof KalshiRequestError && e.outcomeUnknown && !e.message.includes("private data"));
    assert.equal(calls, 1);
  }
});

test("market and order reads use authenticated read host, validate identities and never fall back", async () => {
  const calls: string[] = [];
  const client = new KalshiTradeClient({ ...cfg, environment: "production", subaccount: 3 }, async (url, init) => {
    calls.push(String(url));
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("KALSHI-ACCESS-KEY"), "test-key");
    return String(url).includes("/markets/")
      ? Response.json({ market: { ticker: base.ticker } })
      : Response.json({ order: { order_id: "order-1", subaccount_number: 3 } });
  });
  assert.equal((await client.getMarket(base.ticker)).ticker, base.ticker);
  assert.equal((await client.getOrder("order-1")).order_id, "order-1");
  assert.deepEqual(calls, [
    "https://external-api-read.kalshi.com/trade-api/v2/markets/" + base.ticker,
    "https://external-api-read.kalshi.com/trade-api/v2/portfolio/orders/order-1",
  ]);
  await assert.rejects(client.getMarket("other"));
  await assert.rejects(client.getOrder("other"));
  await assert.rejects(client.getOrder("../other"));
  let denied = 0;
  const rejecting = new KalshiTradeClient(cfg, async () => { denied++; return new Response("", { status: 401 }); });
  await assert.rejects(rejecting.getMarket(base.ticker), (e: unknown) =>
    e instanceof KalshiRequestError && e.status === 401 && !e.outcomeUnknown);
  assert.equal(denied, 1);
});

test("lazy credential factory accepts PEM/escaped PEM without any external request",()=>{
 const env={KALSHI_API_KEY_ID:"demo-id",KALSHI_PRIVATE_KEY_PATH:pem,VERCEL:"1"};
 const first=getKalshiTradeClient("demo",1,env);
 assert.equal(first,getKalshiTradeClient("demo",1,env));
 assert.notEqual(first,getKalshiTradeClient("demo",2,env));
 assert.ok(getKalshiTradeClient("demo",2,{...env,KALSHI_PRIVATE_KEY_PATH:pem.replace(/\n/g,"\\n")}));
 assert.equal(kalshiCredentialFingerprint({}),null);
 assert.throws(()=>getKalshiTradeClient("demo",1,{}));
 assert.throws(()=>getKalshiTradeClient("demo",1,{...env,KALSHI_PRIVATE_KEY_PATH:"/tmp/secret.pem"}));
 assert.throws(()=>getKalshiTradeClient("demo",1,{...env,VERCEL:undefined,KALSHI_PRIVATE_KEY_PATH:"/nonexistent-private-key.pem"}));
});

test("shared primary balance is exact USD micros, never aggregate subaccount breakdown or legacy cents", async () => {
  const client = new KalshiTradeClient({ ...cfg, environment: "production" }, async (url, init) => {
    assert.equal(url, "https://external-api-read.kalshi.com/trade-api/v2/portfolio/balance?subaccount=0");
    assert.equal(init?.method, "GET");
    assert.ok(verify(null, Buffer.from(timestamp + "GET/trade-api/v2/portfolio/balance"), ed.publicKey,
      Buffer.from(new Headers(init?.headers).get("KALSHI-ACCESS-SIGNATURE")!, "base64")));
    return Response.json({ balance: 999999, balance_dollars: "123.4567",
      portfolio_value_dollars: "175.0001", updated_ts: 1780000000,
      balance_breakdown: [{ balance: "999999.00" }] });
  }, () => timestamp);
  assert.deepEqual(await client.getBalance(), {
    subaccount: 0, availableUsdMicros: 123456700n, portfolioValueUsdMicros: 175000100n,
    providerUpdatedTimestamp: 1780000000, observedAtMs: timestamp,
  });
  for (const row of [
    { balance: 100, portfolio_value_dollars: "1.00", updated_ts: 1 },
    { balance_dollars: "-1.00", portfolio_value_dollars: "1.00", updated_ts: 1 },
    { balance_dollars: "1.00001", portfolio_value_dollars: "1.00", updated_ts: 1 },
    { balance_dollars: "1.00", portfolio_value_dollars: "1.00", updated_ts: "1" },
  ]) {
    const bad = new KalshiTradeClient(cfg, async () => Response.json(row));
    await assert.rejects(bad.getBalance());
  }
});

test("portfolio evidence uses explicit primary scope, bounded pagination and signed read requests", async () => {
  const paths: string[] = [];
  const client = new KalshiTradeClient(cfg, async (url, init) => {
    const u = new URL(String(url));
    paths.push(u.pathname);
    assert.equal(u.origin, "https://external-api-read.demo.kalshi.co");
    assert.equal(init?.method, "GET");
    assert.equal(new Headers(init?.headers).get("KALSHI-ACCESS-KEY"), cfg.apiKeyId);
    assert.equal(u.searchParams.get("limit"), "10");
    assert.equal(u.searchParams.get("cursor"), "next+/=x");
    const endpoint = u.pathname.split("/").at(-1);
    switch (endpoint) {
      case "orders":
        assert.equal(u.searchParams.get("subaccount"), "0");
        return Response.json({ orders: [{ order_id: "order-1", ticker: base.ticker, subaccount_number: 0 }], cursor: "" });
      case "fills":
        assert.equal(u.searchParams.get("order_id"), "order-1");
        assert.equal(u.searchParams.get("subaccount"), "0");
        return Response.json({ fills: [{ fill_id: "fill-1", order_id: "order-1", ticker: base.ticker, subaccount_number: 0 }], cursor: "" });
      case "positions":
        assert.equal(u.searchParams.get("subaccount"), "0");
        return Response.json({ market_positions: [{ ticker: base.ticker }], event_positions: [], cursor: "" });
      case "settlements":
        assert.equal(u.searchParams.get("subaccount"), "0");
        return Response.json({ settlements: [{ ticker: base.ticker }], cursor: "" });
      case "deposits":
      case "withdrawals":
        assert.equal(u.searchParams.has("subaccount"), false);
        return Response.json({ [endpoint]: [{ id: "receipt-1" }], cursor: "another" });
      default: throw Error("Unexpected endpoint");
    }
  });
  const options = { ticker: base.ticker, cursor: "next+/=x", limit: 10 };
  assert.equal((await client.getOrders(options)).records[0].order_id, "order-1");
  assert.equal((await client.getFills({ ...options, orderId: "order-1" })).records[0].fill_id, "fill-1");
  assert.equal((await client.getPositions(options)).marketPositions[0].ticker, base.ticker);
  assert.equal((await client.getSettlements(options)).records[0].ticker, base.ticker);
  assert.equal((await client.getDeposits(options)).cursor, "another");
  assert.equal((await client.getWithdrawals(options)).records[0].id, "receipt-1");
  assert.equal(paths.length, 6);
  for (const options of [{ limit: 0 }, { limit: 1001 }, { cursor: "x".repeat(4097) }, { ticker: "../other" }]) {
    await assert.rejects(client.getOrders(options));
  }
  await assert.rejects(client.getDeposits({ limit: 501 }));
  await assert.rejects(client.getFills({ orderId: "../bad" }));
  assert.equal(paths.length, 6);
});

test("portfolio evidence rejects cross-account, cross-market, malformed and mismatched order records", async () => {
  const make = (row: unknown) => new KalshiTradeClient(cfg, async () => Response.json(row));
  const row = { order_id: "order-1", ticker: base.ticker, subaccount_number: 0 };
  for (const orders of [[{ ...row, subaccount_number: 1 }], [{ ...row, ticker: "other" }],
    [{ ...row, order_id: "" }], [{ ...row, ticker: undefined }], [null], null]) {
    await assert.rejects(make({ orders, cursor: "" }).getOrders({ ticker: base.ticker }));
  }
  await assert.rejects(make({ orders: [row], cursor: null }).getOrders());
  await assert.rejects(make({ fills: [{ ...row, fill_id: "" }], cursor: "" }).getFills());
  await assert.rejects(make({ fills: [{ ...row, fill_id: "fill-1" }], cursor: "" }).getFills({ orderId: "other" }));
  await assert.rejects(make({ market_positions: [{ ticker: "other" }], event_positions: [], cursor: "" })
    .getPositions({ ticker: base.ticker }));
  await assert.rejects(make({ settlements: [{ ticker: null }], cursor: "" }).getSettlements());
  await assert.rejects(make({ deposits: [{ id: "" }], cursor: "" }).getDeposits());
  await assert.rejects(make({ order: { ...row, subaccount_number: 1 } }).getOrder("order-1"));
});
