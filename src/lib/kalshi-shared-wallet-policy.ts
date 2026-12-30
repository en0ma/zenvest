/** Pure risk policy for a single shared Kalshi primary account.
 * Inputs MUST come from an independently reconciled, complete wallet ledger.
 * This is not a balance writer, funding verifier or permission to place orders.
 * The future DB claim must lock the account (not just the strategy), evaluate
 * this policy and persist the hold atomically before an external submission.
 */
import type { KalshiBalance } from "./kalshi-trade-client.ts";

type CashClaim = {
  strategyId: string;
  cashUsdMicros: bigint; // allocated *cash*, not investor principal or portfolio value
  heldUsdMicros: bigint; // outstanding order/capital/earnings reservations
};
type MarketClaim = {
  ticker: string;
  strategyId: string;
  // A market is exclusive while a strategy owns inventory or has an order hold.
  side: "yes" | "no";
  ownedHundredths: bigint;
  heldSellHundredths: bigint;
};
export type SharedWalletEvidence = {
  balance: KalshiBalance;
  complete: boolean;
  hasUncertainOrders: boolean;
  protectedUsdMicros: bigint; // platform earnings, unallocated cash, other non-bot liabilities
  strategies: CashClaim[];
  markets: MarketClaim[];
};
export type SharedWalletOrder = {
  strategyId: string;
  ticker: string;
  action: "buy" | "sell";
  side: "yes" | "no";
  countHundredths: bigint;
  limitPriceUsdMicros: bigint;
  // Trusted conservative fee bound for this order, never an estimated actual expense.
  feeReserveUsdMicros: bigint;
};
type Decision =
  | { allowed: true; holdUsdMicros: bigint; holdSellHundredths: bigint }
  | { allowed: false; reason: string };
const deny = (reason: string): Decision => ({ allowed: false, reason });

export const SHARED_BALANCE_MAX_AGE_MS = 15_000;

export function checkSharedWalletOrder(evidence: SharedWalletEvidence, order: SharedWalletOrder, nowMs: number): Decision {
  const { balance } = evidence;
  if (!evidence.complete || evidence.hasUncertainOrders || balance.subaccount !== 0) return deny("ACCOUNT_UNRECONCILED");
  if (!Number.isSafeInteger(nowMs) || !Number.isSafeInteger(balance.observedAtMs) ||
      balance.observedAtMs <= 0 || nowMs < balance.observedAtMs ||
      nowMs - balance.observedAtMs > SHARED_BALANCE_MAX_AGE_MS) return deny("STALE_BALANCE");
  if (balance.availableUsdMicros < 0n || evidence.protectedUsdMicros < 0n) return deny("INVALID_CASH");
  const seen = new Set<string>();
  let attributed = evidence.protectedUsdMicros;
  for (const claim of evidence.strategies) {
    if (!claim.strategyId || seen.has(claim.strategyId) || claim.cashUsdMicros < 0n ||
        claim.heldUsdMicros < 0n || claim.heldUsdMicros > claim.cashUsdMicros) return deny("INVALID_STRATEGY_CASH");
    seen.add(claim.strategyId);
    attributed += claim.cashUsdMicros;
  }
  // Any discrepancy must be resolved first; never distribute spare wallet cash
  // to a strategy merely because the venue reports a higher available balance.
  if (attributed !== balance.availableUsdMicros) return deny("ACCOUNT_CASH_MISMATCH");
  const claim = evidence.strategies.find(row => row.strategyId === order.strategyId);
  if (!claim) return deny("STRATEGY_UNFUNDED");
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$/.test(order.ticker) ||
      (order.action !== "buy" && order.action !== "sell") ||
      (order.side !== "yes" && order.side !== "no") ||
      order.countHundredths <= 0n || order.limitPriceUsdMicros <= 0n ||
      order.limitPriceUsdMicros >= 1_000_000n || order.feeReserveUsdMicros < 0n) return deny("INVALID_ORDER");
  const tickers = new Set<string>();
  for (const market of evidence.markets) {
    if (!market.ticker || tickers.has(market.ticker) || !seen.has(market.strategyId) ||
        (market.side !== "yes" && market.side !== "no") ||
        market.ownedHundredths < 0n || market.heldSellHundredths < 0n ||
        market.heldSellHundredths > market.ownedHundredths) return deny("INVALID_MARKET_CLAIMS");
    tickers.add(market.ticker);
  }
  const market = evidence.markets.find(row => row.ticker === order.ticker);
  // Kalshi can net opposing outcomes on a shared account. Prevent one
  // strategy from closing another strategy's exposure even when cash suffices.
  if (market && market.strategyId !== order.strategyId) return deny("MARKET_OWNED_BY_OTHER_STRATEGY");
  if (market && market.side !== order.side) return deny("OPPOSITE_OUTCOME_EXPOSURE");
  if (order.action === "sell" && (!market || order.countHundredths > market.ownedHundredths - market.heldSellHundredths)) {
    return deny("INSUFFICIENT_OWNED_CONTRACTS");
  }
  const notional = order.action === "buy"
    ? (order.countHundredths * order.limitPriceUsdMicros + 99n) / 100n : 0n;
  const holdUsdMicros = notional + order.feeReserveUsdMicros;
  if (holdUsdMicros > claim.cashUsdMicros - claim.heldUsdMicros) return deny("INSUFFICIENT_STRATEGY_CASH");
  return { allowed: true, holdUsdMicros, holdSellHundredths: order.action === "sell" ? order.countHundredths : 0n };
}
