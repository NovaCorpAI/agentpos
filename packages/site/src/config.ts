/**
 * Site configuration: `agentpos.config.json` in the site's working directory + env vars for
 * secrets (facilitator key, connector credentials). Never persisted anywhere else.
 */
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { AgentPOSError, assertNoSecretsInConfig, configFromEnv } from "@agentpos/core";
import { OPEN_POLICY, merchantPolicySchema } from "@agentpos/policy";
import { IDENTITY_MODES } from "@agentpos/identity";
import type { CoreConfig } from "@agentpos/core";

export const SITE_CONFIG_FILE = "agentpos.config.json";

const stellarAddress = z
  .string()
  .regex(/^[GC][A-Z2-7]{55}$/, "Stellar address must be a G... or C... key");

export const siteConfigSchema = z.object({
  /** Public URL of the merchant's site, e.g. https://shop.example */
  siteUrl: z.url(),
  displayName: z.string().min(1),
  /** Stellar address that receives payments (the merchant's own wallet). */
  payTo: stellarAddress,
  platform: z.enum(["woocommerce", "impulsa", "generic", "none"]).default("none"),
  woocommerce: z
    .object({
      baseUrl: z.url(),
      /** Local demo stores only. */
      allowInsecureHttp: z.boolean().default(false),
    })
    .optional(),
  /** A store on Impulsa (impulsaapp.cl): catalog and orders go through the platform's API. */
  impulsa: z
    .object({
      baseUrl: z.url().default("https://impulsaapp.cl"),
      /** The store's slug, as in its public URL. */
      slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,80}$/),
    })
    .optional(),
  /**
   * Ordered facilitator list (operational continuity): the first entry is the primary, the
   * rest are fallbacks tried in order when the primary is unhealthy. When present it wins over
   * the env shape (AGENTPOS_FACILITATOR_URL/_API_KEY as primary plus
   * AGENTPOS_FACILITATOR_FALLBACK_URL/_API_KEY). Prefer keeping apiKey in env; this field
   * exists for merchants who manage one config file per deployment.
   */
  facilitators: z
    .array(z.object({ url: z.url(), apiKey: z.string().min(1).optional() }))
    .min(1)
    .max(4)
    .optional(),
  /** Path prefix for AgentPOS routes on the site. */
  basePath: z
    .string()
    .regex(/^\/[a-z0-9-]+$/)
    .default("/agentpos"),
  cartTtlMinutes: z.number().int().min(1).max(120).default(15),
  /** Directory (relative to cwd) for the SQLite database and drafts. */
  dataDir: z.string().default(".agentpos"),
  policies: z
    .object({
      shipping: z.string().optional(),
      cancellation: z.string().optional(),
      returns: z.string().optional(),
      contact: z.string().optional(),
    })
    .optional(),
  locale: z.enum(["en", "es"]).default("en"),
  /**
   * ISO 4217 currency the store sells in (source prices). Card rails quote and settle in it.
   * Omitted means: no fiat quote, x402 only.
   */
  fiatCurrency: z
    .string()
    .length(3)
    .transform((s) => s.toUpperCase())
    .optional(),
  /**
   * Transbank card rail (Chile). Credentials are the MERCHANT's, from TRANSBANK_COMMERCE_CODE and
   * TRANSBANK_API_KEY; this block only says which environment and, for repeat purchases without
   * the buyer present, which Oneclick Mall codes. Absent means the store takes no cards.
   */
  transbank: z
    .object({
      environment: z.enum(["integration", "production"]).default("integration"),
      oneclick: z
        .object({ mallCode: z.string().min(1), childCommerceCode: z.string().min(1) })
        .optional(),
      /** Largest charge in whole pesos the store accepts by card. */
      maxAmountClp: z.string().regex(/^\d+$/).optional(),
    })
    .optional(),
  /** Merchant policy over agentic sales (M1). Omitted means: sell everything, no limits. */
  policy: merchantPolicySchema.default(OPEN_POLICY),
  /**
   * Know Your Agent (M3). `open`: anyone buys. `identified`: identity optional but verified and
   * recorded when sent. `verified-only`: only agents with a valid owner attestation.
   */
  identity: z
    .object({
      mode: z.enum(IDENTITY_MODES).default("open"),
      /** Register an agent the first time it presents a valid attestation. */
      autoRegister: z.boolean().default(true),
    })
    .default({ mode: "open", autoRegister: true }),
  /** Human approval queue (M2) for orders the policy flags. */
  approvals: z
    .object({
      /** When false, flagged orders are simply refused instead of queued. */
      enabled: z.boolean().default(true),
      /** Minutes the merchant has to decide. Silence rejects; it never approves. */
      ttlMinutes: z.number().int().min(1).max(1440).default(30),
      /** Signed POST with the approval details (secret in AGENTPOS_APPROVAL_WEBHOOK_SECRET). */
      webhookUrl: z.url().optional(),
      /** WhatsApp via Twilio (credentials in AGENTPOS_TWILIO_*). */
      whatsapp: z.object({ from: z.string().min(1), to: z.string().min(1) }).optional(),
    })
    .default({ enabled: true, ttlMinutes: 30 }),
  /**
   * Signed audit chain (M4). On by default: a store that keeps no evidence of its own sales has
   * nothing to show when one is disputed.
   */
  receipts: z
    .object({
      enabled: z.boolean().default(true),
      /** Serve each order's receipt at /agentpos/orders/:id/receipt so the buyer can keep it. */
      publicOrderReceipts: z.boolean().default(true),
    })
    .default({ enabled: true, publicOrderReceipts: true }),
  /**
   * Agent identity and reputation on Stellar 8004. Off by default. When on, an agent that names
   * its registry id is checked on the network before the store quotes, the policy's
   * `agentRegistry` rules apply, and each settled order leaves feedback for the agent, signed
   * with the store's receipt key (which then needs a little XLM for network fees).
   */
  stellar8004: z
    .object({
      enabled: z.boolean().default(false),
      /** Write feedback after each settled order. Turn off to only read the registry. */
      feedback: z.boolean().default(true),
    })
    .default({ enabled: false, feedback: true }),
  /**
   * Watches the wallet in `payTo` on the store's own network and reports money that arrived
   * with no order behind it (a payment that settled while the store was down). Read-only. On
   * by default; turn it off for a wallet that also receives payments unrelated to the store.
   */
  reconcile: z.object({ ownNetwork: z.boolean().default(true) }).default({ ownNetwork: true }),
  /** G1: per-minute limits. Agents burst, so allow a small burst on top of the sustained rate. */
  rateLimit: z
    .object({
      cartPerMinutePerIp: z.number().int().min(1).default(60),
      checkoutPerMinutePerIp: z.number().int().min(1).default(60),
      checkoutAttemptsPerCart: z.number().int().min(1).default(10),
      /** Merchant API reads (per IP). The Cloud polls; 120/min covers a tight sync loop. */
      merchantApiPerMinute: z.number().int().min(1).default(120),
      burst: z.number().int().min(0).default(20),
      /**
       * How many proxies you run in front of the sidecar. The caller's address is read from
       * `X-Forwarded-For` counting that many entries from the right. 1 for one reverse proxy
       * (the usual setup), 2 with a CDN in front of it, 0 when the sidecar is reached directly.
       */
      proxyHops: z.number().int().min(0).max(5).default(1),
    })
    .default({
      cartPerMinutePerIp: 60,
      checkoutPerMinutePerIp: 60,
      checkoutAttemptsPerCart: 10,
      merchantApiPerMinute: 120,
      burst: 20,
      proxyHops: 1,
    }),
});

export type SiteConfigInput = z.input<typeof siteConfigSchema>;
export type SiteConfig = z.output<typeof siteConfigSchema>;

export interface SiteSecrets {
  wooConsumerKey: string | undefined;
  wooConsumerSecret: string | undefined;
  /** Shared secret of Impulsa's endpoint that records a paid sale (platform: impulsa). */
  impulsaBridgeSecret?: string | undefined;
  /** Optional URL that receives critical alerts as JSON POSTs (G1 operations). */
  alertWebhookUrl: string | undefined;
  /** Shared secret the merchant signs approvals with (M2). Without it, resolutions are refused. */
  approvalSecret: string | undefined;
  approvalWebhookSecret: string | undefined;
  /** Optional: the store's receipt signing key. Generated in the data dir when unset. */
  receiptSecret: string | undefined;
  twilioAccountSid: string | undefined;
  twilioAuthToken: string | undefined;
  /** The merchant's own Transbank credentials (never ours). Both required to mount the rail. */
  transbankCommerceCode: string | undefined;
  transbankApiKey: string | undefined;
  /**
   * The STORE OWNER's bearer token for the read-only merchant API (`{base}/api/merchant/*`),
   * the surface AgentPOS Cloud reads. Min 24 chars. Unset means the routes are not mounted.
   */
  merchantApiToken: string | undefined;
}

export function parseSiteConfig(input: unknown): SiteConfig {
  // Zero custody at startup (G1): refuse any configuration that carries a secret seed.
  assertNoSecretsInConfig(input, SITE_CONFIG_FILE);
  const parsed = siteConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new AgentPOSError("CONFIG_INVALID", `Invalid ${SITE_CONFIG_FILE}`, {
      hint: "Run `npx agentpos init` again or fix the fields listed in details.",
      details: { issues: parsed.error.issues },
    });
  }
  if (parsed.data.platform === "woocommerce" && !parsed.data.woocommerce) {
    throw new AgentPOSError(
      "CONFIG_INVALID",
      "platform is woocommerce but woocommerce.baseUrl is missing",
      {
        hint: `Add "woocommerce": { "baseUrl": "https://your-store" } to ${SITE_CONFIG_FILE}.`,
      },
    );
  }
  if (parsed.data.platform === "impulsa" && !parsed.data.impulsa) {
    throw new AgentPOSError("CONFIG_INVALID", "platform is impulsa but impulsa.slug is missing", {
      hint: `Add "impulsa": { "slug": "your-store" } to ${SITE_CONFIG_FILE}.`,
    });
  }
  const rules = parsed.data.policy.agentRegistry;
  if (
    !parsed.data.stellar8004.enabled &&
    (rules.requireRegistered ||
      rules.minFeedbackCount !== undefined ||
      rules.minReputation !== undefined)
  ) {
    throw new AgentPOSError(
      "CONFIG_INVALID",
      "policy.agentRegistry needs the agent registry, and stellar8004 is not enabled",
      {
        hint: `Add "stellar8004": { "enabled": true } to ${SITE_CONFIG_FILE}, or remove the agentRegistry rules.`,
      },
    );
  }
  return parsed.data;
}

export function loadSiteConfig(cwd: string = process.cwd()): SiteConfig {
  const file = resolve(cwd, SITE_CONFIG_FILE);
  if (!existsSync(file)) {
    throw new AgentPOSError("CONFIG_INVALID", `${SITE_CONFIG_FILE} not found in ${cwd}`, {
      hint: "Run `npx agentpos init` in the directory where the sidecar will run.",
    });
  }
  return parseSiteConfig(JSON.parse(readFileSync(file, "utf8")));
}

export function secretsFromEnv(env: Record<string, string | undefined> = process.env): SiteSecrets {
  const merchantApiToken = env.MERCHANT_API_TOKEN;
  // Enforced here, at the config boundary: a short owner token would make every order and buyer
  // email guessable. Refusing to start beats starting exposed.
  if (merchantApiToken !== undefined && merchantApiToken.length < 24) {
    throw new AgentPOSError("CONFIG_INVALID", "MERCHANT_API_TOKEN is too short", {
      hint: "Use at least 24 characters, e.g. `openssl rand -hex 24`, or unset it to keep the merchant API unmounted.",
    });
  }
  return {
    wooConsumerKey: env.AGENTPOS_WOO_CONSUMER_KEY,
    wooConsumerSecret: env.AGENTPOS_WOO_CONSUMER_SECRET,
    impulsaBridgeSecret: env.AGENTPOS_IMPULSA_BRIDGE_SECRET,
    alertWebhookUrl: env.AGENTPOS_ALERT_WEBHOOK,
    approvalSecret: env.AGENTPOS_APPROVAL_SECRET,
    approvalWebhookSecret: env.AGENTPOS_APPROVAL_WEBHOOK_SECRET,
    receiptSecret: env.AGENTPOS_RECEIPT_SECRET,
    twilioAccountSid: env.AGENTPOS_TWILIO_ACCOUNT_SID,
    twilioAuthToken: env.AGENTPOS_TWILIO_AUTH_TOKEN,
    transbankCommerceCode: env.TRANSBANK_COMMERCE_CODE,
    transbankApiKey: env.TRANSBANK_API_KEY,
    merchantApiToken,
  };
}

export function coreConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): CoreConfig {
  return configFromEnv(env);
}
