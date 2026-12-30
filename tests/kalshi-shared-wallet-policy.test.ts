import assert from "node:assert/strict";
import { test } from "node:test";
import { checkSharedWalletOrder, SHARED_BALANCE_MAX_AGE_MS, type SharedWalletEvidence, type SharedWalletOrder } from "../src/lib/kalshi-shared-wallet-policy.ts";

const now = 1780000000000;
const evidence: SharedWalletEvidence = {
  balance: { subaccount: 0, availableUsdMicros: 100_000_000n, portfolioValueUsdMicros: 150_000_000n,
    observedAtMs: now, providerUpdatedTimestamp: 1780000000 },
  complete: true, hasUncertainOrders: false, protectedUsdMicros: 10_000_000n,
  strategies: [
    { strategyId: "a", cashUsdMicros: 20_000_000n, heldUsdMicros: 5_000_000n },
    { strategyId: "b", cashUsdMicros: 70_000_000n, heldUsdMicros: 0n },
  ],
  markets: [
    { ticker: "A-MARKET", strategyId: "a", side: "yes", ownedHundredths: 500n, heldSellHundredths: 100n },
    { ticker: "B-MARKET", strategyId: "b", side: "no", ownedHundredths: 900n, heldSellHundredths: 0n },
  ],
};
const buy: SharedWalletOrder = {
  strategyId: "a", ticker: "NEW-MARKET", action: "buy", side: "yes", countHundredths: 1000n,
  limitPriceUsdMicros: 500_000n, feeReserveUsdMicros: 250_000n,
};
const decide = (e: SharedWalletEvidence, o = buy, at = now) => checkSharedWalletOrder(e, o, at);
const denied = (e: SharedWalletEvidence, o: SharedWalletOrder, reason: string, at = now) =>
  assert.deepEqual(decide(e, o, at), { allowed: false, reason });

test("shared cash is not this strategy's cash, and fees/reservations reduce spendable capital", () => {
  assert.deepEqual(decide(evidence), { allowed: true, holdUsdMicros: 5_250_000n, holdSellHundredths: 0n });
  denied(evidence, { ...buy, countHundredths: 3000n }, "INSUFFICIENT_STRATEGY_CASH");
  assert.deepEqual(decide(evidence, { ...buy, strategyId: "b", countHundredths: 3000n }),
    { allowed: true, holdUsdMicros: 15_250_000n, holdSellHundredths: 0n });
  denied(evidence, { ...buy, strategyId: "unfunded" }, "STRATEGY_UNFUNDED");
  assert.deepEqual(decide(evidence, { ...buy, countHundredths: 1n, limitPriceUsdMicros: 500_001n, feeReserveUsdMicros: 0n }),
    { allowed: true, holdUsdMicros: 5001n, holdSellHundredths: 0n });
});

test("cash reconciliation blocks missing or excess funds; portfolio value is never collateral", () => {
  for (const amount of [99_000_000n, 101_000_000n]) {
    denied({ ...evidence, balance: { ...evidence.balance, availableUsdMicros: amount } }, buy, "ACCOUNT_CASH_MISMATCH");
  }
  for (const change of [{ complete: false }, { hasUncertainOrders: true },
    { balance: { ...evidence.balance, subaccount: 1 } }]) {
    denied({ ...evidence, ...change }, buy, "ACCOUNT_UNRECONCILED");
  }
  denied(evidence, buy, "STALE_BALANCE", now + SHARED_BALANCE_MAX_AGE_MS + 1);
  denied(evidence, buy, "STALE_BALANCE", now - 1);
  denied({ ...evidence, protectedUsdMicros: -1n }, buy, "INVALID_CASH");
  denied({ ...evidence, balance: { ...evidence.balance, availableUsdMicros: -1n } }, buy, "INVALID_CASH");
  for (const change of [{ strategyId: "" }, { cashUsdMicros: -1n }, { heldUsdMicros: -1n }, { heldUsdMicros: 21_000_000n }]) {
    denied({ ...evidence, strategies: [{ ...evidence.strategies[0], ...change }, evidence.strategies[1]] }, buy, "INVALID_STRATEGY_CASH");
  }
  denied({ ...evidence, strategies: [...evidence.strategies, evidence.strategies[0]] }, buy, "INVALID_STRATEGY_CASH");
});

test("market ownership protects against shared-account netting and selling another bot's inventory", () => {
  denied(evidence, { ...buy, ticker: "B-MARKET" }, "MARKET_OWNED_BY_OTHER_STRATEGY");
  denied(evidence, { ...buy, ticker: "A-MARKET", side: "no" }, "OPPOSITE_OUTCOME_EXPOSURE");
  denied(evidence, { ...buy, action: "sell", ticker: "B-MARKET", side: "no" }, "MARKET_OWNED_BY_OTHER_STRATEGY");
  denied(evidence, { ...buy, action: "sell" }, "INSUFFICIENT_OWNED_CONTRACTS");
  const sell: SharedWalletOrder = { ...buy, action: "sell", ticker: "A-MARKET", countHundredths: 400n };
  assert.deepEqual(decide(evidence, sell), { allowed: true, holdUsdMicros: 250_000n, holdSellHundredths: 400n });
  denied(evidence, { ...sell, countHundredths: 401n }, "INSUFFICIENT_OWNED_CONTRACTS");
  denied(evidence, { ...sell, feeReserveUsdMicros: 16_000_000n }, "INSUFFICIENT_STRATEGY_CASH");
  denied({ ...evidence, markets: [...evidence.markets, evidence.markets[0]] }, buy, "INVALID_MARKET_CLAIMS");
  for (const change of [{ ticker: "" }, { strategyId: "unknown" }, { ownedHundredths: -1n },
    { heldSellHundredths: -1n }, { heldSellHundredths: 501n }]) {
    denied({ ...evidence, markets: [{ ...evidence.markets[0], ...change }, evidence.markets[1]] }, buy, "INVALID_MARKET_CLAIMS");
  }
  for (const change of [{ ticker: "../market" }, { countHundredths: 0n }, { limitPriceUsdMicros: 0n },
    { limitPriceUsdMicros: 1_000_000n }, { feeReserveUsdMicros: -1n }]) {
    denied(evidence, { ...buy, ...change }, "INVALID_ORDER");
  }
});
