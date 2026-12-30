-- Draft-only, forward migration. Historic unpriced intents remain unexecuted.
ALTER TABLE "bot_trade_intents"
 ADD COLUMN "limit_price" VARCHAR(6),
 ADD COLUMN "client_order_id" VARCHAR(64),
 ADD COLUMN "venue_order_id" VARCHAR(180),
 ADD COLUMN "demo_subaccount" INTEGER,
 ADD COLUMN "demo_api_key_id_hash" CHAR(64),
 ADD COLUMN "reserved_usd_micros" BIGINT NOT NULL DEFAULT 0,
 ADD COLUMN "venue_filled_hundredths" BIGINT,
 ADD COLUMN "venue_receipt" JSONB,
 ADD COLUMN "submission_started_at" TIMESTAMP(3),
 ADD COLUMN "submission_completed_at" TIMESTAMP(3);
CREATE UNIQUE INDEX "bot_trade_intents_client_order_id_key" ON "bot_trade_intents"("client_order_id");
CREATE UNIQUE INDEX "bot_trade_intents_venue_order_id_key" ON "bot_trade_intents"("venue_order_id");
ALTER TABLE "bot_trade_intents" ADD CONSTRAINT "bot_trade_demo_execution_check" CHECK (
 "reserved_usd_micros" >= 0 AND
 ("venue_filled_hundredths" IS NULL OR ("venue_filled_hundredths" >= 0 AND "venue_filled_hundredths" <= "trade_size"::BIGINT * 100)) AND
 ("status" NOT IN ('SUBMITTING','DEMO_ACKNOWLEDGED','REVIEW') OR
  ("client_order_id" IS NOT NULL AND "demo_subaccount" IS NOT NULL AND "demo_subaccount" > 0 AND "demo_api_key_id_hash" IS NOT NULL AND "limit_price" IS NOT NULL AND "submission_started_at" IS NOT NULL)) AND
 ("status" <> 'DEMO_ACKNOWLEDGED' OR ("venue_order_id" IS NOT NULL AND "venue_receipt" IS NOT NULL AND "venue_filled_hundredths" IS NOT NULL AND "submission_completed_at" IS NOT NULL))
);
CREATE TABLE "bot_kalshi_demo_bindings" (
 "strategy_id" VARCHAR(64) PRIMARY KEY REFERENCES "strategies"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
 "subaccount" INTEGER NOT NULL UNIQUE,
 "api_key_id_hash" CHAR(64) NOT NULL,
 "event_tag" VARCHAR(120) NOT NULL,
 "market_ticker" VARCHAR(180) NOT NULL,
 "market_closes_at" TIMESTAMP(3) NOT NULL,
 "collateral_usd_micros" BIGINT NOT NULL,
 "max_order_usd_micros" BIGINT NOT NULL,
 "fee_reserve_per_contract_usd_micros" BIGINT NOT NULL,
 "verified_at" TIMESTAMP(3) NOT NULL,
 CONSTRAINT "bot_kalshi_demo_binding_limits" CHECK (
 "subaccount" > 0 AND "collateral_usd_micros" > 0 AND
 "max_order_usd_micros" > 0 AND "max_order_usd_micros" <= "collateral_usd_micros" AND
 "fee_reserve_per_contract_usd_micros" > 0 AND "market_closes_at" > "verified_at"
 )
);
