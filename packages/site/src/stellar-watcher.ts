/**
 * What the merchant's wallet received on Stellar, read from Horizon. It is the chain side of
 * reconciliation for the store's own network: a payment that settled while the store died
 * before recording it leaves money in the wallet and no order, and this is how it is noticed.
 *
 * Read-only, public data, no key. An x402 payment on Stellar is a token transfer made by a
 * contract call, so Horizon lists it as an `invoke_host_function` operation with the balance
 * changes it caused; a classic payment to the same wallet is listed as a `payment`. Both count:
 * either one is money that arrived.
 *
 * The cursor (how far it has read) is kept by the caller, so a restart resumes where the last
 * run stopped instead of skipping what arrived while the store was down.
 */
import { usdc } from "@agentpos/core";
import type { PaymentWatcher, ReceivedPayment } from "./reconcile.js";

export interface StellarWatcherOptions {
  horizonUrl: string;
  /** The merchant's wallet. Horizon only lists accounts (`G...`), not contracts. */
  account: string;
  /** `USDC`, or `XLM` for the native asset. */
  assetCode: string;
  /** Issuer of the asset; ignored for XLM. */
  assetIssuer?: string | undefined;
  /** Where the last run stopped. Undefined on the very first run: it then starts from now. */
  loadCursor: () => string | undefined;
  saveCursor: (cursor: string) => void;
  fetchImpl?: typeof globalThis.fetch;
  /** Most operations read per run. */
  maxPerRun?: number;
}

interface BalanceChange {
  type?: string;
  from?: string;
  to?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
}

interface HorizonOperation {
  type?: string;
  paging_token?: string;
  transaction_hash?: string;
  transaction_successful?: boolean;
  from?: string;
  to?: string;
  amount?: string;
  asset_type?: string;
  asset_code?: string;
  asset_issuer?: string;
  asset_balance_changes?: BalanceChange[];
}

const PAGE = 100;

export function canWatchOnHorizon(account: string): boolean {
  return /^G[A-Z2-7]{55}$/.test(account);
}

export function createStellarPaymentWatcher(options: StellarWatcherOptions): PaymentWatcher {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const base = options.horizonUrl.replace(/\/+$/, "");
  const native = options.assetCode === "XLM";
  const isAsset = (c: { asset_type?: string; asset_code?: string; asset_issuer?: string }) =>
    native
      ? c.asset_type === "native"
      : c.asset_code === options.assetCode &&
        (options.assetIssuer === undefined || c.asset_issuer === options.assetIssuer);

  async function page(cursor: string): Promise<HorizonOperation[]> {
    const response = await fetchImpl(
      `${base}/accounts/${options.account}/payments?order=asc&limit=${PAGE}&cursor=${encodeURIComponent(cursor)}`,
      { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) },
    );
    // An account that does not exist yet has received nothing.
    if (response.status === 404) return [];
    if (!response.ok) throw new Error(`Horizon answered ${response.status}`);
    const body = (await response.json()) as { _embedded?: { records?: HorizonOperation[] } };
    return body._embedded?.records ?? [];
  }

  return {
    async recentPayments(): Promise<ReceivedPayment[]> {
      const received: ReceivedPayment[] = [];
      // First run ever: nothing before now is this store's concern.
      let cursor = options.loadCursor() ?? "now";
      const limit = options.maxPerRun ?? 1000;
      for (let read = 0; read < limit;) {
        const operations = await page(cursor);
        for (const op of operations) {
          if (op.paging_token) cursor = op.paging_token;
          if (op.transaction_successful === false || !op.transaction_hash) continue;
          const credits: Array<{ from: string; amount: string }> = [];
          if (op.type === "payment" && op.to === options.account && isAsset(op) && op.amount) {
            credits.push({ from: op.from ?? "", amount: op.amount });
          }
          for (const change of op.asset_balance_changes ?? []) {
            if (change.to === options.account && isAsset(change) && change.amount) {
              credits.push({ from: change.from ?? "", amount: change.amount });
            }
          }
          for (const credit of credits) {
            received.push({
              txHash: op.transaction_hash,
              // Horizon amounts are decimals with seven places, the catalog's own unit.
              amountMinor: usdc(credit.amount),
              from: credit.from,
            });
          }
        }
        read += operations.length;
        if (operations.length < PAGE) break;
      }
      // "now" is not a position: only save a real one, so the next run starts after it.
      if (cursor !== "now") options.saveCursor(cursor);
      else if (options.loadCursor() === undefined) {
        // Nothing arrived yet. Pin the start, so a payment during a later outage is not skipped.
        const latest = await fetchImpl(`${base}/payments?order=desc&limit=1`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(15_000),
        });
        if (latest.ok) {
          const body = (await latest.json()) as { _embedded?: { records?: HorizonOperation[] } };
          const token = body._embedded?.records?.[0]?.paging_token;
          if (token) options.saveCursor(token);
        }
      }
      return received;
    },
  };
}
