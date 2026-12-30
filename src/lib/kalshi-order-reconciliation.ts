import { buildKalshiOrderPayload, type KalshiTradeClient, type KalshiEvidencePage, type KalshiOrderInput } from "./kalshi-trade-client.ts";

type Reader = Pick<KalshiTradeClient, "getOrders" | "getOrder" | "getFills">;
type Fill = { fillId: string; quantityHundredths: bigint; outcomePriceUsdMicros: bigint; feeUsdMicros: bigint };
type Evidence =
  | { state: "REVIEW"; reason: string }
  | { state: "RECONCILED_ORDER"; orderId: string; filledHundredths: bigint; fills: Fill[];
      notionalUsdMicros: bigint; feeUsdMicros: bigint };
const review = (reason: string): Evidence => ({ state: "REVIEW", reason });
const PAGE_LIMIT = 100;
const MAX_PAGES = 10;

function fixed(value: unknown, places: number): bigint {
  if (typeof value !== "string" || value.length > 32 ||
      !new RegExp(`^(?:0|[1-9]\\d*)(?:\\.\\d{1,${places}})?$`).test(value)) throw Error("Invalid fixed point");
  const [whole, frac = ""] = value.split(".");
  return BigInt(whole) * 10n ** BigInt(places) + BigInt(frac.padEnd(places, "0"));
}

async function allPages(read: (cursor: string) => Promise<KalshiEvidencePage>): Promise<Record<string, unknown>[] | null> {
  let cursor = "";
  const visited = new Set<string>();
  const records: Record<string, unknown>[] = [];
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await read(cursor);
    records.push(...page.records);
    if (!page.cursor) return records;
    if (visited.has(page.cursor)) return null;
    visited.add(page.cursor);
    cursor = page.cursor;
  }
  return null;
}

/** Read-only recovery from a persisted client order ID. Never submits/cancels
 * an order or releases a hold. Absence, partial evidence, archive cutoffs,
 * pagination exhaustion and network errors stay REVIEW. A reconciled order
 * is execution evidence, NOT verified market settlement or withdrawable P&L.
 */
export async function reconcileKalshiOrder(reader: Reader, input: KalshiOrderInput, knownOrderId?: string): Promise<Evidence> {
  try {
    const payload = buildKalshiOrderPayload(input);
    let orderId = knownOrderId;
    if (!orderId) {
      const records = await allPages(cursor => reader.getOrders({ ticker: input.ticker, limit: PAGE_LIMIT, cursor }));
      if (!records) return review("ORDER_SCAN_INCOMPLETE");
      const matches = records.filter(row => row.client_order_id === input.clientOrderId);
      if (matches.length !== 1 || typeof matches[0].order_id !== "string") return review("ORDER_ID_NOT_UNIQUE");
      orderId = matches[0].order_id;
    }
    const order = await reader.getOrder(orderId);
    const requested = fixed(payload.count, 2);
    const filled = fixed(order.fill_count_fp, 2);
    const remaining = fixed(order.remaining_count_fp, 2);
    if (order.order_id !== orderId || order.client_order_id !== input.clientOrderId ||
        order.ticker !== input.ticker || order.book_side !== payload.side ||
        fixed(order.initial_count_fp, 2) !== requested ||
        fixed(order.yes_price_dollars, 4) !== fixed(payload.price, 4) || filled > requested) {
      return review("ORDER_IDENTITY_OR_QUANTITY_MISMATCH");
    }
    if ((order.status !== "canceled" && order.status !== "executed") || remaining !== 0n ||
        (order.status === "executed" && filled !== requested)) return review("ORDER_NOT_FINAL");
    const rows = await allPages(cursor => reader.getFills({ ticker: input.ticker, orderId, limit: PAGE_LIMIT, cursor }));
    if (!rows) return review("FILL_SCAN_INCOMPLETE");
    const ids = new Set<string>();
    const fills: Fill[] = [];
    let quantity = 0n, notionalUsdMicros = 0n, feeUsdMicros = 0n;
    const limit = fixed(payload.price, 4);
    for (const row of rows) {
      if (typeof row.fill_id !== "string" || !row.fill_id || ids.has(row.fill_id) ||
          row.order_id !== orderId || row.ticker !== input.ticker ||
          (row.market_ticker !== undefined && row.market_ticker !== input.ticker) ||
          row.book_side !== payload.side) return review("FILL_IDENTITY_MISMATCH");
      ids.add(row.fill_id);
      const qty = fixed(row.count_fp, 2);
      const yes = fixed(row.yes_price_dollars, 4);
      const no = fixed(row.no_price_dollars, 4);
      if (qty <= 0n || yes > 10000n || no > 10000n || yes + no !== 10000n ||
          (payload.side === "bid" ? yes > limit : yes < limit)) return review("FILL_PRICE_OR_QUANTITY_MISMATCH");
      const price = input.outcome === "yes" ? yes : no;
      const fee = fixed(row.fee_cost, 4) * 100n;
      quantity += qty;
      notionalUsdMicros += qty * price;
      feeUsdMicros += fee;
      fills.push({ fillId: row.fill_id, quantityHundredths: qty, outcomePriceUsdMicros: price * 100n, feeUsdMicros: fee });
    }
    if (quantity !== filled) return review("FILL_TOTAL_MISMATCH");
    const orderFees = (fixed(order.taker_fees_dollars, 4) + fixed(order.maker_fees_dollars, 4)) * 100n;
    if (orderFees !== feeUsdMicros) return review("FEE_TOTAL_MISMATCH");
    return { state: "RECONCILED_ORDER", orderId, filledHundredths: quantity, fills, notionalUsdMicros, feeUsdMicros };
  } catch {
    // Never expose signed request headers, raw provider errors, or portfolio data.
    return review("PROVIDER_EVIDENCE_UNAVAILABLE_OR_INVALID");
  }
}
