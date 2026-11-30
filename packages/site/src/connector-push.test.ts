/**
 * One paid order is pushed to the platform once, however many callers ask at the same time:
 * the settlement itself, the retry worker, the dashboard and the CLI.
 */
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { resolveConfig, usdc } from "@agentpos/core";
import type { CatalogItem, OrderConnector } from "@agentpos/core";
import { createAgentPOSApp } from "./app.js";
import { parseSiteConfig } from "./config.js";
import { SiteStorage } from "./storage.js";
import { payLikeAnAgent, stubFacilitator } from "./test-utils.js";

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

describe("a slow platform", () => {
  it("gets each paid order once, even when the retry worker runs during the first push", async () => {
    let creating = 0;
    let created = 0;
    let release: () => void = () => undefined;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const connector: OrderConnector = {
      platform: "generic",
      getAvailability: async (items) => items.map((i) => ({ itemId: i.itemId, available: true })),
      createOrder: async () => {
        creating += 1;
        await slow;
        created += 1;
        return { externalOrderId: `woo-${created}` };
      },
    };
    const storage = new SiteStorage(":memory:");
    storage.upsertItem(ebook);
    const gate = createAgentPOSApp({
      site: parseSiteConfig({
        siteUrl: "https://shop.test",
        displayName: "Test Shop",
        payTo: Keypair.random().publicKey(),
        platform: "generic",
      }),
      core: resolveConfig({ network: "testnet" }),
      storage,
      connector,
      facilitator: stubFacilitator({ txHash: "ab".repeat(32) }),
      receiptSecret: Keypair.random().secret(),
    });
    const cartResponse = await gate.fetch(
      new Request("https://shop.test/agentpos/cart", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ items: [{ itemId: "ebook", quantity: 1 }] }),
      }),
    );
    const { cartId } = (await cartResponse.json()) as { cartId: string };

    // The payment settles and its push to the platform hangs.
    const paying = payLikeAnAgent(
      gate.fetch,
      `https://shop.test/agentpos/checkout?cart=${cartId}`,
      { method: "POST" },
    );
    while (creating === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    const order = gate.storage.getOrderByCart(cartId);
    expect(order?.status).toBe("paid");

    // Meanwhile the worker ticks twice, an hour "later", and a person presses retry.
    const later = Date.now() + 3600_000;
    const others = Promise.all([
      gate.checkout.retryPending(later),
      gate.checkout.retryPending(later),
      gate.checkout.retryConnector(order?.id as string),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(creating).toBe(1);

    release();
    await Promise.all([paying, others]);
    expect(created).toBe(1);
    expect(gate.storage.getOrderByCart(cartId)?.externalOrderId).toBe("woo-1");
  });
});
