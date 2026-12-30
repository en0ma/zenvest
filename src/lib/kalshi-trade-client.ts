// Server-side transport only. No bot logic, database writes or automatic retries.
import { constants, createHash, createPrivateKey, sign, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";

const API_ROOT = "/trade-api/v2";
const HOSTS = {
  demo: { read: "https://external-api-read.demo.kalshi.co", trade: "https://external-api.demo.kalshi.co" },
  production: { read: "https://external-api-read.kalshi.com", trade: "https://external-api.kalshi.com" },
} as const;

export type KalshiOrderInput = {
  ticker: string;
  action: "buy" | "sell";
  outcome: "yes" | "no";
  count: string; // contracts, at most two decimal places
  outcomePrice: string; // USD per contract on the selected outcome, at most four decimals
  clientOrderId: string; // supplied and persisted by the caller BEFORE submission
};

type ClientConfig = {
  environment: keyof typeof HOSTS;
  apiKeyId: string;
  privateKeyPem: string;
  subaccount?: number;
  timeoutMs?: number;
};

export type KalshiOrderReceipt = {
  orderId: string;
  clientOrderId: string;
  fillCount: string;
  remainingCount: string;
  averageYesFillPrice: string | null;
  averageOutcomeFillPrice: string | null;
  averageFeePaid: string | null;
  timestampMs: number;
};

/** Account-wide USD cash is not a strategy allocation or a USDC receipt. */
export type KalshiBalance = {
  subaccount: number;
  availableUsdMicros: bigint;
  portfolioValueUsdMicros: bigint;
  providerUpdatedTimestamp: number;
  observedAtMs: number;
};

export type KalshiPageOptions = { limit?: number; cursor?: string };
export type KalshiMarketPageOptions = KalshiPageOptions & { ticker?: string };
export type KalshiEvidencePage = { records: Record<string, unknown>[]; cursor: string };

function pageQuery(options: KalshiPageOptions, max: number): URLSearchParams {
  const limit = options.limit ?? 100;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > max) throw Error("Invalid Kalshi page limit");
  const query = new URLSearchParams({ limit: String(limit) });
  if (options.cursor !== undefined) {
    if (typeof options.cursor !== "string" || options.cursor.length > 4096) throw Error("Invalid Kalshi cursor");
    if (options.cursor) query.set("cursor", options.cursor);
  }
  return query;
}

function recordList(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.length > 10000) throw Error("Invalid Kalshi evidence list");
  return value.map(object);
}

function pageCursor(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096) throw Error("Invalid Kalshi response cursor");
  return value;
}

function requireRecordId(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 180) throw Error("Invalid Kalshi evidence ID");
}

function marketQuery(options: KalshiMarketPageOptions): URLSearchParams {
  const query = pageQuery(options, 1000);
  if (options.ticker !== undefined) {
    validateTicker(options.ticker);
    query.set("ticker", options.ticker);
  }
  return query;
}

export class KalshiRequestError extends Error {
  readonly status: number | null;
  readonly outcomeUnknown: boolean;
  constructor(message: string, status: number | null, outcomeUnknown: boolean) {
    super(message);
    this.name = "KalshiRequestError";
    this.status = status;
    this.outcomeUnknown = outcomeUnknown;
  }
}

function fixedUnits(value: unknown, places: number): bigint {
  if (typeof value !== "string" || value.length > 32 ||
      !new RegExp(`^(?:0|[1-9]\\d*)(?:\\.\\d{1,${places}})?$`).test(value)) {
    throw new Error("Invalid Kalshi fixed-point value");
  }
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole) * 10n ** BigInt(places) + BigInt(fraction.padEnd(places, "0"));
}

function fixedString(units: bigint, places: number): string {
  const divisor = 10n ** BigInt(places);
  return `${units / divisor}.${(units % divisor).toString().padStart(places, "0")}`;
}

function validateTicker(ticker: string) {
  if (typeof ticker !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,179}$/.test(ticker)) {
    throw new Error("Invalid Kalshi market ticker");
  }
}

function validateSubaccount(subaccount: number | undefined) {
  if (subaccount !== undefined && (!Number.isSafeInteger(subaccount) || subaccount < 0)) {
    throw new Error("Invalid Kalshi subaccount");
  }
}

/** Translate outcome prices to Kalshi's single YES book without float rounding. */
export function buildKalshiOrderPayload(input: KalshiOrderInput, subaccount?: number) {
  validateTicker(input.ticker);
  validateSubaccount(subaccount);
  if (input.action !== "buy" && input.action !== "sell") throw new Error("Invalid Kalshi order action");
  if (input.outcome !== "yes" && input.outcome !== "no") throw new Error("Invalid Kalshi outcome");
  if (typeof input.clientOrderId !== "string" || !/^[A-Za-z0-9_:+=/\-]{1,64}$/.test(input.clientOrderId)) {
    throw new Error("Invalid Kalshi client order ID");
  }
  const count = fixedUnits(input.count, 2);
  const outcomePrice = fixedUnits(input.outcomePrice, 4);
  if (count <= 0n || outcomePrice <= 0n || outcomePrice >= 10000n) {
    throw new Error("Invalid Kalshi order quantity or price");
  }
  const yesPrice = input.outcome === "yes" ? outcomePrice : 10000n - outcomePrice;
  const bid = (input.action === "buy") === (input.outcome === "yes");
  return {
    ticker: input.ticker,
    side: bid ? "bid" : "ask",
    count: fixedString(count, 2),
    price: fixedString(yesPrice, 4),
    time_in_force: "immediate_or_cancel",
    self_trade_prevention_type: "taker_at_cross",
    client_order_id: input.clientOrderId,
    post_only: false,
    cancel_order_on_pause: true,
    // A sell must not open exposure in the opposite outcome.
    reduce_only: input.action === "sell",
    ...(subaccount === undefined ? {} : { subaccount }),
  };
}

/** Sign the complete REST path, excluding its query string. */
export function signKalshiRequest(key: KeyObject, timestamp: string, method: string, path: string): string {
  const message = Buffer.from(timestamp + method.toUpperCase() + path.split("?")[0], "utf8");
  if (key.asymmetricKeyType === "ed25519") return sign(null, message, key).toString("base64");
  if (key.asymmetricKeyType === "rsa") {
    return sign("sha256", message, {
      key, padding: constants.RSA_PKCS1_PSS_PADDING, saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
    }).toString("base64");
  }
  throw new Error("Unsupported Kalshi private key type");
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid Kalshi response");
  return value as Record<string, unknown>;
}

function optionalPrice(value: unknown, fee = false): bigint | null {
  if (value === undefined || value === null) return null;
  const units = fixedUnits(value, 4);
  if (!fee && units > 10000n) throw new Error("Invalid Kalshi fill price");
  return units;
}

function parseReceipt(value: unknown, input: KalshiOrderInput): KalshiOrderReceipt {
  const row = object(value);
  const filled = fixedUnits(row.fill_count, 2);
  const remaining = fixedUnits(row.remaining_count, 2);
  const requested = fixedUnits(input.count, 2);
  if (typeof row.order_id !== "string" || !row.order_id.trim() ||
      (row.client_order_id !== undefined && row.client_order_id !== input.clientOrderId) ||
      filled + remaining > requested || typeof row.ts_ms !== "number" ||
      !Number.isSafeInteger(row.ts_ms) || row.ts_ms <= 0) {
    throw new Error("Invalid Kalshi order acknowledgement");
  }
  const price = optionalPrice(row.average_fill_price);
  const fee = optionalPrice(row.average_fee_paid, true);
  if (filled === 0n && (price !== null || fee !== null)) throw new Error("Unexpected Kalshi zero-fill prices");
  return {
    orderId: row.order_id,
    clientOrderId: input.clientOrderId,
    fillCount: fixedString(filled, 2),
    remainingCount: fixedString(remaining, 2),
    averageYesFillPrice: price === null ? null : fixedString(price, 4),
    averageOutcomeFillPrice: price === null ? null : fixedString(input.outcome === "yes" ? price : 10000n - price, 4),
    averageFeePaid: fee === null ? null : fixedString(fee, 4),
    timestampMs: row.ts_ms,
  };
}

export class KalshiTradeClient {
  readonly #key: KeyObject;
  readonly #apiKeyId: string;
  readonly #hosts: (typeof HOSTS)[keyof typeof HOSTS];
  readonly #subaccount: number | undefined;
  readonly #timeoutMs: number;
  readonly #send: typeof fetch;
  readonly #now: () => number;

  constructor(config: ClientConfig, send: typeof fetch = fetch, now: () => number = Date.now) {
    if (config.environment !== "demo" && config.environment !== "production") throw new Error("Invalid Kalshi environment");
    if (typeof config.apiKeyId !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(config.apiKeyId)) throw new Error("Invalid Kalshi API key ID");
    validateSubaccount(config.subaccount);
    const timeout = config.timeoutMs ?? 10000;
    if (!Number.isSafeInteger(timeout) || timeout <= 0 || timeout > 60000) throw new Error("Invalid Kalshi timeout");
    try { this.#key = createPrivateKey(config.privateKeyPem); }
    catch { throw new Error("Invalid Kalshi private key"); }
    if (!["rsa", "ed25519"].includes(this.#key.asymmetricKeyType ?? "")) throw new Error("Unsupported Kalshi private key type");
    this.#apiKeyId = config.apiKeyId;
    this.#hosts = HOSTS[config.environment];
    this.#subaccount = config.subaccount;
    this.#timeoutMs = timeout;
    this.#send = send;
    this.#now = now;
  }

  async #request(method: "GET" | "POST", path: string, payload?: object): Promise<unknown> {
    const host = method === "GET" ? this.#hosts.read : this.#hosts.trade;
    const url = new URL(host + API_ROOT + path);
    const timestamp = String(this.#now());
    if (!/^\d+$/.test(timestamp)) throw new Error("Invalid Kalshi request timestamp");
    const signature = signKalshiRequest(this.#key, timestamp, method, url.pathname);
    const unknown = method === "POST";
    let response: Response;
    try {
      response = await this.#send(url.toString(), {
        method,
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          "KALSHI-ACCESS-KEY": this.#apiKeyId,
          "KALSHI-ACCESS-TIMESTAMP": timestamp,
          "KALSHI-ACCESS-SIGNATURE": signature,
        },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(this.#timeoutMs),
        redirect: "error",
        cache: "no-store",
      });
    } catch {
      throw new KalshiRequestError("Kalshi transport failed; reconcile order before retrying any submission", null, unknown);
    }
    if (response.status !== (method === "POST" ? 201 : 200)) {
      // Conservatively leave all failed submissions for caller reconciliation.
      // Do not expose raw provider response bodies or credential details.
      throw new KalshiRequestError(`Kalshi HTTP ${response.status}`, response.status, unknown);
    }
    try { return await response.json(); }
    catch { throw new KalshiRequestError("Invalid Kalshi JSON response", response.status, unknown); }
  }

  /** One HTTP submission, never an automatic retry. A receipt is not final settlement. */
  async createOrder(input: KalshiOrderInput): Promise<KalshiOrderReceipt> {
    const submitted = { ...input };
    const payload = buildKalshiOrderPayload(submitted, this.#subaccount);
    const response = await this.#request("POST", "/portfolio/events/orders", payload);
    try { return parseReceipt(response, submitted); }
    catch { throw new KalshiRequestError("Invalid Kalshi order acknowledgement; reconciliation required", 201, true); }
  }

  /** Authenticated market metadata (the client never falls back to anonymous reads). */
  async getMarket(ticker: string): Promise<Record<string, unknown>> {
    validateTicker(ticker);
    const response = object(await this.#request("GET", "/markets/" + encodeURIComponent(ticker)));
    const market = object(response.market);
    if (market.ticker !== ticker) throw new Error("Kalshi market identity mismatch");
    return market;
  }

  /** Read an already-known venue order ID; this is not an idempotency guarantee. */
  async getOrder(orderId: string): Promise<Record<string, unknown>> {
    if (typeof orderId !== "string" || !/^[A-Za-z0-9_-]{1,180}$/.test(orderId)) throw new Error("Invalid Kalshi order ID");
    const response = object(await this.#request("GET", "/portfolio/orders/" + encodeURIComponent(orderId)));
    const order = object(response.order);
    if (order.order_id !== orderId || order.subaccount_number !== (this.#subaccount ?? 0)) {
      throw new Error("Kalshi order identity mismatch");
    }
    return order;
  }

  /** Use one explicit account scope for cash, positions, fills and orders.
   * Omitting subaccount on some listing endpoints returns ALL subaccounts. */
  async getBalance(): Promise<KalshiBalance> {
    const subaccount = this.#subaccount ?? 0;
    const row = object(await this.#request("GET", "/portfolio/balance?subaccount=" + subaccount));
    const updated = row.updated_ts;
    if (typeof updated !== "number" || !Number.isSafeInteger(updated) || updated < 0) {
      throw Error("Invalid Kalshi balance timestamp");
    }
    return {
      subaccount,
      availableUsdMicros: fixedUnits(row.balance_dollars, 4) * 100n,
      portfolioValueUsdMicros: fixedUnits(row.portfolio_value_dollars, 4) * 100n,
      providerUpdatedTimestamp: updated,
      observedAtMs: this.#now(),
    };
  }

  async #marketPage(path: string, field: string, query: URLSearchParams, ticker?: string): Promise<KalshiEvidencePage> {
    query.set("subaccount", String(this.#subaccount ?? 0));
    const row = object(await this.#request("GET", path + "?" + query.toString()));
    const records = recordList(row[field]);
    for (const entry of records) {
      if (ticker !== undefined && entry.ticker !== ticker) throw Error("Kalshi evidence market mismatch");
      if (field === "orders" || field === "fills") {
        requireRecordId(entry.order_id);
        if (entry.subaccount_number !== (this.#subaccount ?? 0)) throw Error("Kalshi evidence account mismatch");
      }
      if (field === "fills") requireRecordId(entry.fill_id);
      if (typeof entry.ticker !== "string") throw Error("Invalid Kalshi evidence ticker");
      validateTicker(entry.ticker);
    }
    return { records, cursor: pageCursor(row.cursor) };
  }

  /** Paginated discovery for uncertain client_order_id, never proof of absence. */
  async getOrders(options: KalshiMarketPageOptions = {}): Promise<KalshiEvidencePage> {
    return this.#marketPage("/portfolio/orders", "orders", marketQuery(options), options.ticker);
  }

  async getFills(options: KalshiMarketPageOptions & { orderId?: string } = {}): Promise<KalshiEvidencePage> {
    const query = marketQuery(options);
    if (options.orderId !== undefined) {
      if (!/^[A-Za-z0-9_-]{1,180}$/.test(options.orderId)) throw Error("Invalid Kalshi order ID");
      query.set("order_id", options.orderId);
    }
    const page = await this.#marketPage("/portfolio/fills", "fills", query, options.ticker);
    if (options.orderId !== undefined && page.records.some(row => row.order_id !== options.orderId)) {
      throw Error("Kalshi fill order mismatch");
    }
    return page;
  }

  async getPositions(options: KalshiMarketPageOptions = {}): Promise<{
    marketPositions: Record<string, unknown>[]; eventPositions: Record<string, unknown>[]; cursor: string;
  }> {
    const query = marketQuery(options);
    query.set("subaccount", String(this.#subaccount ?? 0));
    const row = object(await this.#request("GET", "/portfolio/positions?" + query.toString()));
    const marketPositions = recordList(row.market_positions);
    if (options.ticker !== undefined && marketPositions.some(entry => entry.ticker !== options.ticker)) {
      throw Error("Kalshi position market mismatch");
    }
    return { marketPositions, eventPositions: recordList(row.event_positions), cursor: pageCursor(row.cursor) };
  }

  async getSettlements(options: KalshiMarketPageOptions = {}): Promise<KalshiEvidencePage> {
    return this.#marketPage("/portfolio/settlements", "settlements", marketQuery(options), options.ticker);
  }

  /** Account history only: these records do not prove a particular Solana
   * transaction, destination wallet, strategy or completed custody transfer. */
  async #cashHistory(field: "deposits" | "withdrawals", options: KalshiPageOptions): Promise<KalshiEvidencePage> {
    const query = pageQuery(options, 500);
    const row = object(await this.#request("GET", "/portfolio/" + field + "?" + query.toString()));
    const records = recordList(row[field]);
    for (const record of records) requireRecordId(record.id);
    return { records, cursor: pageCursor(row.cursor) };
  }

  async getDeposits(options: KalshiPageOptions = {}): Promise<KalshiEvidencePage> {
    return this.#cashHistory("deposits", options);
  }

  async getWithdrawals(options: KalshiPageOptions = {}): Promise<KalshiEvidencePage> {
    return this.#cashHistory("withdrawals", options);
  }
}

/** Server-only lazy factory. Vercel receives PEM content in the historical
 * KALSHI_PRIVATE_KEY_PATH secret; local development may use a filesystem path.
 * The environment is chosen by trusted application code, never by a bot. */
type KalshiEnv = Partial<Record<"KALSHI_API_KEY_ID" | "KALSHI_PRIVATE_KEY_PATH" | "VERCEL",string>>;
export function kalshiCredentialFingerprint(env: KalshiEnv = process.env): string | null {
 const id = env.KALSHI_API_KEY_ID;
 return id && /^[A-Za-z0-9_-]{1,128}$/.test(id) ? createHash("sha256").update(id).digest("hex") : null;
}
let cached: {fingerprint:string; source:string; environment:ClientConfig["environment"]; subaccount:number|undefined; client:KalshiTradeClient} | undefined;
export function getKalshiTradeClient(environment:ClientConfig["environment"], subaccount?:number, env:KalshiEnv=process.env):KalshiTradeClient {
 const fingerprint=kalshiCredentialFingerprint(env);
 const source=env.KALSHI_PRIVATE_KEY_PATH;
 if(!fingerprint||!source)throw Error("Kalshi credentials are not configured");
 if(cached?.fingerprint===fingerprint&&cached.source===source&&cached.environment===environment&&cached.subaccount===subaccount)return cached.client;
 let privateKeyPem:string;
 try{
  privateKeyPem=source.trim().startsWith("-----BEGIN ") ? source.replace(/\\n/g,"\n") :
   env.VERCEL==="1" ? "" : readFileSync(source,"utf8");
 }catch{throw Error("Kalshi private key is unavailable");}
 if(!privateKeyPem)throw Error("Vercel Kalshi private key must contain PEM content");
 const client=new KalshiTradeClient({environment,apiKeyId:env.KALSHI_API_KEY_ID!,privateKeyPem,subaccount});
 cached={fingerprint,source,environment,subaccount,client};
 return client;
}
