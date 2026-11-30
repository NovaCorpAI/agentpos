/**
 * MCP server (SPEC 02): tools any MCP agent can call. Every error is machine-readable.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  AgentPOSError,
  addressSchema,
  buyerContactSchema,
  cartLineSchema,
  formatUsdc,
  usdc,
} from "@agentpos/core";
import { BuyerService } from "./buyer.js";
import type { BuyerDeps } from "./buyer.js";
import { loadProfileWithWarnings } from "./profile.js";

function ok(payload: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
    structuredContent: payload as Record<string, unknown>,
  };
}

function fail(err: unknown) {
  const body =
    err instanceof AgentPOSError
      ? err.toJSON()
      : { code: "INTERNAL", message: String(err), hint: "Unexpected error", retryable: true };
  return {
    content: [{ type: "text" as const, text: JSON.stringify({ error: body }) }],
    structuredContent: { error: body },
    isError: true,
  };
}

export interface BuyerServerOptions {
  defaultProfile: string;
  /** Overrides for tests; production loads profiles from disk. */
  buyerFactory?: (profileName: string) => BuyerService;
  depsOverrides?: Partial<BuyerDeps>;
}

export function buildBuyerServer(options: BuyerServerOptions): McpServer {
  // The server speaks for ONE profile: the one the human started it with. The profile decides
  // the mandate and the key that signs, so it is never something a tool call can choose.
  const bound = options.defaultProfile;
  let fromFactory: BuyerService | undefined;
  let warned = false;
  const buyer = (name?: string): BuyerService => {
    if (name !== undefined && name !== bound) {
      throw new AgentPOSError("CONFIG_INVALID", `This server is bound to profile '${bound}'`, {
        hint: "The profile is chosen by the human who starts the server (`agentpos-buyer serve --profile <name>`). A tool call cannot change it.",
      });
    }
    if (options.buyerFactory) {
      fromFactory ??= options.buyerFactory(bound);
      return fromFactory;
    }
    // Read from disk on every call: a mandate the human just tightened governs the very next
    // purchase, not the next restart.
    const loaded = loadProfileWithWarnings(bound);
    if (!warned) {
      warned = true;
      // stderr, never stdout: stdout is the MCP transport. The human running the server sees
      // why their profile now refuses everything.
      for (const w of loaded.warnings)
        console.error(`[agentpos-buyer] ${w.code}: ${w.message} ${w.hint}`);
    }
    return new BuyerService({ profile: loaded.profile, ...(options.depsOverrides ?? {}) });
  };

  const server = new McpServer({ name: "agentpos-buyer", version: "0.1.0" });
  const profileArg = {
    profile: z
      .string()
      .optional()
      .describe("Omit it. The server is bound to one profile; any other name is refused."),
  };

  server.registerTool(
    "list_profiles",
    {
      title: "List profiles",
      description: "The profile this server is bound to, with its mandate limits (read-only).",
      inputSchema: {},
    },
    async () => {
      try {
        const profiles = [buyer().profile];
        return ok({
          profiles: profiles.map((p) => ({
            name: p.name,
            network: p.network,
            address: p.address,
            // When set, this account pays and enforces its own caps on chain.
            mandateAccount: p.mandateAccount ?? null,
            mandate: p.mandate,
            sites: p.sites,
            hasShipping: Boolean(p.shipping),
          })),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "search_offers",
    {
      title: "Search offers",
      description:
        "Search agent-buyable stores. Returns items with ids, prices and the site to buy from. Sites default to the profile's list.",
      inputSchema: {
        query: z.string().default(""),
        sites: z.array(z.url()).optional(),
        maxPriceUsdc: z.string().optional(),
        ...profileArg,
      },
    },
    async ({ query, sites, maxPriceUsdc, profile }) => {
      try {
        const offers = await buyer(profile).searchOffers(
          query,
          sites,
          maxPriceUsdc ? usdc(maxPriceUsdc) : undefined,
        );
        return ok({ offers });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "market_call",
    {
      title: "Market call",
      description:
        "Ask EVERY store the buyer trusts for the same thing at once, and get comparable offers back. Use this for 'find me X with these characteristics across my stores': it takes free text plus exact attribute filters (`attributes: { Fondo: 'blanco' }`), price bounds and a quantity, and answers `offers` (normalized, cheapest total first, each marked payable or not with the mandate reason), `stores` (what each store did: ok, timeout, error, unsupported-filters, not-allowed, and how many offers it gave) and `facets` (the attribute values available across stores, to refine the next call). Nothing is bought: use create_cart and buy for that.",
      inputSchema: {
        what: z.string().describe("What the buyer is looking for, in their own words"),
        attributes: z
          .record(z.string(), z.string())
          .optional()
          .describe(
            "Exact attribute filters, ANDed: { Fondo: 'blanco', Passepartout: 'con' }. Names and values are matched ignoring case and accents. Read `facets` to learn which ones a store understands.",
          ),
        maxPriceUsdc: z.string().optional().describe("Decimal USDC ceiling on the UNIT price"),
        minPriceUsdc: z.string().optional().describe("Decimal USDC floor on the UNIT price"),
        physical: z
          .boolean()
          .optional()
          .describe("true for goods shipped to an address, false for digital ones"),
        quantity: z
          .number()
          .int()
          .min(1)
          .max(999)
          .optional()
          .describe("Units wanted; totals are quoted for this quantity"),
        sites: z
          .array(z.url())
          .optional()
          .describe("Extra stores for this call; the mandate still decides which may be asked"),
        ...profileArg,
      },
    },
    async ({
      what,
      attributes,
      maxPriceUsdc,
      minPriceUsdc,
      physical,
      quantity,
      sites,
      profile,
    }) => {
      try {
        return ok(
          await buyer(profile).marketCall({
            what,
            ...(attributes ? { attributes } : {}),
            ...(maxPriceUsdc !== undefined ? { maxPriceUsdc } : {}),
            ...(minPriceUsdc !== undefined ? { minPriceUsdc } : {}),
            ...(physical !== undefined ? { physical } : {}),
            ...(quantity !== undefined ? { quantity } : {}),
            ...(sites ? { sites } : {}),
          }),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_site",
    {
      title: "Get site",
      description: "Capabilities of a store: network, asset, manifest, verification.",
      inputSchema: { url: z.url(), ...profileArg },
    },
    async ({ url, profile }) => {
      try {
        return ok(await buyer(profile).site(url).info());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "create_cart",
    {
      title: "Create cart",
      description:
        "Create a cart at a store and get the quote. Physical goods use the profile's locked shipping address unless the mandate allows otherwise.",
      inputSchema: {
        site: z.url(),
        items: z.array(cartLineSchema).min(1),
        buyer: buyerContactSchema.optional(),
        shipping: addressSchema.optional(),
        ...profileArg,
      },
    },
    async ({ site, items, buyer: contact, shipping, profile }) => {
      try {
        return ok(await buyer(profile).createCart(site, items, contact, shipping));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "buy",
    {
      title: "Buy",
      description:
        "Pay a cart with x402 on Stellar within the human mandate. Returns the receipt (tx hash) and the order in the merchant platform. Never pays outside the mandate; CONFIRMATION_REQUIRED means a human must run `agentpos-buyer approve <cartId>` first. PAYMENT_DECLINED means the store's facilitator refused it (nothing charged): do not retry or switch networks; tell the human.",
      inputSchema: { site: z.url(), cartId: z.string(), ...profileArg },
    },
    async ({ site, cartId, profile }) => {
      try {
        const result = await buyer(profile).buy(site, cartId);
        return ok({
          orderId: result.orderId,
          txHash: result.receipt.txHash,
          network: result.receipt.network,
          amount:
            result.receipt.amount !== undefined ? formatUsdc(result.receipt.amount) : undefined,
          explorer: `https://stellar.expert/explorer/${result.receipt.network === "stellar:pubnet" ? "public" : "testnet"}/tx/${result.receipt.txHash}`,
          order: result.order,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_order",
    {
      title: "Get order",
      description: "Order status at the store (paid, platform order id, connector errors).",
      inputSchema: { site: z.url(), orderId: z.string(), ...profileArg },
    },
    async ({ site, orderId, profile }) => {
      try {
        return ok(await buyer(profile).site(site).order(orderId));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_mandate_account",
    {
      title: "Mandate account",
      description:
        "When the profile pays from a mandate account: the limits the network enforces on it right now (cap per payment, cap per period and what is already spent, allowed sellers, when the session ends, balance). Amounts are in the token's smallest unit (7 decimals). Read-only. Check it before proposing a purchase: a payment outside these limits is refused by the account.",
      inputSchema: { ...profileArg },
    },
    async ({ profile }) => {
      try {
        const status = await buyer(profile).mandateAccountStatus();
        if (!status) return ok({ linked: false });
        // JSON has no bigint: amounts go out as strings, exact.
        return ok(
          JSON.parse(
            JSON.stringify({ linked: true, ...status }, (_key, value: unknown) =>
              typeof value === "bigint" ? value.toString() : value,
            ),
          ) as Record<string, unknown>,
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.registerTool(
    "get_spending_log",
    {
      title: "Spending log",
      description: "Append-only record of every payment made with this profile.",
      inputSchema: { since: z.string().optional().describe("ISO date"), ...profileArg },
    },
    async ({ since, profile }) => {
      try {
        const entries = buyer(profile).spendingEntries(since ? new Date(since) : undefined);
        return ok({
          entries,
          total: formatUsdc(entries.reduce((acc, e) => acc + BigInt(e.amountMinor), 0n) as never),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  return server;
}
