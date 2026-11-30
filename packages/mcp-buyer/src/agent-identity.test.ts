/**
 * The buyer's public identity: a profile with a Stellar 8004 entry signs its cart requests
 * and names its id, so a store that only sells to registered agents sells to it. And the
 * profile it publishes says how it buys, never who it buys for.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { generateAndStoreKeypair, resolveConfig, usdc } from "@agentpos/core";
import type { CatalogItem, OrderConnector } from "@agentpos/core";
import { createAgentPOSApp, parseSiteConfig, SiteStorage } from "@agentpos/site";
import type { AgentRegistry } from "@agentpos/site";
import { BuyerService } from "./buyer.js";
import { mandateSchema } from "./mandate.js";
import type { Profile } from "./profile.js";
import { SpendingLog } from "./spending.js";

const AGENT_ID = 167;
const PASSPHRASE = "correct horse battery staple";
const core = resolveConfig({ network: "testnet" });

const ebook: CatalogItem = {
  id: "ebook",
  externalId: "2",
  type: "product",
  title: "E-book",
  descriptionAgent: "PDF",
  url: "https://shop.test/ebook",
  attributes: {},
  priceUsdc: usdc("2"),
  stockMode: "untracked",
  physical: false,
  status: "published",
  sourceEvidence: [],
};

const connector: OrderConnector = {
  platform: "generic",
  getAvailability: async (lines) => lines.map((l) => ({ itemId: l.itemId, available: true })),
  createOrder: async () => ({ externalOrderId: "woo-1" }),
};

describe("a buyer with a registry entry", () => {
  let home: string;
  let address: string;
  let site: ReturnType<typeof createAgentPOSApp>;

  const fetchImpl: typeof fetch = (input, init) =>
    site.fetch(
      new Request(
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        init,
      ),
    );

  const profileOf = (extra: Partial<Profile> = {}): Profile => ({
    name: "identity-test",
    network: "testnet",
    keyFile: "identity-test",
    address,
    mandate: mandateSchema.parse({ maxPerTx: "10", maxTotal: "50", allowedSellers: ["shop.test"] }),
    buyer: { email: "ada@example.com", name: "Ada Lovelace" },
    shipping: {
      name: "Ada Lovelace",
      line1: "12 Analytical St",
      city: "London",
      postalCode: "N1",
      country: "GB",
    },
    sites: ["https://shop.test"],
    createdAt: new Date().toISOString(),
    ...extra,
  });

  const buyerOf = (profile: Profile, passphrase: string | undefined = PASSPHRASE): BuyerService =>
    new BuyerService({
      profile,
      core,
      fetchImpl,
      spendingLog: new SpendingLog(join(home, "spending.jsonl")),
      ...(passphrase ? { passphrase } : {}),
    });

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agentpos-identity-"));
    process.env.AGENTPOS_HOME = home;
    delete process.env.AGENTPOS_BUYER_PASSPHRASE;
    address = generateAndStoreKeypair("identity-test", PASSPHRASE).publicKey;

    // The registry knows one agent, owned by this profile's key.
    const registry: AgentRegistry = {
      network: "stellar:testnet",
      getAgent: async (agentId) =>
        agentId === AGENT_ID
          ? { agentId, owner: address, wallet: undefined, uri: undefined }
          : undefined,
      controls: async (who, agentId) => agentId === AGENT_ID && who === address,
      summary: async () => ({ count: 0, value: "0", decimals: 0, reviewers: [] }),
      findFeedback: async () => undefined,
      giveFeedback: async () => ({ txHash: "00".repeat(32), feedbackIndex: 1 }),
    };
    const storage = new SiteStorage(":memory:");
    storage.upsertItem(ebook);
    site = createAgentPOSApp({
      site: parseSiteConfig({
        siteUrl: "https://shop.test",
        displayName: "Test Shop",
        payTo: Keypair.random().publicKey(),
        platform: "generic",
        stellar8004: { enabled: true },
        policy: { agentRegistry: { requireRegistered: true } },
      }),
      core,
      storage,
      connector,
      agentRegistry: registry,
      receiptSecret: Keypair.random().secret(),
    });
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    delete process.env.AGENTPOS_HOME;
  });

  const line = [{ itemId: "ebook", quantity: 1 }];
  const entry = { network: "stellar:testnet", agentId: AGENT_ID };

  it("is quoted by a store that only sells to registered agents", async () => {
    const cart = await buyerOf(profileOf({ agentRegistry: entry })).createCart(
      "https://shop.test",
      line,
    );
    expect(site.checkout.getCart(cart.cartId).agent).toMatchObject({
      authenticated: true,
      agentKey: address,
      registry: { agentId: AGENT_ID, owner: address },
    });
  });

  it("is refused by that store when the profile has no entry", async () => {
    await expect(buyerOf(profileOf()).createCart("https://shop.test", line)).rejects.toMatchObject({
      code: "POLICY_AGENT_NOT_REGISTERED",
    });
  });

  it("is refused when it names an agent its key does not own", async () => {
    const other = { network: "stellar:testnet", agentId: AGENT_ID + 1 };
    await expect(
      buyerOf(profileOf({ agentRegistry: other })).createCart("https://shop.test", line),
    ).rejects.toMatchObject({ code: "AGENT_REGISTRY_MISMATCH" });
  });

  it("does not send an entry from another network", async () => {
    const mainnet = { network: "stellar:pubnet", agentId: AGENT_ID };
    await expect(
      buyerOf(profileOf({ agentRegistry: mainnet })).createCart("https://shop.test", line),
    ).rejects.toMatchObject({ code: "POLICY_AGENT_NOT_REGISTERED" });
  });

  it("goes out anonymous while the wallet is locked, and the store's policy decides", async () => {
    await expect(
      buyerOf(profileOf({ agentRegistry: entry }), "").createCart("https://shop.test", line),
    ).rejects.toMatchObject({ code: "POLICY_AGENT_NOT_REGISTERED" });
  });

  it("publishes how it buys, and nothing about the person it buys for", async () => {
    const profile = await buyerOf(profileOf()).agentProfile();
    expect(profile.agentpos?.mandate).toEqual({
      enforcedBy: "software",
      network: "stellar:testnet",
      asset: "USDC",
      maxPerPayment: "10",
      maxPerPeriod: "50",
      period: "day",
      sellers: "allowlist",
    });
    const published = JSON.stringify(profile);
    for (const personal of [
      "Ada",
      "Lovelace",
      "ada@example.com",
      "Analytical",
      "London",
      "shop.test",
    ]) {
      expect(published).not.toContain(personal);
    }
  });
});
