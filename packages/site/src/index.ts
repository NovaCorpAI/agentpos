/**
 * @agentpos/site public API.
 *
 *   import { createAgentPOS } from "@agentpos/site";
 *   const gate = await createAgentPOS({ cwd: process.cwd() });   // reads agentpos.config.json + env
 *   await gate.serve(8402);                                        // sidecar (+ retry worker)
 *   // or mount: app.all("/agentpos/*", (req) => gate.fetch(req)) with a fetch-compatible framework
 */
import { serve as honoServe } from "@hono/node-server";
import { GenericConnector, ImpulsaConnector, WooCommerceConnector } from "@agentpos/connectors";
import type { GenericConnectorHooks } from "@agentpos/connectors";
import type { CoreConfig, FacilitatorClient, Logger, OrderConnector } from "@agentpos/core";
import { AgentPOSError, createLogger } from "@agentpos/core";
import { ApprovalService, TwilioWhatsAppChannel, WebhookChannel } from "@agentpos/approvals";
import type { NotificationChannel } from "@agentpos/approvals";
import { createAgentPOSApp } from "./app.js";
import type { AgentPOSSite, X402StoreNetwork } from "./app.js";
import type { AlertEvent, AlertSink } from "./checkout.js";
import { coreConfigFromEnv, loadSiteConfig, parseSiteConfig, secretsFromEnv } from "./config.js";
import type { SiteConfig, SiteConfigInput, SiteSecrets } from "./config.js";
import { SiteStorage } from "./storage.js";

export type { SiteConfig, SiteConfigInput, SiteSecrets } from "./config.js";
export {
  loadSiteConfig,
  parseSiteConfig,
  secretsFromEnv,
  siteConfigSchema,
  SITE_CONFIG_FILE,
} from "./config.js";
export { SiteStorage } from "./storage.js";
export {
  CatalogService,
  CATALOG_ATTRIBUTE_PREFIX,
  CATALOG_DEFAULT_LIMIT,
  CATALOG_MAX_ATTRIBUTE_FILTERS,
  CATALOG_MAX_FACET_VALUES,
  CATALOG_MAX_LIMIT,
  isInStock,
  normalizeTerm,
  parseCatalogQuery,
  parsePriceBound,
} from "./catalog.js";
export type {
  CatalogFacets,
  CatalogFacetValue,
  CatalogQuery,
  CatalogSearchResult,
} from "./catalog.js";
export {
  CheckoutService,
  PLATFORM_ORDER_STATUS,
  TERMINAL_ORDER_STATUSES,
  isTerminalStatus,
  mapPlatformStatus,
} from "./checkout.js";
export type { AlertEvent, AlertSink, SettledTerms } from "./checkout.js";
export {
  PROXY_LABELS,
  PROXY_TARGETS,
  agentposProxyPaths,
  proxySnippet,
  proxySnippets,
} from "./proxy.js";
export type { ProxyInput, ProxyTarget } from "./proxy.js";
export { createAgentPOSApp, cartView, orderView } from "./app.js";
export type { AgentPOSDeps, AgentPOSSite, X402StoreNetwork } from "./app.js";
export {
  AgentFeedbackService,
  AgentRegistryCheck,
  FEEDBACK_STATUSES,
  MemoryFeedbackStore,
  feedbackView,
  retryDelayMs,
} from "./agent-registry.js";
export type {
  AgentFeedbackOptions,
  AgentRegistry,
  AgentRegistryCheckOptions,
  FeedbackJob,
  FeedbackStatus,
  FeedbackStore,
} from "./agent-registry.js";
export { loadEvidence, parseEvidence, verifyEvidence } from "./receipt-verify.js";
export type {
  Evidence,
  EvidenceRegistry,
  EvidenceReport,
  FeedbackPointer,
  VerifyEvidenceOptions,
} from "./receipt-verify.js";
export { PaymentReconciler } from "./reconcile.js";
export type {
  NetworkReconciliation,
  PaymentReconcilerOptions,
  PaymentWatcher,
  ReceivedPayment,
} from "./reconcile.js";
export { buildMcpServer, createMcpHandler } from "./mcp.js";
export { TokenBucketLimiter } from "./ratelimit.js";
export type { GateForPaymentResult } from "./checkout.js";
export { generateAndStoreKeypair, loadKeypair, keysDir } from "./keys.js";
export { FailoverFacilitator, resolveFacilitatorEndpoints } from "./facilitators.js";
export type {
  FacilitatorEndpoint,
  FacilitatorClientFactory,
  FacilitatorPoolHealth,
  FacilitatorPoolEntryHealth,
} from "./facilitators.js";
export { buildReconciliationCsv } from "./export.js";

export interface CreateAgentPOSOptions {
  /** Directory holding agentpos.config.json and the data dir. Ignored when `site` is given. */
  cwd?: string;
  site?: SiteConfigInput;
  core?: CoreConfig;
  secrets?: SiteSecrets;
  /** Custom-stack hooks (platform: generic). */
  hooks?: GenericConnectorHooks;
  connector?: OrderConnector;
  storage?: SiteStorage;
  facilitator?: FacilitatorClient;
  logger?: Logger;
  alert?: AlertSink;
  /** Human approval queue (M2); built from config when omitted. */
  approvals?: ApprovalService;
  /** Extra notification channels (e.g. EmailChannel with the merchant's own transport). */
  approvalChannels?: NotificationChannel[];
  /** Retry loop interval for paid orders without a platform order (default 30s). */
  retryIntervalMs?: number;
  /**
   * Interval of the order lifecycle sweep: platform status of paid orders, expiry of unpaid ones
   * (default 5 min). Deliberately slower than the retry loop, because each pass talks to the
   * merchant's platform. Like the retry loop it only runs under `serve()`, never in tests.
   */
  statusSyncIntervalMs?: number;
  /**
   * Extra x402 networks brought by rail packages (e.g. `@agentpos/rail-arc`), offered after the
   * store's own network. A network with a `watcher` is also reconciled on a timer (D3).
   */
  x402Networks?: ReadonlyArray<X402StoreNetwork>;
  /** Interval of the reconciliation of extra networks (default 5 min). Only under `serve()`. */
  reconcileIntervalMs?: number;
}

export function buildConnector(
  site: SiteConfig,
  secrets: SiteSecrets,
  hooks?: GenericConnectorHooks,
): OrderConnector {
  if (site.platform === "woocommerce") {
    const woo = site.woocommerce as NonNullable<SiteConfig["woocommerce"]>;
    if (!secrets.wooConsumerKey || !secrets.wooConsumerSecret) {
      throw new AgentPOSError("CONFIG_INVALID", "WooCommerce credentials missing", {
        hint: "Set AGENTPOS_WOO_CONSUMER_KEY and AGENTPOS_WOO_CONSUMER_SECRET (WooCommerce > Settings > Advanced > REST API, Read/Write).",
      });
    }
    return new WooCommerceConnector({
      baseUrl: woo.baseUrl,
      consumerKey: secrets.wooConsumerKey,
      consumerSecret: secrets.wooConsumerSecret,
      allowInsecureHttp: woo.allowInsecureHttp,
    });
  }
  if (site.platform === "impulsa") {
    const impulsa = site.impulsa as NonNullable<SiteConfig["impulsa"]>;
    // Reading the catalog needs no secret, so `scan` and `confirm` work before the store's
    // owner has been given one. Recording a sale without it fails with CONFIG_INVALID.
    return new ImpulsaConnector({
      baseUrl: impulsa.baseUrl,
      slug: impulsa.slug,
      bridgeSecret: secrets.impulsaBridgeSecret,
      agentName: "AgentPOS",
    });
  }
  if (site.platform === "generic") {
    if (!hooks) {
      throw new AgentPOSError("CONFIG_INVALID", "platform 'generic' requires hooks", {
        hint: "Pass hooks: { createOrder(...) } to createAgentPOS (see docs/quickstart).",
      });
    }
    return new GenericConnector(hooks);
  }
  // platform: none -> orders are recorded locally only; the merchant reads them via `agentpos status`.
  return new GenericConnector({
    createOrder: async (input) => ({ externalOrderId: `local:${input.orderId}` }),
  });
}

/**
 * Notification channels for the approval queue (M2), built from config plus environment
 * secrets. Email is intentionally absent here: it needs a transport the merchant owns, so it is
 * wired programmatically via `EmailChannel` (see the package README).
 */
export function buildApprovalChannels(
  site: SiteConfig,
  secrets: SiteSecrets,
): NotificationChannel[] {
  const channels: NotificationChannel[] = [];
  if (site.approvals.webhookUrl) {
    channels.push(
      new WebhookChannel({ url: site.approvals.webhookUrl, secret: secrets.approvalWebhookSecret }),
    );
  }
  if (site.approvals.whatsapp && secrets.twilioAccountSid && secrets.twilioAuthToken) {
    channels.push(
      new TwilioWhatsAppChannel({
        accountSid: secrets.twilioAccountSid,
        authToken: secrets.twilioAuthToken,
        from: site.approvals.whatsapp.from,
        to: site.approvals.whatsapp.to,
      }),
    );
  }
  return channels;
}

/** Alert sink: structured log line plus an optional JSON webhook (G1 operations). */
export function buildAlertSink(
  logger: Logger,
  webhookUrl?: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): AlertSink {
  return async (event: AlertEvent) => {
    logger.error("alert", { ...event });
    if (!webhookUrl) return;
    // An alert that is lost is an alert that never happened: a critical one about money must
    // not depend on one request going through. Three tries, and an answer that is not 2xx
    // counts as a failure.
    let lastError = "";
    for (let attempt = 1; attempt <= ALERT_WEBHOOK_ATTEMPTS; attempt += 1) {
      try {
        const response = await fetchImpl(webhookUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ source: "agentpos", ...event }),
          signal: AbortSignal.timeout(10_000),
        });
        if (response.ok) return;
        lastError = `the webhook answered ${response.status}`;
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (attempt < ALERT_WEBHOOK_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, alertRetryDelayMs(attempt)));
      }
    }
    logger.error("alert.webhook_failed", {
      code: event.code,
      severity: event.severity,
      attempts: ALERT_WEBHOOK_ATTEMPTS,
      error: lastError,
    });
  };
}

const ALERT_WEBHOOK_ATTEMPTS = 3;
/** Tests shorten it; in production the tries are 1 and 3 seconds apart. */
export const alertRetry = { baseMs: 1_000 };
const alertRetryDelayMs = (attempt: number): number => alertRetry.baseMs * (2 * attempt - 1);

/** After this many failures in a row a background job stops being a log line. */
export const BACKGROUND_FAILURES_BEFORE_ALERT = 3;

/**
 * Wraps a background job so that failing again and again reaches a person. One failure is a
 * log line, as before. The third in a row raises `BACKGROUND_JOB_FAILING`, once; when the job
 * works again the count starts over.
 */
export function watchedJob(
  name: string,
  job: () => unknown,
  logger: Logger,
  alert: AlertSink,
): () => Promise<void> {
  let failures = 0;
  let alerted = false;
  return async () => {
    try {
      await job();
      failures = 0;
      alerted = false;
    } catch (err) {
      failures += 1;
      const error = err instanceof Error ? err.message : String(err);
      logger.error(`${name}_failed`, { error, failuresInARow: failures });
      if (failures >= BACKGROUND_FAILURES_BEFORE_ALERT && !alerted) {
        alerted = true;
        try {
          await alert({
            severity: "warning",
            code: "BACKGROUND_JOB_FAILING",
            message: `The background job '${name}' failed ${failures} times in a row`,
            details: { job: name, failuresInARow: failures, error },
            at: new Date().toISOString(),
          });
        } catch {
          // The sink logs its own failures.
        }
      }
    }
  };
}

export interface AgentPOS extends AgentPOSSite {
  site: SiteConfig;
  core: CoreConfig;
  connector: OrderConnector;
  /** Starts the sidecar and the retry worker. Port 0 picks a free port; the resolved port is returned. */
  serve(port?: number, hostname?: string): Promise<{ port: number; close: () => void }>;
  /** Runs one pass of the persistent retry loop (also used by `agentpos status --retry`). */
  retryPending(): Promise<number>;
  /** Runs one pass of the order lifecycle sweep; returns how many orders changed status. */
  sweepOrderLifecycle(): Promise<number>;
}

export async function createAgentPOS(options: CreateAgentPOSOptions = {}): Promise<AgentPOS> {
  const site = options.site ? parseSiteConfig(options.site) : loadSiteConfig(options.cwd);
  const core = options.core ?? coreConfigFromEnv();
  const secrets = options.secrets ?? secretsFromEnv();
  const logger =
    options.logger ??
    createLogger({
      format: process.env.AGENTPOS_LOG_FORMAT === "pretty" ? "pretty" : "json",
      base: { site: site.displayName },
    });
  const connector = options.connector ?? buildConnector(site, secrets, options.hooks);
  const storage =
    options.storage ??
    new SiteStorage(`${options.cwd ?? process.cwd()}/${site.dataDir}/agentpos.sqlite`);
  const alert = options.alert ?? buildAlertSink(logger, secrets.alertWebhookUrl);
  const siteUrl = site.siteUrl.replace(/\/+$/, "");
  const approvals =
    options.approvals ??
    (site.approvals.enabled
      ? new ApprovalService({
          store: storage.approvalStore(),
          ttlMinutes: site.approvals.ttlMinutes,
          channels: options.approvalChannels ?? buildApprovalChannels(site, secrets),
          links: (r) => ({
            poll: `${siteUrl}${site.basePath}/approvals/${r.id}`,
            resolve: `${siteUrl}${site.basePath}/approvals/${r.id}/resolve`,
          }),
          logger,
        })
      : undefined);
  const built = createAgentPOSApp({
    site,
    core,
    connector,
    storage,
    logger,
    alert,
    ...(approvals ? { approvals } : {}),
    approvalSecret: secrets.approvalSecret,
    // Read-only merchant API (Cloud foundation): mounted only when the owner set a token.
    ...(secrets.merchantApiToken !== undefined
      ? { merchantApiToken: secrets.merchantApiToken }
      : {}),
    // Card rail (Transbank): the merchant's own credentials. Without both, no card rail mounts.
    transbankCommerceCode: secrets.transbankCommerceCode,
    transbankApiKey: secrets.transbankApiKey,
    ...(options.facilitator ? { facilitator: options.facilitator } : {}),
    ...(options.x402Networks ? { x402Networks: options.x402Networks } : {}),
  });
  const retryPending = async (): Promise<number> => {
    const retried = await built.checkout.retryPending();
    return retried.filter((o) => o.externalOrderId).length;
  };
  const sweepOrderLifecycle = async (): Promise<number> =>
    (await built.checkout.sweepOrderLifecycle()).length;
  return {
    ...built,
    site,
    core,
    connector,
    retryPending,
    sweepOrderLifecycle,
    serve(port = 8402, hostname = "0.0.0.0") {
      return new Promise((resolvePort) => {
        const server = honoServe({ fetch: built.app.fetch, port, hostname }, (info) => {
          const retryJob = watchedJob("retry.loop", retryPending, logger, alert);
          // Silence never approves: expire overdue requests even with no traffic (M2).
          const approvalJob = watchedJob(
            "approval.sweep",
            () => approvals?.expirePending(),
            logger,
            alert,
          );
          const timer = setInterval(() => {
            void retryJob();
            void approvalJob();
          }, options.retryIntervalMs ?? 30_000);
          timer.unref();
          // Lifecycle sweep on its own (slower) clock: it talks to the merchant's platform.
          const lifecycleJob = watchedJob("order.sweep", sweepOrderLifecycle, logger, alert);
          const lifecycleTimer = setInterval(
            () => void lifecycleJob(),
            options.statusSyncIntervalMs ?? 5 * 60_000,
          );
          lifecycleTimer.unref();
          // Reconciliation of extra networks (D3): reads the chain, so on its own clock too.
          const { reconciler } = built;
          if (reconciler) {
            const reconcileJob = watchedJob(
              "reconcile.loop",
              () => reconciler.run(),
              logger,
              alert,
            );
            const reconcileTimer = setInterval(
              () => void reconcileJob(),
              options.reconcileIntervalMs ?? 5 * 60_000,
            );
            reconcileTimer.unref();
          }
          logger.info("sidecar.started", {
            port: info.port,
            network: core.caip2,
            asset: core.checkoutAsset,
          });
          resolvePort({
            port: info.port,
            close: () => {
              clearInterval(timer);
              clearInterval(lifecycleTimer);
              server.close();
            },
          });
        });
      });
    },
  };
}
