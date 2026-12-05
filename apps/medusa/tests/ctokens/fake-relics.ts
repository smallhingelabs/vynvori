// A synthetic, in-memory stand-in for service.relics' merchant routes, for tests only.
// It mirrors the behaviour read from service.relics at dce63b9 (2026-11-16): authorize replays
// an existing hold by reference without comparing amount or account; capture is idempotent per
// (authorization, settlement reference); reversal of a released hold answers alreadyProcessed;
// refunds work only after capture and are refused once the value is paid out.
// No real identifiers, amounts or credentials: every value here is SYNTHETIC.
import { Buffer } from "node:buffer";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export const SYNTHETIC_CLIENT_ID = "synthetic_vyn_client";
export const SYNTHETIC_CLIENT_SECRET = "SYNTHETIC-relics-secret-7f3c9a";
export const SYNTHETIC_ACCOUNT = "0123456789abcdef01234567";
export const SYNTHETIC_OTHER_ACCOUNT = "fedcba9876543210fedcba98";
export const SYNTHETIC_TREASURY = "aaaaaaaaaaaaaaaaaaaaaaaa";

export type FakeOperation = "currencies" | "balance" | "authorize" | "capture" | "reversal" | "refund";
export type Fault = { status?: number; body?: string; delayMs?: number; redirectTo?: string };
export type LoggedRequest = { method: string; url: string; headers: IncomingMessage["headers"]; body: string; operation: FakeOperation | "unknown" };

type Reservation = {
  authorizationId: string;
  status: string;
  userId: string;
  amount: number;
  merchantReference: string;
  orderId: string;
  createdAt: string;
  expiresAt: string | null;
  captureFingerprint?: string;
  captureResult?: Record<string, unknown>;
  reversalReference?: string;
  refunded: number;
  paidOut: boolean;
};

const json = (status: number, body: unknown) => ({ status, body: JSON.stringify(body) });
const fail = (status: number, error: string) => json(status, { success: false, error });

export class FakeRelics {
  readonly requests: LoggedRequest[] = [];
  readonly balances = new Map<string, number>([[SYNTHETIC_ACCOUNT, 5000], [SYNTHETIC_OTHER_ACCOUNT, 100], [SYNTHETIC_TREASURY, 0]]);
  readonly reservations = new Map<string, Reservation>();
  readonly refundOps = new Map<string, { fingerprint: string; result: Record<string, unknown> }>();
  readonly faults = new Map<FakeOperation, Fault[]>();
  debits = 0;
  maxTransferAmount = 0;
  ctokensRatio = 100;
  ctokensPayoutCurrency = "USD";
  ctokensEntries = 1;
  #server: Server | undefined;

  url = "";

  inject(operation: FakeOperation, fault: Fault) {
    const queue = this.faults.get(operation) ?? [];
    queue.push(fault);
    this.faults.set(operation, queue);
  }

  calls(operation: FakeOperation) {
    return this.requests.filter((request) => request.operation === operation).length;
  }

  async start() {
    this.#server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const operation = this.#operation(req.method ?? "", req.url ?? "");
        this.requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body, operation });
        const fault = operation === "unknown" ? undefined : this.faults.get(operation)?.shift();
        const answer = () => {
          if (fault?.redirectTo) {
            res.writeHead(307, { location: fault.redirectTo });
            res.end();
            return;
          }
          const handled = fault?.status !== undefined ? { status: fault.status, body: fault.body ?? "" } : this.#handle(operation, req, body);
          res.writeHead(handled.status, { "content-type": "application/json" });
          res.end(handled.body);
        };
        if (fault?.delayMs) setTimeout(answer, fault.delayMs);
        else answer();
      });
    });
    await new Promise<void>((resolve) => this.#server?.listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
    return this;
  }

  async stop() {
    this.#server?.closeAllConnections();
    await new Promise<void>((resolve) => this.#server?.close(() => resolve()));
  }

  #operation(method: string, url: string): FakeOperation | "unknown" {
    const path = url.split("?")[0] ?? "";
    if (method === "GET" && path === "/api/relics/currencies") return "currencies";
    if (method === "GET" && path === "/api/discord/external-currency/balance") return "balance";
    if (method === "POST" && path === "/api/relics/payment-authorizations") return "authorize";
    const match = /^\/api\/relics\/payment-authorizations\/[^/]+\/(capture|reversal|refund)$/.exec(path);
    if (method === "POST" && match) return match[1] as FakeOperation;
    return "unknown";
  }

  #credentialsOk(body: Record<string, unknown>) {
    return body.clientId === SYNTHETIC_CLIENT_ID && body.clientSecret === SYNTHETIC_CLIENT_SECRET;
  }

  #available(userId: string) {
    let held = 0;
    for (const reservation of this.reservations.values()) if (reservation.userId === userId && reservation.status === "active") held += reservation.amount;
    return (this.balances.get(userId) ?? 0) - held;
  }

  #authorizationBody(reservation: Reservation, alreadyProcessed = false) {
    return {
      authorizationId: reservation.authorizationId,
      status: reservation.status,
      clientId: SYNTHETIC_CLIENT_ID,
      accountId: reservation.userId,
      relicType: "ctokens",
      currency: { key: "ctokens", name: "cTokens" },
      amount: reservation.amount,
      expiresAt: reservation.expiresAt,
      createdAt: reservation.createdAt,
      alreadyProcessed,
      merchantReference: reservation.merchantReference,
      orderId: reservation.orderId,
    };
  }

  #handle(operation: FakeOperation | "unknown", req: IncomingMessage, raw: string): { status: number; body: string } {
    if (operation === "unknown") return fail(404, "Not found");
    if (operation === "currencies") {
      const ctokens = {
        key: "ctokens",
        name: "cTokens",
        description: "",
        iconUrl: "",
        iconObjectKey: "",
        infoUrl: "",
        parentKey: null,
        enabled: true,
        capabilities: { buy: true, sell: false, withdraw: false, wager: false, exchange: false },
        issuer: { clientId: "", purchaseOnly: false, withdrawalOnly: false, walletWithdrawalFundingMode: "platform", treasuryLiabilityFeeBps: 0, treasuryLiabilityFixedFee: 0 },
        settlement: { payoutRatioRelics: this.ctokensRatio, payoutCurrency: this.ctokensPayoutCurrency, walletTargetCurrency: "USD", exchangeTargets: [] },
        isSystem: true,
      };
      const giftGold = { ...ctokens, key: "gift-gold", name: "Gift Gold", settlement: { payoutRatioRelics: 100, payoutCurrency: "EUR", exchangeTargets: [] } };
      return json(200, { success: true, data: { currencies: [giftGold, ...Array.from({ length: this.ctokensEntries }, () => ctokens)] } });
    }
    if (operation === "balance") {
      const header = String(req.headers.authorization ?? "");
      const decoded = header.startsWith("Basic ") ? Buffer.from(header.slice(6), "base64").toString("utf8") : "";
      if (decoded !== `${SYNTHETIC_CLIENT_ID}:${SYNTHETIC_CLIENT_SECRET}`) return fail(401, "Invalid client credentials");
      const params = new URL(req.url ?? "", "http://fake").searchParams;
      const userId = params.get("userId") ?? "";
      if (!/^[a-f0-9]{24}$/i.test(userId)) return fail(400, "A canonical Portal user _id is required for cTokens");
      const balance = this.balances.get(userId) ?? 0;
      return json(200, {
        success: true,
        balance,
        data: { balance, currentBalance: balance, userId, relicType: "ctokens", currencyKey: "ctokens", currencyLabel: "cTokens", scopeType: "global", scopeId: "global" },
      });
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return fail(400, "Unexpected token");
    }
    if (!this.#credentialsOk(body)) return fail(401, "Invalid client credentials");
    if (operation === "authorize") {
      const accountId = String(body.accountId ?? "");
      const merchantReference = String(body.merchantReference ?? "");
      const amount = Number(body.amount);
      if (!accountId || !merchantReference) return fail(400, "accountId and merchantReference are required");
      if (!Number.isInteger(amount) || amount <= 0) return fail(400, "amount must be a positive integer");
      if (this.maxTransferAmount > 0 && amount > this.maxTransferAmount) return fail(400, `Amount exceeds client authorization limit of ${this.maxTransferAmount}`);
      const authorizationId = `pay_auth_${Buffer.from(`${SYNTHETIC_CLIENT_ID}:${merchantReference}`).toString("base64url")}`;
      const existing = this.reservations.get(authorizationId);
      if (existing) return json(200, { success: true, data: this.#authorizationBody(existing, true) });
      if (!this.balances.has(accountId)) return fail(400, "User not found");
      const available = this.#available(accountId);
      if (available < amount) return fail(400, `Insufficient available relics. Available: ${available}, Requested: ${amount}`);
      const reservation: Reservation = {
        authorizationId,
        status: "active",
        userId: accountId,
        amount,
        merchantReference,
        orderId: String(body.orderId ?? ""),
        createdAt: "2026-12-05T00:00:00.000Z",
        expiresAt: "2026-12-05T00:15:00.000Z",
        refunded: 0,
        paidOut: false,
      };
      this.reservations.set(authorizationId, reservation);
      return json(200, { success: true, data: this.#authorizationBody(reservation) });
    }
    const authorizationId = decodeURIComponent((req.url ?? "").split("/")[4] ?? "");
    const reservation = this.reservations.get(authorizationId);
    if (operation === "capture") {
      if (!reservation) return fail(404, "Authorization not found");
      const settlementReference = String(body.settlementReference ?? "");
      const fingerprint = JSON.stringify([authorizationId, SYNTHETIC_CLIENT_ID, settlementReference, SYNTHETIC_TREASURY]);
      if (reservation.status === "confirmed") {
        if (reservation.captureFingerprint !== fingerprint) return fail(409, "Capture request conflicts with the confirmed authorization");
        return json(200, { success: true, data: reservation.captureResult });
      }
      if (reservation.status !== "active") return fail(400, `Authorization cannot be captured from status ${reservation.status}`);
      const balance = this.balances.get(reservation.userId) ?? 0;
      if (balance < reservation.amount) return fail(400, "Insufficient relics to confirm reservation");
      this.debits++;
      this.balances.set(reservation.userId, balance - reservation.amount);
      this.balances.set(SYNTHETIC_TREASURY, (this.balances.get(SYNTHETIC_TREASURY) ?? 0) + reservation.amount);
      reservation.status = "confirmed";
      reservation.captureFingerprint = fingerprint;
      reservation.captureResult = {
        ...this.#authorizationBody(reservation),
        settlementReference,
        settlementUserId: SYNTHETIC_TREASURY,
        settlement: { baseCurrency: "USD", baseAmount: reservation.amount / 100, withdrawalCurrency: "USD", withdrawalAmount: reservation.amount / 100, exchangeRate: 1 },
        accountBalance: this.balances.get(reservation.userId),
        treasuryBalance: this.balances.get(SYNTHETIC_TREASURY),
        amountCaptured: reservation.amount,
      };
      return json(200, { success: true, data: reservation.captureResult });
    }
    if (operation === "reversal") {
      if (!reservation) return fail(404, "Authorization not found");
      const reversalReference = String(body.reversalReference ?? "");
      if (reservation.status === "released") {
        return json(200, { success: true, data: { ...this.#authorizationBody(reservation, true), reversalReference: reservation.reversalReference ?? reversalReference } });
      }
      if (reservation.status !== "active") return fail(400, `Authorization cannot be reversed from status ${reservation.status}`);
      reservation.status = "released";
      reservation.reversalReference = reversalReference;
      return json(200, { success: true, data: { ...this.#authorizationBody(reservation), reversalReference, amountReleased: reservation.amount } });
    }
    // refund
    const refundReference = body.refundReference;
    const amount = body.amount;
    if (typeof refundReference !== "string" || !refundReference.trim() || refundReference.length > 200 || !Number.isSafeInteger(amount) || (amount as number) <= 0) {
      return fail(400, "A refundReference (up to 200 characters) and positive integer amount are required");
    }
    if (!reservation) return fail(403, "Client is not allowed to refund this authorization");
    const fingerprint = JSON.stringify([authorizationId, SYNTHETIC_CLIENT_ID, amount, refundReference]);
    const previous = this.refundOps.get(refundReference);
    if (previous) return previous.fingerprint === fingerprint ? json(200, { success: true, data: previous.result }) : fail(409, "Operation ID conflicts with a different request");
    if (reservation.status !== "confirmed") return fail(409, "Only captured authorizations can be refunded");
    if (reservation.refunded + (amount as number) > reservation.amount) return fail(409, "Refund exceeds the remaining captured amount");
    if (reservation.paidOut) return fail(409, "Captured value is already allocated or paid out; merchant settlement review is required");
    reservation.refunded += amount as number;
    this.balances.set(SYNTHETIC_TREASURY, (this.balances.get(SYNTHETIC_TREASURY) ?? 0) - (amount as number));
    this.balances.set(reservation.userId, (this.balances.get(reservation.userId) ?? 0) + (amount as number));
    const result = {
      authorizationId,
      clientId: SYNTHETIC_CLIENT_ID,
      accountId: reservation.userId,
      relicType: "ctokens",
      refundReference,
      amountRefunded: amount,
      totalRefunded: reservation.refunded,
      remainingCaptured: reservation.amount - reservation.refunded,
      accountBalance: this.balances.get(reservation.userId),
      treasuryBalance: this.balances.get(SYNTHETIC_TREASURY),
      settlementAdjustment: { baseCurrency: "USD", baseAmount: (amount as number) / 100, withdrawalCurrency: "USD", withdrawalAmount: (amount as number) / 100 },
    };
    this.refundOps.set(refundReference, { fingerprint, result });
    return json(200, { success: true, data: result });
  }
}
