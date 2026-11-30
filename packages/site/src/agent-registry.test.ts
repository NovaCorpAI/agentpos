/**
 * Agent identity and reputation (Stellar 8004) at the HTTP surface: a store that requires a
 * registered agent refuses one that is not, a registry id is believed only from the key that
 * controls it, and a settled order leaves exactly one feedback record that carries the
 * receipt's hash.
 */
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { resolveConfig, usdc } from "@agentpos/core";
import type { CatalogItem, OrderConnector } from "@agentpos/core";
import { signRequest } from "@agentpos/identity";
import type { Receipt } from "@agentpos/receipts";
import {
  AGENT_REGISTRY_ID_HEADER,
  ORDER_FEEDBACK_TAG,
  Stellar8004Error,
} from "@agentpos/stellar8004";
import type { FeedbackInput, FeedbackRecord, TransactionSigner } from "@agentpos/stellar8004";
import { retryDelayMs } from "./agent-registry.js";
import type { AgentRegistry } from "./agent-registry.js";
import type { AlertEvent } from "./checkout.js";
import { createAgentPOSApp } from "./app.js";
import type { AgentPOSSite } from "./app.js";
import { parseSiteConfig } from "./config.js";
import type { SiteConfigInput } from "./config.js";
import { SiteStorage } from "./storage.js";
import { payLikeAnAgent, stubFacilitator } from "./test-utils.js";

const payTo = Keypair.random().publicKey();
const core = resolveConfig({ network: "testnet" });
const PAYMENT_TX = "ab".repeat(32);
const FEEDBACK_TX = "cd".repeat(32);
const CART_BODY = JSON.stringify({ items: [{ itemId: "ebook", quantity: 1 }] });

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

const connector: OrderConnector = {
  platform: "generic",
  getAvailability: async (items) => items.map((i) => ({ itemId: i.itemId, available: true })),
  createOrder: async () => ({ externalOrderId: "woo-1" }),
};

/** The registries as the store sees them, with switches for the failures under test. */
class FakeRegistry implements AgentRegistry {
  readonly network = "stellar:testnet";
  readonly owners = new Map<number, string>();
  readonly reputation = new Map<number, { count: number; value: string }>();
  readonly written: Array<{ author: string; input: FeedbackInput }> = [];
  summaryReviewers: string[] | undefined;
  /** How many times the store walked its earlier feedback looking for a record. */
  lookups = 0;
  down = false;
  /** Errors thrown by the next calls to giveFeedback, in order. */
  failNext: Error[] = [];
  /** When true, a failed giveFeedback still lands (the store just did not see it confirm). */
  landOnFailure = false;

  private check(): void {
    if (this.down) {
      throw new Stellar8004Error("REGISTRY_UNAVAILABLE", "rpc is down", "try again");
    }
  }
  async getAgent(agentId: number) {
    this.check();
    const owner = this.owners.get(agentId);
    return owner ? { agentId, owner, wallet: undefined, uri: undefined } : undefined;
  }
  async controls(address: string, agentId: number) {
    this.check();
    return this.owners.get(agentId) === address;
  }
  async summary(agentId: number, options: { reviewers?: string[] } = {}) {
    this.check();
    this.summaryReviewers = options.reviewers;
    const found = this.reputation.get(agentId) ?? { count: 0, value: "0" };
    return { ...found, decimals: 0, reviewers: options.reviewers ?? [] };
  }
  async findFeedback(agentId: number, author: string, match: { tag1?: string; tag2: string }) {
    this.check();
    this.lookups += 1;
    const index = this.written.findIndex(
      (w) => w.author === author && w.input.agentId === agentId && w.input.tag2 === match.tag2,
    );
    if (index < 0) return undefined;
    return {
      agentId,
      author,
      index: index + 1,
      value: "100",
      valueDecimals: 0,
      tag1: ORDER_FEEDBACK_TAG,
      tag2: match.tag2,
      revoked: false,
    } satisfies FeedbackRecord;
  }
  async giveFeedback(signer: TransactionSigner, input: FeedbackInput) {
    this.check();
    const failure = this.failNext.shift();
    if (failure) {
      if (this.landOnFailure) this.written.push({ author: signer.publicKey, input });
      throw failure;
    }
    this.written.push({ author: signer.publicKey, input });
    return { txHash: FEEDBACK_TX, feedbackIndex: this.written.length };
  }
}

function makeSite(
  registry: FakeRegistry | undefined,
  agentRegistry?: NonNullable<SiteConfigInput["policy"]>["agentRegistry"],
  enabled = true,
): AgentPOSSite {
  alerts = [];
  const site = parseSiteConfig({
    siteUrl: "https://shop.test",
    displayName: "Test Shop",
    payTo,
    platform: "generic",
    stellar8004: { enabled },
    ...(agentRegistry ? { policy: { agentRegistry } } : {}),
  });
  const storage = new SiteStorage(":memory:");
  storage.upsertItem(ebook);
  return createAgentPOSApp({
    site,
    core,
    storage,
    connector,
    facilitator: stubFacilitator({ txHash: PAYMENT_TX }),
    receiptSecret: Keypair.random().secret(),
    alert: (event) => {
      alerts.push(event);
    },
    ...(registry ? { agentRegistry: registry } : {}),
  });
}

/** Alerts raised by the last store built. */
let alerts: AlertEvent[] = [];

function cartRequest(options: { secret?: string; agentId?: number | string } = {}): Request {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    ...(options.secret
      ? signRequest(options.secret, { method: "POST", path: "/agentpos/cart", body: CART_BODY })
      : {}),
    ...(options.agentId !== undefined
      ? { [AGENT_REGISTRY_ID_HEADER]: String(options.agentId) }
      : {}),
  };
  return new Request("https://shop.test/agentpos/cart", {
    method: "POST",
    headers,
    body: CART_BODY,
  });
}

async function errorOf(response: Response): Promise<{ code: string; retryable?: boolean }> {
  return ((await response.json()) as { error: { code: string; retryable?: boolean } }).error;
}

async function buy(
  gate: AgentPOSSite,
  request: Request,
): Promise<{ cartId: string; orderId: string }> {
  const created = await gate.fetch(request);
  expect(created.status).toBe(201);
  const { cartId } = (await created.json()) as { cartId: string };
  const { paid } = await payLikeAnAgent(
    gate.fetch,
    `https://shop.test/agentpos/checkout?cart=${cartId}`,
    { method: "POST" },
  );
  expect(paid?.status).toBe(200);
  const order = gate.storage.getOrderByCart(cartId);
  return { cartId, orderId: order?.id as string };
}

function registeredAgent(registry: FakeRegistry, agentId = 167): Keypair {
  const agent = Keypair.random();
  registry.owners.set(agentId, agent.publicKey());
  return agent;
}

describe("a store that requires a registered agent", () => {
  it("refuses an anonymous agent, with a code it can act on, and keeps a receipt of the refusal", async () => {
    const gate = makeSite(new FakeRegistry(), { requireRegistered: true });
    const response = await gate.fetch(cartRequest());
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("POLICY_AGENT_NOT_REGISTERED");
    const denied = gate.receipts?.list().at(-1);
    expect(denied?.body.event).toBe("policy.denied");
    expect(denied?.body.policy?.code).toBe("POLICY_AGENT_NOT_REGISTERED");
  });

  it("refuses an agent that signs its request but names no registry entry", async () => {
    const gate = makeSite(new FakeRegistry(), { requireRegistered: true });
    const response = await gate.fetch(cartRequest({ secret: Keypair.random().secret() }));
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("POLICY_AGENT_NOT_REGISTERED");
  });

  it("quotes for an agent whose signing key controls the entry it names", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    const gate = makeSite(registry, { requireRegistered: true });
    const response = await gate.fetch(cartRequest({ secret: agent.secret(), agentId: 167 }));
    expect(response.status).toBe(201);
    const { cartId } = (await response.json()) as { cartId: string };
    expect(gate.checkout.getCart(cartId).agent?.registry).toMatchObject({
      network: "stellar:testnet",
      agentId: 167,
      owner: agent.publicKey(),
    });
  });

  it("answers 503, retryable, while the registry cannot be read", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    registry.down = true;
    const gate = makeSite(registry, { requireRegistered: true });
    const response = await gate.fetch(cartRequest({ secret: agent.secret(), agentId: 167 }));
    expect(response.status).toBe(503);
    expect(await errorOf(response)).toMatchObject({
      code: "AGENT_REGISTRY_UNAVAILABLE",
      retryable: true,
    });
  });
});

describe("a claimed registry id", () => {
  it("is refused when the signing key does not control that agent", async () => {
    const registry = new FakeRegistry();
    registeredAgent(registry);
    const gate = makeSite(registry);
    const response = await gate.fetch(
      cartRequest({ secret: Keypair.random().secret(), agentId: 167 }),
    );
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("AGENT_REGISTRY_MISMATCH");
  });

  it("is refused when no such agent is registered", async () => {
    const gate = makeSite(new FakeRegistry());
    const response = await gate.fetch(
      cartRequest({ secret: Keypair.random().secret(), agentId: 9999 }),
    );
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("AGENT_REGISTRY_MISMATCH");
  });

  it("is refused on a request that is not signed", async () => {
    const registry = new FakeRegistry();
    registeredAgent(registry);
    const gate = makeSite(registry);
    const response = await gate.fetch(cartRequest({ agentId: 167 }));
    expect(response.status).toBe(401);
    expect((await errorOf(response)).code).toBe("AGENT_IDENTITY_REQUIRED");
  });

  it("is refused when it is not a number", async () => {
    const gate = makeSite(new FakeRegistry());
    const response = await gate.fetch(
      cartRequest({ secret: Keypair.random().secret(), agentId: "167; drop" }),
    );
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("AGENT_REGISTRY_MISMATCH");
  });

  it("does not stop a sale when the registry is down and the policy does not need it", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    registry.down = true;
    const gate = makeSite(registry);
    const response = await gate.fetch(cartRequest({ secret: agent.secret(), agentId: 167 }));
    expect(response.status).toBe(201);
    const { cartId } = (await response.json()) as { cartId: string };
    expect(gate.checkout.getCart(cartId).agent?.registry).toBeUndefined();
  });

  it("is ignored by a store that has the registry off", async () => {
    const gate = makeSite(undefined, undefined, false);
    const response = await gate.fetch(
      cartRequest({ secret: Keypair.random().secret(), agentId: 167 }),
    );
    expect(response.status).toBe(201);
    expect(gate.agentFeedback).toBeUndefined();
  });
});

describe("a minimum reputation", () => {
  const reviewer = Keypair.random().publicKey();
  const rules = { minFeedbackCount: 2, minReputation: 80, trustedReviewers: [reviewer] };

  it("refuses a registered agent below it, and reads the summary over the trusted reviewers only", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    registry.reputation.set(167, { count: 1, value: "100" });
    const gate = makeSite(registry, rules);
    const response = await gate.fetch(cartRequest({ secret: agent.secret(), agentId: 167 }));
    expect(response.status).toBe(403);
    expect((await errorOf(response)).code).toBe("POLICY_AGENT_REPUTATION");
    expect(registry.summaryReviewers).toEqual([reviewer]);
  });

  it("sells to a registered agent that meets it", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    registry.reputation.set(167, { count: 2, value: "95" });
    const gate = makeSite(registry, rules);
    const response = await gate.fetch(cartRequest({ secret: agent.secret(), agentId: 167 }));
    expect(response.status).toBe(201);
  });
});

describe("feedback after a settled order", () => {
  async function settled() {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    const gate = makeSite(registry);
    const { orderId } = await buy(gate, cartRequest({ secret: agent.secret(), agentId: 167 }));
    await gate.agentFeedback?.process();
    const receipt = gate.receipts?.forOrder(orderId).at(-1) as Receipt;
    return { registry, gate, orderId, receipt };
  }

  it("is written once, by the receipt's signer, with the receipt hash and the payment hash", async () => {
    const { registry, gate, orderId, receipt } = await settled();
    expect(registry.written).toHaveLength(1);
    const [{ author, input }] = registry.written as [{ author: string; input: FeedbackInput }];
    expect(author).toBe(receipt.body.store.signer);
    expect(input).toMatchObject({
      agentId: 167,
      value: 100,
      tag1: ORDER_FEEDBACK_TAG,
      tag2: PAYMENT_TX,
      endpoint: "https://shop.test",
      feedbackUri: `https://shop.test/agentpos/receipts/${receipt.hash}`,
      feedbackHash: receipt.hash,
    });
    expect(gate.agentFeedback?.forOrder(orderId)).toMatchObject({
      status: "sent",
      feedbackTxHash: FEEDBACK_TX,
      feedbackIndex: 1,
    });
  });

  it("is written without walking the store's earlier feedback when it is the first attempt", async () => {
    const { registry } = await settled();
    expect(registry.lookups).toBe(0);
  });

  it("is pointed to from the order's receipt, so a buyer knows where to look on the network", async () => {
    const { gate, orderId, receipt } = await settled();
    const response = await gate.fetch(
      new Request(`https://shop.test/agentpos/orders/${orderId}/receipt`),
    );
    const body = (await response.json()) as { feedback?: Record<string, unknown> };
    expect(body.feedback).toEqual({
      registry: "stellar8004",
      network: "stellar:testnet",
      agentId: 167,
      author: receipt.body.store.signer,
      status: "sent",
      paymentTxHash: PAYMENT_TX,
      receiptHash: receipt.hash,
      txHash: FEEDBACK_TX,
      index: 1,
    });
    const byHash = await gate.fetch(
      new Request(`https://shop.test/agentpos/receipts/${receipt.hash}`),
    );
    expect(((await byHash.json()) as { feedback?: unknown }).feedback).toEqual(body.feedback);
  });

  it("is not written again when the same order is processed again", async () => {
    const { registry, gate, orderId, receipt } = await settled();
    const order = gate.checkout.getOrder(orderId);
    expect(gate.agentFeedback?.enqueue(order, receipt)?.status).toBe("sent");
    await gate.agentFeedback?.process(new Date(Date.now() + 24 * 3600_000));
    expect(registry.written).toHaveLength(1);
  });

  it("is not written for an agent that named no registry entry", async () => {
    const registry = new FakeRegistry();
    const gate = makeSite(registry);
    const { orderId } = await buy(gate, cartRequest());
    await gate.agentFeedback?.process();
    expect(registry.written).toHaveLength(0);
    expect(gate.agentFeedback?.forOrder(orderId)).toBeUndefined();
  });

  it("retries after the transaction's validity has passed, and then writes it once", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    registry.failNext.push(new Stellar8004Error("REGISTRY_UNAVAILABLE", "rpc is down", "retry"));
    const gate = makeSite(registry);
    const { orderId } = await buy(gate, cartRequest({ secret: agent.secret(), agentId: 167 }));
    await gate.agentFeedback?.process();
    const pending = gate.agentFeedback?.forOrder(orderId);
    expect(pending).toMatchObject({ status: "pending", attempts: 1 });
    expect(pending?.lastError?.code).toBe("REGISTRY_UNAVAILABLE");
    expect(retryDelayMs(1)).toBeGreaterThan(60_000);

    // Too early: nothing is due yet.
    await gate.agentFeedback?.process(new Date(Date.now() + 30_000));
    expect(registry.written).toHaveLength(0);

    await gate.agentFeedback?.process(new Date(Date.now() + retryDelayMs(1) + 1000));
    expect(registry.written).toHaveLength(1);
    // A retry asks the registry first, in case the earlier attempt landed.
    expect(registry.lookups).toBe(1);
    expect(gate.agentFeedback?.forOrder(orderId)).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("finds a write that landed without being confirmed, instead of writing a second one", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    registry.landOnFailure = true;
    registry.failNext.push(
      new Stellar8004Error("TRANSACTION_UNCONFIRMED", "sent, not confirmed", "look it up", {
        txHash: FEEDBACK_TX,
      }),
    );
    const gate = makeSite(registry);
    const { orderId } = await buy(gate, cartRequest({ secret: agent.secret(), agentId: 167 }));
    await gate.agentFeedback?.process();
    expect(gate.agentFeedback?.forOrder(orderId)).toMatchObject({
      status: "pending",
      feedbackTxHash: FEEDBACK_TX,
    });
    await gate.agentFeedback?.process(new Date(Date.now() + retryDelayMs(1) + 1000));
    expect(registry.written).toHaveLength(1);
    expect(gate.agentFeedback?.forOrder(orderId)).toMatchObject({
      status: "sent",
      feedbackTxHash: FEEDBACK_TX,
      feedbackIndex: 1,
    });
  });

  it("stops at once when the registry itself refuses the record", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    registry.failNext.push(
      new Stellar8004Error("REGISTRY_REJECTED", "SelfFeedback", "do not retry", {
        contractCode: 1,
        contractError: "SelfFeedback",
      }),
    );
    const gate = makeSite(registry);
    const { orderId } = await buy(gate, cartRequest({ secret: agent.secret(), agentId: 167 }));
    await gate.agentFeedback?.process();
    expect(gate.agentFeedback?.forOrder(orderId)).toMatchObject({ status: "failed", attempts: 1 });
    // A record that will never be written is not just a log line.
    expect(alerts.at(-1)).toMatchObject({
      severity: "warning",
      code: "FEEDBACK_NOT_WRITTEN",
      details: { orderId, agentId: 167, status: "failed" },
    });
    const health = (await (
      await gate.fetch(new Request("https://shop.test/agentpos/health"))
    ).json()) as { agentFeedback: { pending: number; failed: number } };
    expect(health.agentFeedback).toMatchObject({ pending: 0, failed: 1 });
    await gate.agentFeedback?.process(new Date(Date.now() + 24 * 3600_000));
    expect(registry.written).toHaveLength(0);
  });

  it("does not delay or fail the order when the registry is down at settlement", async () => {
    const registry = new FakeRegistry();
    const agent = registeredAgent(registry);
    const gate = makeSite(registry);
    const created = await gate.fetch(cartRequest({ secret: agent.secret(), agentId: 167 }));
    const { cartId } = (await created.json()) as { cartId: string };
    registry.down = true;
    const { paid } = await payLikeAnAgent(
      gate.fetch,
      `https://shop.test/agentpos/checkout?cart=${cartId}`,
      { method: "POST" },
    );
    expect(paid?.status).toBe(200);
    await gate.agentFeedback?.process();
    const order = gate.storage.getOrderByCart(cartId);
    expect(order?.status).toBe("paid");
    expect(gate.agentFeedback?.forOrder(order?.id as string)?.status).toBe("pending");
  });
});

describe("configuration", () => {
  it("refuses registry rules on a store that has the registry off", () => {
    expect(() =>
      parseSiteConfig({
        siteUrl: "https://shop.test",
        displayName: "Test Shop",
        payTo,
        policy: { agentRegistry: { requireRegistered: true } },
      }),
    ).toThrowError(expect.objectContaining({ code: "CONFIG_INVALID" }));
  });
});
