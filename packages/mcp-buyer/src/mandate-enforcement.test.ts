/**
 * The mandate under failure. The period limit must hold when the store misbehaves after it was
 * paid, when two purchases run at once, and when a tool call tries to pick another profile; and
 * a human's approval must be for the purchase they saw.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { x402Client, x402HTTPClient } from "@x402/core/client";
import type { FacilitatorClient } from "@x402/core/server";
import type { PaymentPayload } from "@x402/core/types";
import { resolveConfig, usdc } from "@agentpos/core";
import type { CatalogItem, OrderConnector } from "@agentpos/core";
import { createAgentPOSApp, parseSiteConfig, SiteStorage } from "@agentpos/site";
import { BuyerService } from "./buyer.js";
import type { PayFetchFactory } from "./buyer.js";
import { mandateSchema } from "./mandate.js";
import { approve, getApproval, loadProfileWithWarnings, profilesDir } from "./profile.js";
import type { Profile } from "./profile.js";
import { buildBuyerServer } from "./server.js";
import { SpendingLog } from "./spending.js";

const core = resolveConfig({ network: "testnet" });
const SITE = "https://shop.test";
const item = (id: string, price: string): CatalogItem => ({
  id,
  externalId: id,
  type: "product",
  title: id,
  descriptionAgent: id,
  url: `${SITE}/${id}`,
  attributes: {},
  priceUsdc: usdc(price),
  stockMode: "untracked",
  physical: false,
  status: "published",
  sourceEvidence: [],
});

describe("the mandate under failure", () => {
  let home: string;
  let created: number;
  let settled: number;
  let site: ReturnType<typeof createAgentPOSApp>;
  let spending: SpendingLog;
  /** What the store does with a signed checkout, after it has really settled it. */
  let afterSettle: (response: Response) => Response;
  /** What the store answers to the first, unsigned checkout request. */
  let beforePayment: ((response: Response) => Response) | undefined;

  const fetchImpl: typeof fetch = async (input, init) => {
    const request = new Request(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
      init,
    );
    const signed = request.headers.has("payment-signature");
    const checkout = new URL(request.url).pathname.endsWith("/checkout");
    const response = await site.fetch(request);
    if (checkout && signed) return afterSettle(response);
    if (checkout && beforePayment) return beforePayment(response);
    return response;
  };

  // A fake x402 client that sends through the fetch the buyer hands it, as the real one does.
  const payFetchFactory: PayFetchFactory =
    (_core, _signer, _limits, _extensions, send = fetchImpl) =>
    async (input, init) => {
      const url = String(input);
      const first = await send(url, init);
      if (first.status !== 402) return first;
      const client = new x402HTTPClient(new x402Client());
      const required = client.getPaymentRequiredResponse(
        (name) => first.headers.get(name),
        await first
          .clone()
          .json()
          .catch(() => undefined),
      );
      const payload = {
        x402Version: 2,
        accepted: required.accepts[0],
        payload: { transaction: "stub" },
      } as PaymentPayload;
      return send(url, {
        ...init,
        headers: {
          ...(init?.headers as Record<string, string>),
          ...client.encodePaymentSignatureHeader(payload),
        },
      });
    };

  const profileOf = (mandate: Record<string, unknown> = {}): Profile => ({
    name: "test",
    network: "testnet",
    keyFile: "unused",
    address: Keypair.random().publicKey(),
    mandate: mandateSchema.parse({ maxPerTx: "10", maxTotal: "15", ...mandate }),
    sites: [SITE],
    createdAt: new Date().toISOString(),
  });

  const buyerOf = (profile: Profile): BuyerService =>
    new BuyerService({
      profile,
      fetchImpl,
      payFetchFactory,
      spendingLog: spending,
      core,
      signer: {
        kind: "local-keypair",
        network: "testnet",
        address: profile.address,
        signAuthEntry: async () => ({ signedAuthEntry: "", signerAddress: profile.address }),
      } as never,
    });

  const start = (period: Date = new Date(0)): bigint => spending.totalSince(period);

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "agentpos-mandate-"));
    process.env.AGENTPOS_HOME = home;
    created = 0;
    settled = 0;
    afterSettle = (response) => response;
    beforePayment = undefined;
    const connector: OrderConnector = {
      platform: "generic",
      getAvailability: async (lines) => lines.map((l) => ({ itemId: l.itemId, available: true })),
      createOrder: async () => ({ externalOrderId: `woo-${++created}` }),
    };
    const facilitator = {
      verify: async () => ({ isValid: true, payer: "GPAYER" }),
      settle: async (_payload: unknown, requirements: { network: string; amount: string }) => {
        settled += 1;
        return {
          success: true,
          transaction: `tx_${settled}`,
          network: requirements.network,
          payer: "GPAYER",
          amount: requirements.amount,
        };
      },
      getSupported: async () => ({
        kinds: [{ x402Version: 2, scheme: "exact", network: "stellar:testnet" }],
        extensions: [],
        signers: {},
      }),
    } as unknown as FacilitatorClient;
    const storage = new SiteStorage(":memory:");
    storage.upsertItem(item("ebook", "2"));
    storage.upsertItem(item("course", "9"));
    site = createAgentPOSApp({
      site: parseSiteConfig({
        siteUrl: SITE,
        displayName: "Test Shop",
        payTo: Keypair.random().publicKey(),
        platform: "generic",
      }),
      core,
      connector,
      storage,
      facilitator,
    });
    spending = new SpendingLog(join(home, "spending.jsonl"));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
    delete process.env.AGENTPOS_HOME;
  });

  const cartOf = async (buyer: BuyerService, itemId: string): Promise<string> =>
    (await buyer.createCart(SITE, [{ itemId, quantity: 1 }])).cartId;

  describe("the period limit", () => {
    it("keeps counting a payment the store took and then failed to confirm", async () => {
      const buyer = buyerOf(profileOf());
      // The store settles the payment and then answers with an error.
      afterSettle = () => Response.json({ error: { message: "boom" } }, { status: 500 });
      const attempt = buyer.buy(SITE, await cartOf(buyer, "ebook"));
      await expect(attempt).rejects.toMatchObject({ details: { unresolved: true } });
      expect(settled).toBe(1);
      expect(start()).toBe(usdc("2"));
      const [pending] = spending.unresolved();
      expect(pending?.state).toBe("unresolved");

      // The store behaves again. The unconfirmed 2 still counts: 2 + 6 x 2 = 14, and the next
      // one would make 16, over the limit of 15.
      afterSettle = (response) => response;
      for (let n = 0; n < 6; n += 1) await buyer.buy(SITE, await cartOf(buyer, "ebook"));
      await expect(buyer.buy(SITE, await cartOf(buyer, "ebook"))).rejects.toMatchObject({
        code: "MANDATE_EXCEEDED",
      });

      // A person checks the wallet and rules it out: the amount stops counting.
      spending.release(pending?.reservationId as string, "checked");
      await expect(buyer.buy(SITE, await cartOf(buyer, "ebook"))).resolves.toMatchObject({
        site: SITE,
      });
    });

    it("keeps counting a payment whose confirmation came back without a receipt", async () => {
      const buyer = buyerOf(profileOf());
      afterSettle = (response) => {
        const headers = new Headers(response.headers);
        headers.delete("payment-response");
        return new Response(response.body, { status: response.status, headers });
      };
      await expect(buyer.buy(SITE, await cartOf(buyer, "ebook"))).rejects.toMatchObject({
        details: { unresolved: true },
      });
      expect(start()).toBe(usdc("2"));
    });

    it("stops counting a purchase that failed before anything was signed", async () => {
      const buyer = buyerOf(profileOf());
      beforePayment = () =>
        Response.json(
          { error: { code: "RATE_LIMITED", message: "slow down", retryable: true } },
          { status: 429 },
        );
      await expect(buyer.buy(SITE, await cartOf(buyer, "ebook"))).rejects.toMatchObject({
        code: "RATE_LIMITED",
      });
      expect(settled).toBe(0);
      expect(start()).toBe(0n);
      expect(spending.unresolved()).toEqual([]);
    });

    it("lets only one of two simultaneous purchases through when both would not fit", async () => {
      const buyer = buyerOf(profileOf());
      const [first, second] = [await cartOf(buyer, "course"), await cartOf(buyer, "course")];
      const results = await Promise.allSettled([buyer.buy(SITE, first), buyer.buy(SITE, second)]);
      expect(results.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
      const refused = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
      expect(refused.reason).toMatchObject({ code: "MANDATE_EXCEEDED" });
      expect(settled).toBe(1);
      expect(start()).toBe(usdc("9"));
    });

    it("still counts payments written by earlier versions of the log", () => {
      spending.append({
        ts: new Date().toISOString(),
        profile: "test",
        site: SITE,
        cartId: "cart_old",
        orderId: "ord_old",
        txHash: "tx_old",
        network: "stellar:testnet",
        asset: "USDC",
        amountMinor: usdc("4").toString(),
        summary: "1 x old",
      });
      expect(start()).toBe(usdc("4"));
      expect(spending.entries()[0]?.state).toBeUndefined();
    });

    it("clears a lock left behind by a process that died", () => {
      const lock = join(home, "spending.jsonl.lock");
      writeFileSync(lock, "");
      const old = new Date(Date.now() - 60_000);
      utimesSync(lock, old, old);
      const id = spending.reserve(
        { profile: "test", site: SITE, cartId: "c", amountMinor: "1", summary: "s" },
        () => undefined,
      );
      expect(id).toMatch(/^rsv_/);
      expect(existsSync(lock)).toBe(false);
    });
  });

  describe("a human approval", () => {
    const approvalsOf = (): string => join(profilesDir(), "test.approvals");

    it("does not cover the same cart at another total", async () => {
      const buyer = buyerOf(profileOf({ requireConfirmAboveUsdc: "5" }));
      const cartId = await cartOf(buyer, "course"); // 9 > 5
      // What a person approved earlier: this cart id, at 3.
      mkdirSync(approvalsOf(), { recursive: true });
      writeFileSync(
        join(approvalsOf(), `${cartId}.json`),
        JSON.stringify({
          cartId,
          site: SITE,
          amount: "3",
          summary: "1 x something cheaper",
          requestedAt: new Date().toISOString(),
          approvedAt: new Date().toISOString(),
        }),
      );
      await expect(buyer.buy(SITE, cartId)).rejects.toMatchObject({
        code: "CONFIRMATION_REQUIRED",
      });
      expect(settled).toBe(0);
      // What waits for the person now is the real total, not approved.
      expect(getApproval("test", cartId)).toMatchObject({ amount: "9" });
      expect(getApproval("test", cartId)?.approvedAt).toBeUndefined();

      approve("test", cartId);
      await expect(buyer.buy(SITE, cartId)).resolves.toMatchObject({ cartId });
    });

    it("does not cover the same cart id at another site", async () => {
      const buyer = buyerOf(profileOf({ requireConfirmAboveUsdc: "5" }));
      const cartId = await cartOf(buyer, "course");
      mkdirSync(approvalsOf(), { recursive: true });
      writeFileSync(
        join(approvalsOf(), `${cartId}.json`),
        JSON.stringify({
          cartId,
          site: "https://another.test",
          amount: "9",
          summary: "1 x course",
          requestedAt: new Date().toISOString(),
          approvedAt: new Date().toISOString(),
        }),
      );
      await expect(buyer.buy(SITE, cartId)).rejects.toMatchObject({
        code: "CONFIRMATION_REQUIRED",
      });
      expect(settled).toBe(0);
    });
  });

  describe("names that reach the file system", () => {
    it("refuses a cart id that is a path, before reading or deleting anything", async () => {
      const buyer = buyerOf(profileOf());
      await expect(buyer.buy(SITE, "../test")).rejects.toMatchObject({ code: "CART_NOT_FOUND" });
      expect(() => getApproval("test", "../../secrets")).toThrowError(
        expect.objectContaining({ code: "CART_NOT_FOUND" }),
      );
    });

    it("refuses a profile name that is a path", () => {
      expect(() => loadProfileWithWarnings("../../etc/passwd")).toThrowError(
        expect.objectContaining({ code: "CONFIG_INVALID" }),
      );
    });
  });

  describe("the MCP server", () => {
    async function call(name: string, args: Record<string, unknown>) {
      const { WebStandardStreamableHTTPServerTransport } =
        await import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js");
      const shared = buyerOf(profileOf());
      const post = async (method: string, params: unknown, id: number) => {
        const server = buildBuyerServer({ defaultProfile: "test", buyerFactory: () => shared });
        const transport = new WebStandardStreamableHTTPServerTransport({
          enableJsonResponse: true,
        });
        await server.connect(transport);
        const response = await transport.handleRequest(
          new Request("http://buyer/mcp", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          }),
        );
        const body = (await response.json()) as {
          result: { structuredContent: Record<string, unknown>; isError?: boolean };
        };
        await server.close();
        return body.result;
      };
      await post(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
        1,
      );
      return post("tools/call", { name, arguments: args }, 2);
    }

    it("refuses a tool call that names another profile", async () => {
      const result = await call("get_spending_log", { profile: "work" });
      expect(result.isError).toBe(true);
      expect(result.structuredContent.error).toMatchObject({ code: "CONFIG_INVALID" });
      const own = await call("get_spending_log", { profile: "test" });
      expect(own.isError).toBeUndefined();
    });

    it("lists only the profile it is bound to", async () => {
      const result = await call("list_profiles", {});
      const profiles = result.structuredContent.profiles as Array<{ name: string }>;
      expect(profiles.map((p) => p.name)).toEqual(["test"]);
    });
  });

  it("reads a mandate the human just tightened on the next call, without a restart", async () => {
    const dir = profilesDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "test.json");
    const stored = profileOf();
    writeFileSync(file, JSON.stringify(stored));
    const { WebStandardStreamableHTTPServerTransport } =
      await import("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js");
    // One server for the whole test, as in a long-running session; one transport per request.
    const server = buildBuyerServer({ defaultProfile: "test" });
    const post = async (method: string, params: unknown, id: number): Promise<Response> => {
      const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
      await server.connect(transport);
      const response = await transport.handleRequest(
        new Request("http://buyer/mcp", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        }),
      );
      await server.close();
      return response;
    };
    const limits = async (id: number): Promise<string> => {
      await post(
        "initialize",
        {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "t", version: "1" },
        },
        id,
      );
      const response = await post("tools/call", { name: "list_profiles", arguments: {} }, id + 1);
      const body = (await response.json()) as {
        result: { structuredContent: { profiles: Array<{ mandate: { maxTotal: string } }> } };
      };
      return body.result.structuredContent.profiles[0]?.mandate.maxTotal as string;
    };
    expect(await limits(1)).toBe("15");
    const tightened = JSON.parse(readFileSync(file, "utf8")) as Profile;
    tightened.mandate.maxTotal = "4";
    writeFileSync(file, JSON.stringify(tightened));
    expect(await limits(3)).toBe("4");
  });
});
