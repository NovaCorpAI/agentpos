/**
 * A price list the merchant approved confirms exactly the items it names, at exactly its prices
 * (guardrail 5). And a store on Impulsa is built from configuration alone, so the CLI serves it.
 */
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { AgentPOSError, usdc } from "@agentpos/core";
import type { CatalogItemDraft } from "@agentpos/core";
import { ImpulsaConnector } from "@agentpos/connectors";
import { CatalogService, confirmFromPrices } from "./catalog.js";
import { parseSiteConfig } from "./config.js";
import { buildConnector } from "./index.js";
import { SiteStorage } from "./storage.js";

function draft(id: string, externalId: string, sku?: string): CatalogItemDraft {
  return {
    id,
    externalId,
    type: "product",
    title: `Item ${id}`,
    descriptionAgent: "A thing.",
    url: `https://shop.test/${id}`,
    attributes: sku ? { sku } : {},
    priceSrc: { amount: "9900", currency: "CLP" },
    stockMode: "untracked",
    physical: true,
    sourceEvidence: [{ source: "connector:generic", locator: `product/${externalId}` }],
    confidence: 0.95,
  };
}

function setup(drafts: CatalogItemDraft[]) {
  const storage = new SiteStorage(":memory:");
  storage.replaceDrafts(drafts);
  return { storage, catalog: new CatalogService(storage) };
}

describe("confirmFromPrices", () => {
  it("confirms by id, product id or SKU, and leaves the rest as drafts", () => {
    const drafts = [draft("mug", "p-1", "TZ-01"), draft("plate", "p-2"), draft("bowl", "p-3")];
    const { storage, catalog } = setup(drafts);
    const result = confirmFromPrices(catalog, drafts, { "TZ-01": "10.5", "p-2": 4, nope: "1" });
    expect(result.confirmed).toHaveLength(2);
    expect(result.unknown).toEqual(["nope"]);
    const confirmed = storage.listItems("confirmed");
    expect(confirmed.map((i) => i.id).sort()).toEqual(["mug", "plate"]);
    expect(confirmed.find((i) => i.id === "mug")?.priceUsdc).toBe(usdc("10.5"));
    expect(storage.listDrafts().map((d) => d.id)).toEqual(["bowl"]);
    // Nothing is published by confirming.
    expect(storage.listItems("published")).toHaveLength(0);
  });

  it("does not guess when a key matches two drafts", () => {
    const drafts = [draft("a", "p-1", "SAME"), draft("b", "p-2", "SAME")];
    const { storage, catalog } = setup(drafts);
    expect(confirmFromPrices(catalog, drafts, { SAME: "1" }).unknown).toEqual(["SAME"]);
    expect(storage.listItems("confirmed")).toHaveLength(0);
  });

  it("refuses a file that is not a price list, and a price that is not a number", () => {
    const drafts = [draft("a", "p-1")];
    const { catalog } = setup(drafts);
    expect(() => confirmFromPrices(catalog, drafts, ["a"])).toThrowError(AgentPOSError);
    expect(() => confirmFromPrices(catalog, drafts, { a: null })).toThrowError(AgentPOSError);
    expect(() => confirmFromPrices(catalog, drafts, { a: "0.0001" })).toThrowError(AgentPOSError);
  });
});

describe("platform: impulsa", () => {
  const base = {
    siteUrl: "https://tienda.example",
    displayName: "Taller Sur",
    payTo: Keypair.random().publicKey(),
    platform: "impulsa",
  };
  const noSecrets = {
    wooConsumerKey: undefined,
    wooConsumerSecret: undefined,
    alertWebhookUrl: undefined,
    approvalSecret: undefined,
    approvalWebhookSecret: undefined,
    receiptSecret: undefined,
    twilioAccountSid: undefined,
    twilioAuthToken: undefined,
    transbankCommerceCode: undefined,
    transbankApiKey: undefined,
    merchantApiToken: undefined,
  };

  it("needs the store's slug", () => {
    expect(() => parseSiteConfig(base)).toThrowError(AgentPOSError);
    expect(() => parseSiteConfig({ ...base, impulsa: { slug: "Bad Slug" } })).toThrowError(
      AgentPOSError,
    );
  });

  it("builds the Impulsa connector from configuration, with or without the secret", () => {
    const site = parseSiteConfig({ ...base, impulsa: { slug: "taller-sur" } });
    expect(site.impulsa?.baseUrl).toBe("https://impulsaapp.cl");
    expect(buildConnector(site, noSecrets)).toBeInstanceOf(ImpulsaConnector);
    expect(
      buildConnector(site, { ...noSecrets, impulsaBridgeSecret: "s".repeat(32) }),
    ).toBeInstanceOf(ImpulsaConnector);
  });
});
