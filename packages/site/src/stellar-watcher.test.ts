/**
 * Money that reached the merchant's wallet on Stellar with no order behind it: read from
 * Horizon, remembered across restarts, reported once.
 */
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { resolveConfig, usdc } from "@agentpos/core";
import type { CatalogItem, OrderConnector } from "@agentpos/core";
import { createAgentPOSApp } from "./app.js";
import type { AlertEvent } from "./checkout.js";
import { parseSiteConfig } from "./config.js";
import { PaymentReconciler } from "./reconcile.js";
import type { ReceivedPayment } from "./reconcile.js";
import { canWatchOnHorizon, createStellarPaymentWatcher } from "./stellar-watcher.js";
import { SiteStorage } from "./storage.js";
import { stubFacilitator } from "./test-utils.js";

const wallet = Keypair.random().publicKey();
const ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const BUYER = "CANDFUS6PH3UMU2U5UMBUAACGWZJZ7XZ2OOJZ2PVEWPQQYULY2XT3TRI";
const TX = "ab".repeat(32);

/** An x402 payment as Horizon lists it: a contract call with the balance change it caused. */
const transfer = (over: Record<string, unknown> = {}, change: Record<string, unknown> = {}) => ({
  type: "invoke_host_function",
  paging_token: "200",
  transaction_hash: TX,
  transaction_successful: true,
  asset_balance_changes: [
    {
      type: "transfer",
      from: BUYER,
      to: wallet,
      amount: "3.0000000",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: ISSUER,
      ...change,
    },
  ],
  ...over,
});

function horizon(pages: Record<string, unknown[]>, latest = "100") {
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    asked.push(`${url.pathname}?${url.searchParams.get("cursor") ?? ""}`);
    if (url.pathname === "/payments") {
      return Response.json({ _embedded: { records: [{ paging_token: latest }] } });
    }
    const cursor = url.searchParams.get("cursor") ?? "";
    return Response.json({ _embedded: { records: pages[cursor] ?? [] } });
  }) as typeof globalThis.fetch;
  return { fetchImpl, asked };
}

function watcherOf(fetchImpl: typeof globalThis.fetch, assetCode = "USDC") {
  let cursor: string | undefined;
  const watcher = createStellarPaymentWatcher({
    horizonUrl: "https://horizon.test",
    account: wallet,
    assetCode,
    assetIssuer: ISSUER,
    loadCursor: () => cursor,
    saveCursor: (value) => {
      cursor = value;
    },
    fetchImpl,
  });
  return { watcher, cursor: () => cursor };
}

describe("the Stellar payment watcher", () => {
  it("starts from now on its first run, and pins where it started", async () => {
    const { fetchImpl } = horizon({}, "150");
    const { watcher, cursor } = watcherOf(fetchImpl);
    expect(await watcher.recentPayments()).toEqual([]);
    expect(cursor()).toBe("150");
  });

  it("reports an x402 payment received after its cursor, in the catalog's unit", async () => {
    const { fetchImpl } = horizon({ "150": [transfer()] }, "150");
    const { watcher, cursor } = watcherOf(fetchImpl);
    await watcher.recentPayments();
    expect(await watcher.recentPayments()).toEqual([
      { txHash: TX, amountMinor: usdc("3"), from: BUYER },
    ]);
    // It resumes after that operation: a restart does not report it twice or skip the next.
    expect(cursor()).toBe("200");
  });

  it("counts a classic payment to the wallet too", async () => {
    const classic = {
      type: "payment",
      paging_token: "210",
      transaction_hash: TX,
      transaction_successful: true,
      from: "GPAYER",
      to: wallet,
      amount: "1.5000000",
      asset_type: "credit_alphanum4",
      asset_code: "USDC",
      asset_issuer: ISSUER,
    };
    const { fetchImpl } = horizon({ "150": [classic] }, "150");
    const { watcher } = watcherOf(fetchImpl);
    await watcher.recentPayments();
    expect(await watcher.recentPayments()).toEqual([
      { txHash: TX, amountMinor: usdc("1.5"), from: "GPAYER" },
    ]);
  });

  it("ignores money that left, another asset, another issuer and a failed transaction", async () => {
    const { fetchImpl } = horizon(
      {
        "150": [
          transfer({ paging_token: "201" }, { from: wallet, to: BUYER }),
          transfer({ paging_token: "202" }, { asset_code: "EURC" }),
          transfer({ paging_token: "203" }, { asset_issuer: Keypair.random().publicKey() }),
          transfer({ paging_token: "204", transaction_successful: false }),
        ],
      },
      "150",
    );
    const { watcher, cursor } = watcherOf(fetchImpl);
    await watcher.recentPayments();
    expect(await watcher.recentPayments()).toEqual([]);
    expect(cursor()).toBe("204");
  });

  it("reads the native asset for a store that charges XLM", async () => {
    const { fetchImpl } = horizon(
      {
        "150": [
          transfer({}, { asset_type: "native", asset_code: undefined, asset_issuer: undefined }),
        ],
      },
      "150",
    );
    const { watcher } = watcherOf(fetchImpl, "XLM");
    await watcher.recentPayments();
    expect((await watcher.recentPayments()).map((p) => p.amountMinor)).toEqual([usdc("3")]);
  });

  it("fails, and keeps its place, when Horizon does not answer", async () => {
    let cursor: string | undefined = "150";
    const watcher = createStellarPaymentWatcher({
      horizonUrl: "https://horizon.test",
      account: wallet,
      assetCode: "USDC",
      loadCursor: () => cursor,
      saveCursor: (value) => {
        cursor = value;
      },
      fetchImpl: (async () => new Response("", { status: 503 })) as typeof globalThis.fetch,
    });
    await expect(watcher.recentPayments()).rejects.toThrow("503");
    expect(cursor).toBe("150");
  });

  it("only watches an account, not a contract", () => {
    expect(canWatchOnHorizon(wallet)).toBe(true);
    expect(canWatchOnHorizon(BUYER)).toBe(false);
  });
});

describe("a payment with no order on the store's own network", () => {
  const ebook: CatalogItem = {
    id: "ebook",
    externalId: "13",
    type: "product",
    title: "E-book",
    descriptionAgent: "PDF guide.",
    url: "https://shop.test/product/ebook/",
    attributes: {},
    priceUsdc: usdc("3"),
    stockMode: "untracked",
    physical: false,
    status: "published",
    sourceEvidence: [],
  };
  const connector: OrderConnector = {
    platform: "generic",
    getAvailability: async (items) => items.map((i) => ({ itemId: i.itemId, available: true })),
    createOrder: async () => ({ externalOrderId: "woo-1" }),
  };

  function store(storage: SiteStorage, received: ReceivedPayment[], alerts: AlertEvent[]) {
    storage.upsertItem(ebook);
    return createAgentPOSApp({
      site: parseSiteConfig({
        siteUrl: "https://shop.test",
        displayName: "Test Shop",
        payTo: wallet,
        platform: "generic",
      }),
      core: resolveConfig({ network: "testnet" }),
      storage,
      connector,
      facilitator: stubFacilitator({ txHash: TX }),
      receiptSecret: Keypair.random().secret(),
      ownNetworkWatcher: { recentPayments: async () => received.splice(0) },
      alert: (event) => {
        alerts.push(event);
      },
    });
  }

  it("is reported once, with the order it probably paid, and survives a restart", async () => {
    const storage = new SiteStorage(":memory:");
    const alerts: AlertEvent[] = [];
    const gate = store(storage, [{ txHash: TX, amountMinor: usdc("3"), from: BUYER }], alerts);
    // The agent got as far as the pending order; the store died before recording the payment.
    const cart = await gate.checkout.createCart([{ itemId: "ebook", quantity: 1 }]);
    const order = gate.checkout.beginOrder(cart.id);

    const start = Date.now();
    await gate.reconciler?.run(start);
    expect(alerts).toHaveLength(0); // inside the grace period

    // The store restarts: a new process, the same database.
    const restarted = store(storage, [], alerts);
    await restarted.reconciler?.run(start + 3 * 60_000);
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: "critical",
      code: "PAYMENT_WITHOUT_ORDER",
      details: { network: "stellar:testnet", txHash: TX, candidateOrders: [order.id] },
    });
    const health = (await (
      await restarted.fetch(new Request("https://shop.test/agentpos/health"))
    ).json()) as { reconciliation: { paymentsWithoutOrder: number } };
    expect(health.reconciliation.paymentsWithoutOrder).toBe(1);

    await restarted.reconciler?.run(start + 10 * 60_000);
    expect(alerts).toHaveLength(1);
  });

  it("is not reported when the store did record it", async () => {
    const storage = new SiteStorage(":memory:");
    const alerts: AlertEvent[] = [];
    const gate = store(storage, [{ txHash: TX, amountMinor: usdc("3"), from: BUYER }], alerts);
    const cart = await gate.checkout.createCart([{ itemId: "ebook", quantity: 1 }]);
    await gate.checkout.markPaid(cart.id, {
      txHash: TX,
      network: "stellar:testnet",
      amount: usdc("3"),
      payer: BUYER,
      adapterVersion: "test",
    });
    await gate.reconciler?.run(Date.now() + 3 * 60_000);
    expect(alerts).toHaveLength(0);
  });

  it("forgets a reported payment after a week instead of counting it forever", async () => {
    const storage = new SiteStorage(":memory:");
    const alerts: AlertEvent[] = [];
    const reconciler = new PaymentReconciler({
      storage,
      watchers: [
        {
          network: "stellar:testnet",
          watcher: {
            recentPayments: (() => {
              let first = true;
              return async () => {
                if (!first) return [];
                first = false;
                return [{ txHash: TX, amountMinor: usdc("3"), from: BUYER }];
              };
            })(),
          },
        },
      ],
      alert: (event) => {
        alerts.push(event);
      },
    });
    const start = Date.now();
    await reconciler.run(start);
    await reconciler.run(start + 3 * 60_000);
    expect(reconciler.report()[0]?.paymentsWithoutOrder).toBe(1);
    await reconciler.run(start + 8 * 24 * 3600_000);
    expect(reconciler.report()[0]?.paymentsWithoutOrder).toBe(0);
    expect(alerts).toHaveLength(1);
  });
});
