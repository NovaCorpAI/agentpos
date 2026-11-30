/**
 * The payment path under failure: a cart is paid once, a payment and its order are recorded
 * together, and a payment that settled but could not be recorded reaches a person instead of
 * being written off as an expired quote.
 */
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { resolveConfig, usdc, usdcFromMinor } from "@agentpos/core";
import type { CatalogItem, OrderConnector, PaidOrderInput } from "@agentpos/core";
import type { FacilitatorClient } from "@x402/core/server";
import { createAgentPOSApp } from "./app.js";
import type { AgentPOSSite } from "./app.js";
import type { AlertEvent } from "./checkout.js";
import { parseSiteConfig } from "./config.js";
import { SiteStorage } from "./storage.js";
import { payLikeAnAgent, stubFacilitator } from "./test-utils.js";

const payTo = Keypair.random().publicKey();
const core = resolveConfig({ network: "testnet" });
const NETWORK = "stellar:testnet";
const TX_1 = "11".repeat(32);
const TX_2 = "22".repeat(32);

const ebook: CatalogItem = {
  id: "ebook",
  externalId: "13",
  type: "product",
  title: "E-book",
  descriptionAgent: "PDF guide, 120 pages.",
  url: "https://shop.test/product/ebook/",
  attributes: {},
  priceUsdc: usdc("2"),
  stockMode: "untracked",
  physical: false,
  status: "published",
  sourceEvidence: [{ source: "test", locator: "fixture" }],
};

function makeSite(facilitator: FacilitatorClient = stubFacilitator({ txHash: TX_1 })) {
  const created: PaidOrderInput[] = [];
  const alerts: AlertEvent[] = [];
  const connector: OrderConnector = {
    platform: "generic",
    getAvailability: async (items) => items.map((i) => ({ itemId: i.itemId, available: true })),
    createOrder: async (input) => {
      created.push(input);
      return { externalOrderId: `woo-${created.length}` };
    },
  };
  const storage = new SiteStorage(":memory:");
  storage.upsertItem(ebook);
  const gate = createAgentPOSApp({
    site: parseSiteConfig({
      siteUrl: "https://shop.test",
      displayName: "Test Shop",
      payTo,
      platform: "generic",
    }),
    core,
    storage,
    connector,
    facilitator,
    receiptSecret: Keypair.random().secret(),
    alert: (event) => {
      alerts.push(event);
    },
  });
  return { gate, created, alerts, facilitator };
}

async function newCart(gate: AgentPOSSite): Promise<string> {
  const response = await gate.fetch(
    new Request("https://shop.test/agentpos/cart", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ items: [{ itemId: "ebook", quantity: 1 }] }),
    }),
  );
  return ((await response.json()) as { cartId: string }).cartId;
}

const checkoutUrl = (cartId: string): string =>
  `https://shop.test/agentpos/checkout?cart=${cartId}`;

const pay = (gate: AgentPOSSite, cartId: string) =>
  payLikeAnAgent(gate.fetch, checkoutUrl(cartId), { method: "POST" });

const settlement = (txHash: string) => ({
  txHash,
  network: NETWORK,
  amount: usdcFromMinor(20_000_000n),
  payer: "GPAYER",
  adapterVersion: "test",
});

describe("a cart is paid once", () => {
  it("answers an already paid cart with its order, and never asks for a payment again", async () => {
    const { gate, facilitator } = makeSite();
    const cartId = await newCart(gate);
    expect((await pay(gate, cartId)).paid?.status).toBe(200);
    const settledOnce = (facilitator as unknown as { settleCalls: number }).settleCalls;

    // An agent that lost the first response and asks again.
    const again = await pay(gate, cartId);
    expect(again.first.status).toBe(409);
    expect(again.paid).toBeUndefined();
    const body = (await again.first.json()) as {
      error: { code: string; details: { orderId: string; txHash: string } };
    };
    expect(body.error.code).toBe("CART_ALREADY_PAID");
    expect(body.error.details.txHash).toBe(TX_1);
    expect(body.error.details.orderId).toBe(gate.storage.getOrderByCart(cartId)?.id);
    expect((facilitator as unknown as { settleCalls: number }).settleCalls).toBe(settledOnce);
  });

  it("lets only one of two simultaneous signed payments through", async () => {
    const stub = stubFacilitator({ txHash: TX_1 });
    const settle = stub.settle.bind(stub);
    // A settlement that takes a moment, as a real one does.
    stub.settle = async (payload, requirements) => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return settle(payload, requirements);
    };
    const { gate, created } = makeSite(stub);
    const cartId = await newCart(gate);

    const [a, b] = await Promise.all([pay(gate, cartId), pay(gate, cartId)]);
    const statuses = [a.paid?.status, b.paid?.status].sort();
    expect(statuses).toEqual([200, 409]);
    const refused = a.paid?.status === 409 ? a.paid : b.paid;
    const error = ((await refused?.json()) as { error: { code: string; retryable: boolean } })
      .error;
    expect(error).toMatchObject({ code: "PAYMENT_IN_PROGRESS", retryable: true });
    expect(refused?.headers.get("retry-after")).toBe("2");
    expect(stub.settleCalls).toBe(1);
    expect(created).toHaveLength(1);

    // The lock is released: the cart now answers as paid, not as busy.
    expect((await pay(gate, cartId)).first.status).toBe(409);
  });

  it("leaves the order untouched and alerts when a second payment settles for it anyway", async () => {
    const { gate, created, alerts } = makeSite();
    const cartId = await newCart(gate);
    await pay(gate, cartId);
    const before = gate.storage.getOrderByCart(cartId);

    const after = await gate.checkout.markPaid(cartId, settlement(TX_2));
    expect(after.payment?.txHash).toBe(TX_1);
    expect(after.status).toBe(before?.status);
    expect(created).toHaveLength(1);
    expect(alerts.at(-1)).toMatchObject({
      severity: "critical",
      code: "DUPLICATE_PAYMENT",
      details: { firstTxHash: TX_1, secondTxHash: TX_2 },
    });
    const held = gate.receipts?.forOrder(after.id).at(-1);
    expect(held?.body.event).toBe("order.held");
    expect(held?.body.discrepancy).toMatchObject({ duplicatePayment: { txHash: TX_2 } });
    // Recorded, so that hash can never pay another cart.
    expect(gate.storage.getPayment(NETWORK, TX_2)?.orderId).toBe(after.id);

    // The same second payment reported twice alerts once.
    const count = alerts.length;
    await gate.checkout.markPaid(cartId, settlement(TX_2));
    expect(alerts).toHaveLength(count);
  });
});

describe("a payment and its order are recorded together", () => {
  it("records neither when the order cannot be saved, and both on the next try", async () => {
    const { gate, created } = makeSite();
    const cartId = await newCart(gate);
    gate.checkout.beginOrder(cartId);

    const saveOrder = gate.storage.saveOrder.bind(gate.storage);
    let failures = 1;
    gate.storage.saveOrder = (order) => {
      if (order.status === "paid" && failures > 0) {
        failures -= 1;
        throw new Error("disk full");
      }
      saveOrder(order);
    };

    await expect(gate.checkout.markPaid(cartId, settlement(TX_1))).rejects.toThrow("disk full");
    expect(gate.storage.getPayment(NETWORK, TX_1)).toBeUndefined();
    expect(gate.storage.getOrderByCart(cartId)?.status).toBe("pending_payment");

    const paid = await gate.checkout.markPaid(cartId, settlement(TX_1));
    expect(paid.status).toBe("paid");
    expect(paid.payment?.txHash).toBe(TX_1);
    expect(created).toHaveLength(1);
  });

  it("finishes an order left with a recorded payment and no paid status", async () => {
    const { gate, created } = makeSite();
    const cartId = await newCart(gate);
    const order = gate.checkout.beginOrder(cartId);
    // What an older version could leave behind: the payment row, and nothing else.
    gate.storage.recordPayment(order.id, {
      txHash: TX_1,
      network: NETWORK,
      asset: "USDC",
      amountMinor: usdcFromMinor(20_000_000n),
      ts: new Date().toISOString(),
    });

    const repaired = await gate.checkout.markPaid(cartId, settlement(TX_1));
    expect(repaired.status).toBe("paid");
    expect(repaired.externalOrderId).toBe("woo-1");
    expect(created).toHaveLength(1);
    expect(gate.receipts?.forOrder(order.id).at(-1)?.body.event).toBe("order.settled");
  });
});

describe("a payment that settled and could not be recorded", () => {
  it("alerts with the transaction hash and is never written off as an expired quote", async () => {
    const { gate, alerts } = makeSite();
    const cartId = await newCart(gate);
    gate.checkout.markPaid = async () => {
      throw new Error("database is locked");
    };

    const { paid } = await pay(gate, cartId);
    expect(paid?.status).toBe(200);
    expect(alerts.at(-1)).toMatchObject({
      severity: "critical",
      code: "PAYMENT_WITHOUT_ORDER",
      details: { cartId, txHash: TX_1, reason: "database is locked" },
    });
    const order = gate.storage.getOrderByCart(cartId);
    expect(order?.hold).toMatchObject({
      reason: "SETTLEMENT_UNRECORDED",
      details: { txHash: TX_1 },
    });

    // Long after the cart expired, the sweep still leaves it for a person.
    await gate.checkout.sweepOrderLifecycle(new Date(Date.now() + 7 * 24 * 3600_000));
    expect(gate.storage.getOrder(order?.id as string)?.status).toBe("pending_payment");
  });
});

describe("orders waiting for the platform", () => {
  it("are found oldest first, however many newer paid orders exist", async () => {
    const { gate } = makeSite();
    const storage = gate.storage;
    const base = {
      quote: { lines: [], totalUsdc: usdcFromMinor(1n), payTo, requiresShipping: false },
      status: "paid" as const,
    };
    const at = (n: number): string => new Date(Date.UTC(2026, 0, 1, 0, 0, n)).toISOString();
    storage.saveOrder({
      ...base,
      id: "old-stuck",
      cartId: "c0",
      createdAt: at(0),
      updatedAt: at(0),
    });
    for (let n = 1; n <= 6; n += 1) {
      storage.saveOrder({
        ...base,
        id: `done-${n}`,
        cartId: `c${n}`,
        externalOrderId: `woo-${n}`,
        createdAt: at(n),
        updatedAt: at(n),
      });
    }
    storage.saveOrder({
      ...base,
      id: "new-stuck",
      cartId: "c9",
      createdAt: at(9),
      updatedAt: at(9),
    });
    expect(storage.listStuckPaidOrders(1).map((o) => o.id)).toEqual(["old-stuck"]);
    expect(gate.checkout.stuckOrders().map((o) => o.id)).toEqual(["old-stuck", "new-stuck"]);
  });
});
