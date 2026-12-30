import assert from "node:assert/strict";
import { test } from "node:test";
import { reconcileKalshiOrder } from "../src/lib/kalshi-order-reconciliation.ts";
import type { KalshiOrderInput, KalshiTradeClient } from "../src/lib/kalshi-trade-client.ts";

const input: KalshiOrderInput = { ticker: "KXBTC-EXAMPLE", action: "buy", outcome: "no", count: "5",
  outcomePrice: "0.5600", clientOrderId: "intent-1" };
const order = {
  order_id: "order-1", client_order_id: input.clientOrderId, ticker: input.ticker, book_side: "ask",
  initial_count_fp: "5.00", fill_count_fp: "2.50", remaining_count_fp: "0.00",
  yes_price_dollars: "0.4400", status: "canceled", taker_fees_dollars: "0.0200", maker_fees_dollars: "0.0000",
};
const fill = { fill_id: "fill-1", order_id: order.order_id, ticker: input.ticker, book_side: "ask",
  count_fp: "2.50", yes_price_dollars: "0.4500", no_price_dollars: "0.5500", fee_cost: "0.0200" };
type Reader = Pick<KalshiTradeClient, "getOrders" | "getOrder" | "getFills">;
function reader(o: Record<string, unknown> = order, f: Record<string, unknown>[] = [fill]): Reader {
  return {
    getOrders: async () => ({ records: [o], cursor: "" }),
    getOrder: async () => o,
    getFills: async () => ({ records: f, cursor: "" }),
  };
}
const expected = { state: "RECONCILED_ORDER", orderId: "order-1", filledHundredths: 250n,
  fills: [{ fillId: "fill-1", quantityHundredths: 250n, outcomePriceUsdMicros: 550000n, feeUsdMicros: 20000n }],
  notionalUsdMicros: 1375000n, feeUsdMicros: 20000n };

test("known or discovered order is independently resolved with actual fills and fees", async () => {
  assert.deepEqual(await reconcileKalshiOrder(reader(), input, "order-1"), expected);
  const client = reader();
  const seen: string[] = [];
  client.getOrders = async options => {
    seen.push(options?.cursor ?? "");
    assert.equal(options?.ticker, input.ticker);
    return options?.cursor ? { records: [order], cursor: "" } : { records: [], cursor: "next" };
  };
  assert.deepEqual(await reconcileKalshiOrder(client, input), expected);
  assert.deepEqual(seen, ["", "next"]);
  const zero = { ...order, fill_count_fp: "0.00", taker_fees_dollars: "0.0000" };
  assert.deepEqual(await reconcileKalshiOrder(reader(zero, []), input, "order-1"), {
    state: "RECONCILED_ORDER", orderId: "order-1", filledHundredths: 0n,
    fills: [], notionalUsdMicros: 0n, feeUsdMicros: 0n,
  });
  const yesOrder = { ...order, status: "executed", book_side: "bid", yes_price_dollars: "0.5600",
    fill_count_fp: "5.00" };
  const yes = { ...fill, book_side: "bid", yes_price_dollars: "0.5500", no_price_dollars: "0.4500",
    count_fp: "5.00" };
  const result = await reconcileKalshiOrder(reader(yesOrder, [yes]), { ...input, outcome: "yes" }, "order-1");
  assert.equal(result.state, "RECONCILED_ORDER");
  if (result.state === "RECONCILED_ORDER") assert.equal(result.notionalUsdMicros, 2750000n);
});

test("unknown, duplicated, truncated or looping discovery never authorizes resubmission", async () => {
  for (const records of [[], [order, order], [{ ...order, order_id: null }]]) {
    const client = reader();
    client.getOrders = async () => ({ records, cursor: "" });
    assert.deepEqual(await reconcileKalshiOrder(client, input), { state: "REVIEW", reason: "ORDER_ID_NOT_UNIQUE" });
  }
  const looping = reader();
  looping.getOrders = async () => ({ records: [], cursor: "repeat" });
  assert.deepEqual(await reconcileKalshiOrder(looping, input), { state: "REVIEW", reason: "ORDER_SCAN_INCOMPLETE" });
  const truncated = reader();
  let calls = 0;
  truncated.getOrders = async () => ({ records: [], cursor: String(++calls) });
  assert.deepEqual(await reconcileKalshiOrder(truncated, input), { state: "REVIEW", reason: "ORDER_SCAN_INCOMPLETE" });
  assert.equal(calls, 10);
  const missingFills = reader();
  missingFills.getFills = async () => ({ records: [fill], cursor: "repeat" });
  assert.deepEqual(await reconcileKalshiOrder(missingFills, input, "order-1"), { state: "REVIEW", reason: "FILL_SCAN_INCOMPLETE" });
});

test("mismatched orders, partial evidence and provider failures remain review", async () => {
  for (const change of [{ order_id: "other" }, { client_order_id: "other" }, { ticker: "other" },
    { book_side: "bid" }, { initial_count_fp: "4.00" }, { yes_price_dollars: "0.4300" }, { fill_count_fp: "6.00" }]) {
    assert.deepEqual(await reconcileKalshiOrder(reader({ ...order, ...change }), input, "order-1"), {
      state: "REVIEW", reason: "ORDER_IDENTITY_OR_QUANTITY_MISMATCH",
    });
  }
  for (const change of [{ status: "resting" }, { remaining_count_fp: "2.50" }, { status: "executed" }]) {
    assert.deepEqual(await reconcileKalshiOrder(reader({ ...order, ...change }), input, "order-1"), {
      state: "REVIEW", reason: "ORDER_NOT_FINAL",
    });
  }
  for (const change of [{ fill_id: "" }, { order_id: "other" }, { ticker: "other" },
    { market_ticker: "other" }, { book_side: "bid" }]) {
    assert.deepEqual(await reconcileKalshiOrder(reader(order, [{ ...fill, ...change }]), input, "order-1"), {
      state: "REVIEW", reason: "FILL_IDENTITY_MISMATCH",
    });
  }
  assert.deepEqual(await reconcileKalshiOrder(reader(order, [fill, fill]), input, "order-1"), {
    state: "REVIEW", reason: "FILL_IDENTITY_MISMATCH",
  });
  for (const change of [{ count_fp: "0.00" }, { yes_price_dollars: "1.0100" }, { no_price_dollars: "1.0100" },
    { no_price_dollars: "0.5000" }, { yes_price_dollars: "0.4300", no_price_dollars: "0.5700" }]) {
    assert.deepEqual(await reconcileKalshiOrder(reader(order, [{ ...fill, ...change }]), input, "order-1"), {
      state: "REVIEW", reason: "FILL_PRICE_OR_QUANTITY_MISMATCH",
    });
  }
  assert.deepEqual(await reconcileKalshiOrder(reader(order, []), input, "order-1"), { state: "REVIEW", reason: "FILL_TOTAL_MISMATCH" });
  assert.deepEqual(await reconcileKalshiOrder(reader(order, [{ ...fill, fee_cost: "0.0300" }]), input, "order-1"),
    { state: "REVIEW", reason: "FEE_TOTAL_MISMATCH" });
  const broken = reader();
  broken.getOrder = async () => { throw Error("secret provider detail"); };
  assert.deepEqual(await reconcileKalshiOrder(broken, input, "order-1"),
    { state: "REVIEW", reason: "PROVIDER_EVIDENCE_UNAVAILABLE_OR_INVALID" });
  assert.deepEqual(await reconcileKalshiOrder(reader(order, [{ ...fill, fee_cost: undefined }]), input, "order-1"),
    { state: "REVIEW", reason: "PROVIDER_EVIDENCE_UNAVAILABLE_OR_INVALID" });
});
