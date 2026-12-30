# Bot Strategy API v1 — draft / do not deploy

The manager submits an application by email including their existing Zenvest **user handle**. A Super Admin verifies and assigns the `bot` role using that handle. The user can then create a strategy and generate a manager API credential in Bot Manager.

## Three-part strategy authentication

Each manager API credential is a public **API key ID** and a one-time-view **secret**. The same pair can access all strategies owned by that manager, but every **strategy-scoped** request must also include the exact public key of the selected strategy:

```http
X-Zenvest-API-Key: <manager-key-id>
X-Zenvest-API-Secret: <one-time-issued-manager-secret>
X-Zenvest-Strategy-Pubkey: zvs_<strategy-public-key>
Content-Type: application/json
```

Never send the secret in the query string. The server hashes the secret at rest and checks the current approved user role, account/2FA eligibility, key revocation, manager/strategy ownership, and strategy public-key match. All scoped calls are rate limited by manager key ID at **60 requests/minute across all of that key's strategies**. HTTP 429 includes Retry-After. Failed credential checks return 401/403; database limiter outages return 503. Managers can revoke keys globally and rotate them.

**Bootstrap exception:** `GET /api/v1/strategies` (listing all owned strategies) and `POST /api/v1/strategies` (creating a new strategy without a public key yet) require the API key ID and secret, but not a strategy public key. They return public keys for subsequent calls. A brand-new strategy has no public key to present before creation; requiring one for creation would be impossible.

## GET/POST /api/v1/strategies

GET lists all manager-owned strategies and their public keys. POST creates a private ONBOARDING strategy:

```json
{
  "market_type": "event",
  "venue": "kalshi",
  "asset": "KXBTC15M",
  "min_allocation": "10",
  "max_allocation": "5000"
}
```

The dashboard form also accepts `name` and `description`. Only event markets on Kalshi are supported. `asset` must identify a Kalshi `series_ticker` or `event_ticker` for read-only book validation; a friendly display alias (such as `BTC-15min`) needs a verified mapping before simulation. Allocation bounds use decimal USDC strings (six digits after the decimal at most); the transaction enforces positive min<=max.

There is **no strategy-wide side**; side is supplied on each trade. A new strategy is hidden from investors and cannot allocate or submit live trades.

## POST /api/v1/strategies/{strategy_id}/trade

Requires all three authentication headers and an `Idempotency-Key`. Body:

```json
{
  "order_type": "buy",
  "trade_size": 5,
  "event_id": "KXBTC15M-EXAMPLE",
  "side": "up",
  "limit_price": "0.5600"
}
```

`trade_size` currently means whole contracts. `yes`=`up` and `no`=`down`; aliases are normalized before idempotency comparisons.

**Only a strategy in TRADING may submit to the live trade-intake endpoint.** The endpoint currently returns 202, `RECEIVED_UNEXECUTED`, and `executed:false`: it is a durable request intent, **not** a live venue order or verified P&L. The manager's and Zenvest's configured profit percentages are frozen on the intent for prospective rate accounting, but they do not cause a fee/payout.

## Virtual sandbox endpoints

Requires all three authentication headers. A strategy in **ONBOARDING or MONITORING** may use:

- `POST /api/v1/strategies/{strategy_id}/sandbox/trade` — accepts the same trade payload and Idempotency-Key, but uses a **read-only** Kalshi market and current YES/NO order-book snapshot to simulate a fully liquidity-backed fill. Asks are inferred from opposite-side bids. No liquidity or excessive sweep slippage (>5 percentage points vs best level) fails closed. Virtual trading starts with **10,000 virtual USDC** per strategy (a provisional sandbox default) and keeps its own cash and inventory ledger.
- `POST /api/v1/strategies/{strategy_id}/sandbox/settle` — accepts `{"event_id":"<venue-market-ticker>"}`; **never** accepts a caller-provided winning side. Fetches the venue's independently resolved market result and only then pays out the virtual inventory. One settlement per strategy/market, fully idempotent.
- `GET /api/v1/strategies/{strategy_id}/sandbox/summary` — virtual cash, realized virtual P&L, open virtual positions, cost-basis equity and recent fills.

The sandbox fee is an **admin-configured bps estimate**, not a claim about the exact venue transaction charge. The venue ticker must belong to the configured strategy series/event. No live order, investor movement, treasury credit, fee payout, or verified-investor return is created. Simulation is explicitly labeled and does not prove realizable live returns. If the venue rejects read-only book requests or no validated result is available, sandbox operations reject rather than fabricate a fill or settlement.

## GET /api/v1/strategies/{strategy_id}/allocations

Read-only aggregates: investor positions and counts, committed/pending allocations and current state. No investor PII, transfers or withdrawal authority. Only TRADING accepts **new investor allocations**, and the separate investor allocation API checks capacity under a strategy lock.

## Admin admission and capacity

Admin configuration sets: sandbox estimated fee bps, minimum sandbox days/fills, maximum realized-cost drawdown, total strategy capacity, and the two current manager/platform net-profit percentages. Settings are serialized and audited; percentage changes create immutable history. Admin transitions to MONITORING and TRADING evaluate the sandbox admission record (including positive realized virtual P&L and an independently resolved virtual market). An explicit reasoned admission override is audited, but never bypasses real-money readiness.

TRADING also requires Kalshi and Blockradar wallet configuration, separate **provider-verified timestamps**, positive capacity/min/max limits, and zero open virtual positions. Verification timestamps cannot be set through the manager or admin settings API: an authenticated provider verification flow must populate them. Until that verification integration is present, live activation remains blocked.

## Still release-blocked

Live authenticated Kalshi order execution, independently verified custody binding and treasury funding, production-grade price marks/unrealized P&L, approved venue fee model, loss carryforward/revenue recognition, manager revenue accrual/payout reconciliation and full financial concurrency tests are not done. Existing platform-fee P&L posting must not be stacked on the new manager/platform profit split without explicit financial rules.

PR #90 is draft. **No live deployment, merge or production migration is authorized.**

### API limiter retention

The 60-request-per-minute fixed-window limiter remains fail-closed. A CRON_SECRET-protected, read-only-to-API-clients maintenance route `GET /api/internal/prune-bot-api-rate-limits` runs daily at 04:30 UTC and deletes **at most 1,000 windows older than 30 days per run**. It does not reset current windows, change API key permissions, or erase trade-intent records. Retention is operational housekeeping, not a financial reconciliation or a live trading enablement.

## Manager strategy accounting — non-payable provisional ledger

For each bot-owned strategy, the existing verified trade P&L worker freezes **manager and platform strategy percentages at the investor-exposure snapshot**, not when settlement eventually arrives. After independent venue settlement, the same serializable transaction that applies the existing investor net P&L and platform K_BANK fee writes **one immutable `bot_strategy_revenue_accounting` record per trade**. It captures verified gross P&L, the **already-posted legacy platform fee**, actual existing investor net P&L, frozen percentages and candidate manager/platform/investor scenario amounts. A database constraint enforces the candidate amounts conserve the gross and status stays `POLICY_PENDING_NO_PAYOUT`.

**The candidate shares are illustrative, not payable, accrued, realized income or new charges.** They do not move money, change investor equity, add a second K_BANK fee, issue statements, or post wallet transfers. Loss or zero gross settlement generates zero positive fee candidates. The manager overview shows recent entries only to that manager, clearly distinguished from verified live investor P&L. Sandbox and unexecuted intents cannot create these records.

Outstanding decisions before recognizing revenue: whether the two strategy shares **replace or include** the existing `platformProfitPercentage` fee; whether venue fee costs are already embedded in verified gross P&L; high-water mark and loss carryforward requirements; how realized profit is aggregated for a strategy; payout interval, withholding and custody/treasury source; and exact investor residual treatment. Do not enable payout until reconciliation is defined and tested.

## Approved manager accounting policy (2026-11-18)

**Supersedes the earlier provisional per-trade preview.** For external Bot Manager strategies, the pre-existing platform performance fee is **replaced**, not combined with the manager and platform strategy percentages. Net strategy profit is independently verified **gross realized event P&L before costs**, minus **verified venue fees, custody fees and operational fees**. Cost records contain separate amounts, provider/document reference IDs, the assertion that gross was measured before costs, and a verification timestamp; there is **no user/admin writer** for these records. Without trusted independent evidence of ALL components, accounting is PENDING_VERIFIED_COST_EVIDENCE and must not treat zero/missing costs as genuine zero expense.

UTC monthly cycle: monthly realized gains and losses offset **within** each reporting month. There is **no high-water mark and no loss carryforward into later months** (user left loss safeguards unselected). A month with zero or negative net profit produces zero positive manager/platform shares; all losses remain the investor residual. For positive monthly net, distribute the positive monthly profit pro rata among positive verified trade-level net contributions, after offsetting losses; apply each trade's frozen manager and platform percentages, then assign the remainder to investors. This respects any mid-month admin rate changes prospectively without reallocating earlier trade rates. Exact micro-USDC integer math conserves the monthly net amount.

`GET /api/bot-manager/accounting/monthly?strategy_id=<id>&month=YYYY-MM` is session-authenticated and owner-scoped. It returns OPEN_PERIOD, PENDING_TRADE_SETTLEMENT, NO_VERIFIED_TRADES, PENDING_VERIFIED_COST_EVIDENCE, RECONCILIATION_INCONSISTENT or CALCULATED_AWAITING_CUSTODY_RECONCILIATION. The final state is an **unpaid, nonbinding illustration**, even if a strategy has wallet identifiers or verification timestamps. All responses set `payable:false` and `manager_earnings_usdc_micros:"0"`; there is no payment mutation or liability creation. The legacy `bot_strategy_revenue_accounting` table remains for historical migration compatibility but its old per-trade scenario writer is bypassed and its contents are no longer shown as the approved policy.

The verified bot trade P&L worker is fail-closed: it does **not** post the legacy K_BANK performance fee or adjust investor equity until independently verified costs, custody reconciliation and the new ledger posting/reserve mechanism exist. Ordinary non-bot strategies retain the pre-existing P&L engine. The accounting endpoint cannot certify fee evidence or pay a manager. Provider cost attestation, authenticated cash custody reconciliation, reserve/liability posting, and monthly payout issuance remain explicit release blockers. **Do not merge/deploy/run production migrations without permission.**


## December 29: synchronous demo execution boundary (draft)

The live-intent endpoint now accepts optional `limit_price`, a decimal string on the selected outcome's USD scale (0.0001–0.9999, up to four decimal places). Legacy unpriced requests remain intake-only with `LIMIT_PRICE_REQUIRED_FOR_EXECUTION`. A price is required for submission; equivalent normalized price strings deduplicate. Never reuse a request key with changed details. No-price historic intents cannot be upgraded into orders using the same key.

The server loads only `KALSHI_API_KEY_ID` and `KALSHI_PRIVATE_KEY_PATH`. On Vercel put actual PEM key content in the latter secret (multiline or escaped newlines); a local filesystem path is accepted for local development. Do not commit the key. The parsed signing key/client is reused for the same active credential and subaccount. File-backed key rotation requires a process restart. The application selects the environment; the bot cannot select a host, credentials or subaccount.

**Production remains hard-disabled even with credentials configured.** For the synchronous path, a trusted, isolated demo binding must already identify the credential fingerprint, positive subaccount, exact verified market ticker and event tag, unexpired closing time, verified demo USD collateral, per-order cap and fee reserve. The binding must be verified within five minutes. There is no admin/manager or provider writer yet; disposable CI provisions test-only rows. The strategy must be TRADING and have existing verification markers, zero funded investor equity, no pending capital transfers or unsettled live trades. An isolated demo binding/history prevents investor allocation and normal live promotion. This is not the virtual sandbox or live investor trading.

A successful demo request claims and holds collateral under the strategy lock, commits a unique client order ID, calls the Kalshi demo endpoint immediately in the HTTP request, and stores the provider response. No job queue, no per-trade market lookup on the execution path (the trusted binding pins the ticker), and no retry after a possibly submitted order. The order response is labeled `environment: DEMO`, `executed: false` (no live execution), `demo_executed` when acknowledged with fills, and `demo_order` with the actual fixed-point acknowledgement fields. A durable `SUBMITTING` or `REVIEW` status blocks a new submission until independently reconciled; repeating the same idempotency key returns the existing intent/receipt even during shutdown. Missing evidence or unexpected remaining quantity is REVIEW. A positively acknowledged zero-fill IOC releases its demo-only hold; filled/uncertain holds are never recycled into spendable capital yet. Demo execution never creates StrategyTrade, investor exposure, treasury movement or payable P&L.

Outstanding: authenticated demo binding provisioning and smoke testing, real venue account/collateral and custody binding, production release gate, independent order/fill/settlement reconciliation, live exposure and financial ledger posting. No production trading, migration or deployment is authorized.


## December 30: shared-wallet decisions and authenticated portfolio reads (draft)

Owner confirmed one shared Kalshi wallet, mocked withdrawal submission for now, and manager monthly earnings ultimately credited to the manager's ordinary Zenvest available balance after verified custody backing. No production subaccount per strategy. The isolated demo subaccount boundary is unchanged.

The Kalshi trade client now supports authenticated GET balance, orders, fills, positions, settlements, deposits and withdrawals. The shared trading account is explicitly scoped to primary subaccount 0 for balance and trading portfolio reads. The existing isolated demo uses its configured subaccount. Deposit/withdrawal history is account-level evidence, not a strategy-scoped or Solana transaction receipt. Fixed-point cash is parsed as integer USD micros, separately from portfolio value. Cursor paging is bounded per request and callers must follow all pages; an absent order on one page (or a bounded scan) is never proof of rejection. No raw account-wide balance/history is exposed to a bot manager.

Provider references: [balance](https://docs.kalshi.com/api-reference/portfolio/get-balance), [orders](https://docs.kalshi.com/api-reference/orders/get-orders), [fills](https://docs.kalshi.com/api-reference/portfolio/get-fills), [positions](https://docs.kalshi.com/api-reference/portfolio/get-positions), [settlements](https://docs.kalshi.com/api-reference/portfolio/get-settlements), [deposit history](https://docs.kalshi.com/api-reference/portfolio/get-deposits), [withdrawal history](https://docs.kalshi.com/api-reference/portfolio/get-withdrawals).

A pure shared-wallet policy in `src/lib/kalshi-shared-wallet-policy.ts` requires complete, fresh, independently reconciled account cash (15-second observation limit), no unresolved submissions, exact per-strategy cash plus protected liabilities reconciliation, per-strategy order/fee holds, and sellable inventory. The first-release policy conservatively gives one strategy exclusive ownership of a ticker while inventory or order claims remain, because opposite-side trades can net at account level. It is not yet a production authorization function: a future trusted writer must persist reconciled evidence and atomically claim cash and market ownership under a shared account lock. A strategy's investor allocation/equity is not its available cash. API reads are not sufficient evidence to match a shared-wallet deposit to a specific Blockradar strategy event: require unique authenticated source/destination transfer correlation, not matching amount or address alone. No new financial writers, production trading or payout credits enabled. Existing withdrawals remain mocked, and no mock receipt creates a spendable manager balance.

The read-only `reconcileKalshiOrder` helper independently looks up the persisted client order ID (or known venue order ID), checks final order status, verifies all paginated fills, prices and fees, and returns fixed-point execution evidence. Each scan is capped at 10 pages of 100 results; incomplete or missing records stay REVIEW, including archived orders absent from the live endpoint. No replay or automatic resubmission; order/fill evidence is not market settlement. Persistent reconciliation and order claim wiring remain pending.
