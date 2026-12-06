/**
 * `npx agentpos` (SPEC 01): init | scan | confirm | publish | status | serve.
 */
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import * as p from "@clack/prompts";
import pc from "picocolors";
import {
  AgentPOSError,
  formatUsdc,
  usdc,
  createLlm,
  createLogger,
  validateAcpProductsResponse,
  validateUcpBusinessProfile,
} from "@agentpos/core";
import type { CatalogItemDraft, LlmProvider } from "@agentpos/core";
import { describeApproval } from "@agentpos/approvals";
import { exportAuditTrail, formatAuditTrail, verifyChain } from "@agentpos/receipts";
import { scanSite } from "@agentpos/scanner";
import { createAgentPOS, buildConnector } from "./index.js";
import { SITE_CONFIG_FILE, coreConfigFromEnv, loadSiteConfig, secretsFromEnv } from "./config.js";
import type { SiteConfigInput } from "./config.js";
import { generateAndStoreKeypair } from "./keys.js";
import { CatalogService, confirmFromPrices } from "./catalog.js";
import {
  PROXY_LABELS,
  PROXY_TARGETS,
  agentposProxyPaths,
  proxySnippet,
  proxySnippets,
} from "./proxy.js";
import type { ProxyTarget } from "./proxy.js";
import { loadEvidence, verifyEvidence } from "./receipt-verify.js";
import type { EvidenceReport } from "./receipt-verify.js";
import { RECEIPT_KEY_FILE, loadOrCreateReceiptSigner } from "./receipt-key.js";
import { SiteStorage } from "./storage.js";
import { createWalletLink, readWalletLink, verifyWalletLink } from "./wallet-link.js";
import type { WalletLink } from "./wallet-link.js";

function loadDotEnv(cwd: string): void {
  const file = resolve(cwd, ".env");
  if (!existsSync(file)) return;
  try {
    process.loadEnvFile(file);
  } catch {
    /* ignore */
  }
}

function die(err: unknown): never {
  if (err instanceof AgentPOSError) {
    console.error(pc.red(`\n${err.code}: ${err.message}`));
    console.error(pc.dim(`hint: ${err.hint}`));
    if (err.details) console.error(pc.dim(JSON.stringify(err.details, null, 2)));
  } else {
    console.error(pc.red(String(err)));
  }
  process.exit(1);
}

function ensureEnvLine(cwd: string, key: string, value = ""): void {
  const file = resolve(cwd, ".env");
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  if (new RegExp(`^${key}=`, "m").test(current)) return;
  appendFileSync(file, `${current.endsWith("\n") || current === "" ? "" : "\n"}${key}=${value}\n`);
}

const program = new Command();
program
  .name("agentpos")
  .description("Turn your site into an agent-buyable store (x402 on Stellar).")
  .version("0.0.1");
program.option("-C, --cwd <dir>", "working directory", process.cwd());

// ---------------------------------------------------------------------------
program
  .command("init")
  .description("Create agentpos.config.json interactively")
  .option("--generate-wallet", "generate a local keypair instead of linking an existing wallet")
  .action(async (opts: { generateWallet?: boolean }) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    p.intro(pc.bold("AgentPOS init"));
    if (existsSync(resolve(cwd, SITE_CONFIG_FILE))) {
      const overwrite = await p.confirm({
        message: `${SITE_CONFIG_FILE} exists. Overwrite?`,
        initialValue: false,
      });
      if (overwrite !== true) return p.cancel("kept existing config");
    }
    const siteUrl = await p.text({
      message: "Public URL of your site",
      placeholder: "https://shop.example",
      validate: (v) => (/^https?:\/\//.test(v ?? "") ? undefined : "must start with http(s)://"),
    });
    if (p.isCancel(siteUrl)) return p.cancel();
    const displayName = await p.text({
      message: "Store name (shown to agents)",
      validate: (v) => (v ? undefined : "required"),
    });
    if (p.isCancel(displayName)) return p.cancel();
    const platform = await p.select({
      message: "Where do orders live?",
      options: [
        { value: "woocommerce", label: "WooCommerce (REST API)" },
        { value: "generic", label: "Custom stack (I will implement createOrder hooks)" },
        { value: "none", label: "None yet (orders recorded locally only)" },
      ],
    });
    if (p.isCancel(platform)) return p.cancel();

    let woocommerce: SiteConfigInput["woocommerce"];
    if (platform === "woocommerce") {
      const baseUrl = await p.text({
        message: "WooCommerce store URL (https)",
        initialValue: siteUrl,
      });
      if (p.isCancel(baseUrl)) return p.cancel();
      const insecure = baseUrl.startsWith("http://")
        ? await p.confirm({
            message: "Plain http detected. Allow it? (local demo stores only)",
            initialValue: false,
          })
        : false;
      woocommerce = { baseUrl, allowInsecureHttp: insecure === true };
      p.note(
        "Create a Read/Write key in WooCommerce > Settings > Advanced > REST API and put it in .env:\n  AGENTPOS_WOO_CONSUMER_KEY=ck_...\n  AGENTPOS_WOO_CONSUMER_SECRET=cs_...",
        "WooCommerce credentials",
      );
    }

    let payTo: string;
    if (opts.generateWallet) {
      const passphrase = await p.password({
        message: "Passphrase to encrypt the new keypair (you will need it to withdraw)",
      });
      if (p.isCancel(passphrase)) return p.cancel();
      const name = new URL(siteUrl).hostname.replace(/[^a-z0-9.-]/gi, "_");
      const { publicKey, path } = generateAndStoreKeypair(name, passphrase);
      payTo = publicKey;
      p.note(
        `Public key: ${publicKey}\nEncrypted secret: ${path}\nThis key never leaves this machine. Prefer linking a wallet you already control.`,
        "Wallet generated",
      );
    } else {
      const addr = await p.text({
        message: "Stellar address that receives payments (your wallet, G... or C...)",
        validate: (v) =>
          /^[GC][A-Z2-7]{55}$/.test(v ?? "") ? undefined : "invalid Stellar address",
      });
      if (p.isCancel(addr)) return p.cancel();
      payTo = addr;
    }

    const config: SiteConfigInput = {
      siteUrl,
      displayName,
      payTo,
      platform: platform as SiteConfigInput["platform"],
      ...(woocommerce ? { woocommerce } : {}),
    };
    writeFileSync(resolve(cwd, SITE_CONFIG_FILE), `${JSON.stringify(config, null, 2)}\n`);
    ensureEnvLine(cwd, "AGENTPOS_NETWORK", "testnet");
    ensureEnvLine(cwd, "AGENTPOS_FACILITATOR_API_KEY");
    if (platform === "woocommerce") {
      ensureEnvLine(cwd, "AGENTPOS_WOO_CONSUMER_KEY");
      ensureEnvLine(cwd, "AGENTPOS_WOO_CONSUMER_SECRET");
    }
    p.note(
      "1. Get a free facilitator API key (testnet): https://channels.openzeppelin.com/testnet/gen\n   and set AGENTPOS_FACILITATOR_API_KEY in .env\n2. npx agentpos scan\n3. npx agentpos confirm\n4. npx agentpos publish\n5. npx agentpos serve",
      "Next steps",
    );
    p.outro(`wrote ${SITE_CONFIG_FILE}`);
  });

// ---------------------------------------------------------------------------
program
  .command("scan")
  .description("Read your site and propose a catalog draft (nothing is published)")
  .option("--max-pages <n>", "max product pages to fetch", "200")
  .option("--no-llm", "skip LLM redaction even if a key is configured")
  .action(async (opts: { maxPages: string; llm: boolean }) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      const site = loadSiteConfig(cwd);
      const core = coreConfigFromEnv();
      const connector = buildConnector(site, secretsFromEnv());
      let llm: LlmProvider | undefined;
      if (opts.llm && core.llm.apiKey) llm = createLlm(core.llm);
      const s = p.spinner();
      s.start(`scanning ${site.siteUrl}`);
      const result = await scanSite({
        baseUrl: site.siteUrl,
        connector,
        ...(llm ? { llm } : {}),
        maxPages: Number(opts.maxPages),
        onProgress: (m) => s.message(m),
      });
      s.stop(`found ${result.drafts.length} items`);
      const storage = new SiteStorage(resolve(cwd, site.dataDir, "agentpos.sqlite"));
      storage.replaceDrafts(result.drafts);
      writeFileSync(
        resolve(cwd, site.dataDir, "catalog.draft.json"),
        JSON.stringify(result.drafts, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2),
      );
      storage.close();
      console.log(pc.dim(JSON.stringify(result.stats)));
      console.log("");
      for (const d of result.drafts) {
        const price = d.priceSrc ? `${d.priceSrc.amount} ${d.priceSrc.currency}` : "no price";
        const sugg =
          d.priceUsdcSuggested !== undefined
            ? pc.green(`-> ${formatUsdc(d.priceUsdcSuggested)} USDC`)
            : pc.yellow("-> set price");
        console.log(
          `${pc.bold(d.id.padEnd(40))} ${d.title.slice(0, 40).padEnd(42)} ${price.padEnd(14)} ${sugg}  ${pc.dim(`conf ${d.confidence}`)}`,
        );
      }
      console.log(
        `\n${pc.dim("This is what I understood. Nothing is published yet.")} Next: ${pc.bold("npx agentpos confirm")}`,
      );
    } catch (err) {
      die(err);
    }
  });

// ---------------------------------------------------------------------------
program
  .command("confirm")
  .description("Review each draft item and set its price (you decide, every time)")
  .option("--all", "accept every draft that has a suggested price, non-interactively")
  .option(
    "--prices <file>",
    "confirm only the items in a JSON file of USDC prices the merchant approved, e.g. {\"sku-or-id\": \"4.5\"}",
  )
  .action(async (opts: { all?: boolean; prices?: string }) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      const site = loadSiteConfig(cwd);
      const storage = new SiteStorage(resolve(cwd, site.dataDir, "agentpos.sqlite"));
      const catalog = new CatalogService(storage);
      const drafts = storage.listDrafts();
      if (drafts.length === 0) {
        console.log("no drafts. Run `npx agentpos scan` first.");
        return;
      }
      let confirmed = 0;
      if (opts.prices) {
        const result = confirmFromPrices(
          catalog,
          drafts,
          JSON.parse(readFileSync(resolve(cwd, opts.prices), "utf8")) as unknown,
        );
        confirmed = result.confirmed.length;
        for (const line of result.confirmed) console.log(pc.green(`ok   ${line}`));
        for (const key of result.unknown) {
          console.log(pc.yellow(`skip ${key}: no draft has that id, product id or SKU`));
        }
        if (result.unknown.length > 0) process.exitCode = 1;
      } else if (opts.all) {
        for (const d of drafts) {
          if (d.priceUsdcSuggested === undefined) {
            console.log(
              pc.yellow(`skip ${d.id}: no suggested price (run interactively to set one)`),
            );
            continue;
          }
          catalog.confirm(d, d.priceUsdcSuggested);
          confirmed += 1;
        }
      } else {
        p.intro(pc.bold(`Confirm ${drafts.length} items`));
        for (const d of drafts) {
          const decision = await reviewDraft(d);
          if (decision === "cancel") break;
          if (decision === "skip") continue;
          catalog.confirm(d, decision.price, { descriptionAgent: decision.description });
          confirmed += 1;
        }
        p.outro(`${confirmed} confirmed`);
      }
      storage.close();
      console.log(`${confirmed} items confirmed. Next: ${pc.bold("npx agentpos publish")}`);
    } catch (err) {
      die(err);
    }
  });

async function reviewDraft(
  d: CatalogItemDraft,
): Promise<"skip" | "cancel" | { price: ReturnType<typeof usdc>; description: string }> {
  p.note(
    `${d.title}\n${d.descriptionAgent || "(no description)"}\nsource price: ${d.priceSrc ? `${d.priceSrc.amount} ${d.priceSrc.currency}` : "none"}\nattributes: ${JSON.stringify(d.attributes)}\nevidence: ${d.sourceEvidence.map((e) => e.source).join(", ")}`,
    d.id,
  );
  const action = await p.select({
    message: "Sell this item to agents?",
    options: [
      { value: "yes", label: "Yes" },
      { value: "skip", label: "Skip for now" },
      { value: "stop", label: "Stop" },
    ],
  });
  if (p.isCancel(action) || action === "stop") return "cancel";
  if (action === "skip") return "skip";
  const price = await p.text({
    message: "Price in USDC",
    initialValue: d.priceUsdcSuggested !== undefined ? formatUsdc(d.priceUsdcSuggested) : "",
    validate: (v) => {
      try {
        usdc(v ?? "");
        return undefined;
      } catch {
        return "decimal number, up to 7 decimals";
      }
    },
  });
  if (p.isCancel(price)) return "cancel";
  const description = await p.text({
    message: "Description for agents (facts only)",
    initialValue: d.descriptionAgent,
  });
  if (p.isCancel(description)) return "cancel";
  return { price: usdc(price), description };
}

// ---------------------------------------------------------------------------
program
  .command("publish")
  .description("Publish confirmed items and verify the payment rail")
  .action(async () => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      loadSiteConfig(cwd);
      const core = coreConfigFromEnv();
      if (core.facilitatorApiKeys.length === 0) {
        throw new AgentPOSError("CONFIG_INVALID", "AGENTPOS_FACILITATOR_API_KEY is not set", {
          hint: "Generate one at https://channels.openzeppelin.com/testnet/gen and add it to .env",
        });
      }
      const res = await fetch(`${core.facilitatorUrl}/supported`, {
        headers: { authorization: `Bearer ${core.facilitatorApiKeys[0]}` },
      });
      if (!res.ok)
        throw new AgentPOSError("PAYMENT_REJECTED", `Facilitator answered ${res.status}`, {
          hint: "Check the API key matches the network (testnet vs mainnet).",
        });
      const gate = await createAgentPOS({ cwd });
      // Conformance gate: the discovery surfaces must validate against the pinned official schemas.
      const profile = await (
        await gate.fetch(new Request(`${gate.site.siteUrl}/.well-known/ucp`))
      ).json();
      const ucpCheck = validateUcpBusinessProfile(profile);
      const feed = await (
        await gate.fetch(new Request(`${gate.site.siteUrl}${gate.site.basePath}/feed`))
      ).json();
      const acpCheck = validateAcpProductsResponse(feed);
      if (!ucpCheck.valid || !acpCheck.valid) {
        throw new AgentPOSError(
          "SPEC_MISMATCH",
          "Discovery surfaces do not validate against the pinned schemas",
          {
            hint: "This is a bug in AgentPOS, not in your data. Please report it with the details below.",
            details: { ucp: ucpCheck.errors, acp: acpCheck.errors },
          },
        );
      }
      const published = gate.catalog.publishAll();
      gate.storage.setMeta("publishedAt", new Date().toISOString());
      console.log(
        pc.green(`${published.length} items published on ${core.caip2} (${core.checkoutAsset})`),
      );
      console.log("Surfaces (once `agentpos serve` runs behind your domain):");
      for (const [k, v] of Object.entries(gate.routes)) console.log(`  ${k.padEnd(9)} ${v}`);
      gate.storage.close();
    } catch (err) {
      die(err);
    }
  });

// ---------------------------------------------------------------------------
program
  .command("status")
  .description("Items, recent orders and connector errors")
  .option("--retry", "retry platform order creation for paid orders that failed")
  .action(async (opts: { retry?: boolean }) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      const gate = await createAgentPOS({ cwd });
      const items = gate.storage.listItems();
      const count = (s: string) => items.filter((i) => i.status === s).length;
      console.log(
        `items: ${count("published")} published, ${count("confirmed")} confirmed, ${gate.storage.listDrafts().length} drafts`,
      );
      const orders = gate.storage.listOrders({ limit: 20 });
      if (orders.length === 0) console.log("orders: none yet");
      for (const o of orders) {
        const flag = o.connectorError
          ? pc.red(
              ` connector error: ${o.connectorError.code} (${o.connectorError.attempts} attempts)`,
            )
          : "";
        console.log(
          `${o.createdAt}  ${o.id}  ${o.status.padEnd(15)} ${formatUsdc(o.quote.totalUsdc).padStart(10)} ${gate.core.checkoutAsset}  tx=${o.payment?.txHash ?? "-"}  ext=${o.externalOrderId ?? "-"}${flag}`,
        );
        if (o.hold)
          console.log(
            pc.red(
              `  ON HOLD: ${o.hold.reason} ${JSON.stringify(o.hold.details)} (see docs/RUNBOOK.md)`,
            ),
          );
        if (opts.retry && o.connectorError && !o.hold) {
          const r = await gate.checkout.retryConnector(o.id);
          console.log(
            r.externalOrderId
              ? pc.green(`  retried -> ${r.externalOrderId}`)
              : pc.red(`  retry failed: ${r.connectorError?.message}`),
          );
        }
      }
      gate.storage.close();
    } catch (err) {
      die(err);
    }
  });

// ---------------------------------------------------------------------------
program
  .command("approvals")
  .description("Orders waiting for your decision (M2)")
  .argument("[action]", "list | approve | reject", "list")
  .argument("[id]", "approval id, for approve and reject")
  .option("-r, --reason <text>", "reason shown to the agent when rejecting")
  .action(async (action: string, id: string | undefined, opts: { reason?: string }) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      const gate = await createAgentPOS({ cwd });
      const approvals = gate.approvals;
      if (!approvals) {
        throw new AgentPOSError(
          "CONFIG_INVALID",
          "The approval queue is disabled for this store",
          {
            hint: 'Set "approvals": { "enabled": true } in agentpos.config.json.',
          },
        );
      }
      if (action === "list") {
        const pending = approvals.list({ status: "pending" });
        if (pending.length === 0) console.log("nothing waiting for you");
        for (const a of pending) {
          console.log(`${pc.bold(a.id)}  ${describeApproval(a)}`);
          console.log(
            pc.dim(`   cart ${a.cartId} | expires ${a.expiresAt} | ${a.snapshot.policy.message}`),
          );
          if (a.snapshot.shipping)
            console.log(
              pc.dim(`   ship to ${a.snapshot.shipping.city}, ${a.snapshot.shipping.country}`),
            );
        }
        console.log(
          pc.dim(
            '\nApprove: npx agentpos approvals approve <id>   Reject: npx agentpos approvals reject <id> -r "reason"',
          ),
        );
      } else if (action === "approve" || action === "reject") {
        if (!id)
          throw new AgentPOSError("CONFIG_INVALID", "Missing approval id", {
            hint: "npx agentpos approvals list",
          });
        const resolved = approvals.resolve(
          id,
          action === "approve" ? "approve" : "reject",
          opts.reason,
        );
        const colour = resolved.status === "approved" ? pc.green : pc.yellow;
        console.log(colour(`${resolved.id}: ${resolved.status}`));
        if (resolved.status === "approved")
          console.log(pc.dim("The agent can now pay this cart until the quote expires."));
      } else {
        throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
          hint: "Use list, approve or reject.",
        });
      }
      gate.storage.close();
    } catch (err) {
      die(err);
    }
  });

// ---------------------------------------------------------------------------
program
  .command("agents")
  .description("Agent registry: who may buy from this store (M3)")
  .argument("[action]", "list | register | revoke", "list")
  .argument("[value]", "path to a signed attestation (register) or agent key (revoke)")
  .option("-r, --reason <text>", "reason shown to the agent when revoking")
  .option("-s, --status <status>", "filter: active | revoked")
  .action(
    async (
      action: string,
      value: string | undefined,
      opts: { reason?: string; status?: string },
    ) => {
      const cwd = program.opts<{ cwd: string }>().cwd;
      loadDotEnv(cwd);
      try {
        const gate = await createAgentPOS({ cwd });
        const identity = gate.identity;
        if (action === "list") {
          const records = identity.list(
            opts.status ? { status: opts.status as "active" | "revoked" } : {},
          );
          if (records.length === 0)
            console.log(`no agents registered yet (mode: ${identity.mode})`);
          for (const r of records) {
            const colour = r.status === "active" ? pc.green : pc.yellow;
            console.log(`${colour(r.status.padEnd(7))} ${pc.bold(r.agentKey)}  ${r.name ?? ""}`);
            console.log(
              pc.dim(
                `        owner ${r.owner} | registered ${r.registeredAt}` +
                  (r.revokedAt
                    ? ` | revoked ${r.revokedAt} (${r.revokedReason ?? "no reason"})`
                    : ""),
              ),
            );
          }
          console.log(pc.dim(`\nStore mode: ${identity.mode}. Change it in ${SITE_CONFIG_FILE}.`));
        } else if (action === "register") {
          if (!value)
            throw new AgentPOSError("CONFIG_INVALID", "Missing attestation file", {
              hint: "npx agentpos agents register ./attestation.json",
            });
          const signed = JSON.parse(readFileSync(resolve(cwd, value), "utf8")) as never;
          const record = identity.register(signed);
          console.log(pc.green(`registered ${record.agentKey}`));
          console.log(
            pc.dim(
              `   owner ${record.owner} | attestation expires ${record.attestation?.attestation.expiresAt ?? "n/a"}`,
            ),
          );
        } else if (action === "revoke") {
          if (!value)
            throw new AgentPOSError("CONFIG_INVALID", "Missing agent key", {
              hint: 'npx agentpos agents revoke G... -r "reason"',
            });
          const record = identity.revoke(value, opts.reason);
          console.log(pc.yellow(`revoked ${record.agentKey}`));
          console.log(
            pc.dim("Takes effect on the agent's next request, including carts already quoted."),
          );
        } else {
          throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
            hint: "Use list, register or revoke.",
          });
        }
        gate.storage.close();
      } catch (err) {
        die(err);
      }
    },
  );

// ---------------------------------------------------------------------------
program
  .command("receipts")
  .description("Signed audit chain: what you sold, refused and held (M4)")
  .argument("[action]", "list | verify | export", "list")
  .option("--from <iso>", "period start (ISO date or timestamp)")
  .option("--to <iso>", "period end (ISO date or timestamp)")
  .option("-o, --out <file>", "write the export to this file instead of stdout")
  .option("-n, --limit <n>", "how many receipts to list", "20")
  .action(
    async (
      action: string,
      opts: { from?: string; to?: string; out?: string; limit: string },
    ) => {
      const cwd = program.opts<{ cwd: string }>().cwd;
      loadDotEnv(cwd);
      try {
        const gate = await createAgentPOS({ cwd });
        const chain = gate.receipts;
        if (!chain) {
          throw new AgentPOSError("CONFIG_INVALID", "This store keeps no receipts", {
            hint: 'Set "receipts": { "enabled": true } in agentpos.config.json.',
          });
        }
        const period = {
          ...(opts.from ? { from: opts.from } : {}),
          ...(opts.to ? { to: opts.to } : {}),
        };

        if (action === "list") {
          const all = chain.list(period);
          const shown = all.slice(-Number(opts.limit));
          console.log(pc.dim(`signing key ${chain.signer} | chain height ${all.length}`));
          if (shown.length === 0) console.log("no receipts yet");
          for (const r of shown) {
            const label = r.body.event.startsWith("order.settled") ? pc.green : pc.yellow;
            console.log(
              `#${String(r.body.seq).padStart(4)} ${r.body.at} ${label(r.body.event.padEnd(19))} ${r.body.order?.id ?? r.body.cart?.id ?? ""}`,
            );
            console.log(pc.dim(`      ${r.hash}${r.body.payment ? ` | tx ${r.body.payment.txHash}` : ""}`));
          }
          console.log(pc.dim("\nVerify the chain: npx agentpos receipts verify"));
        } else if (action === "verify") {
          const all = chain.list(period);
          const result = verifyChain(all);
          if (result.valid) {
            console.log(
              pc.green(`chain OK: ${all.length} receipt(s), all signed by ${chain.signer}, unbroken`),
            );
          } else {
            console.log(pc.red(`chain BROKEN: ${result.issues.length} issue(s)`));
            for (const issue of result.issues)
              console.log(pc.red(`  [${issue.code}] ${issue.message}${issue.seq ? ` (#${issue.seq})` : ""}`));
            process.exitCode = 1;
          }
        } else if (action === "export") {
          const trail = exportAuditTrail(chain, period);
          const text = formatAuditTrail(trail);
          if (opts.out) {
            const dest = resolve(cwd, opts.out);
            writeFileSync(dest, JSON.stringify(trail, null, 2));
            console.log(text);
            console.log(pc.green(`\nwritten: ${dest}`));
          } else {
            console.log(text);
          }
        } else {
          throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
            hint: "Use list, verify or export.",
          });
        }
        gate.storage.close();
      } catch (err) {
        die(err);
      }
    },
  );

// ---------------------------------------------------------------------------
/** Prints a verification report the way a person reads it: one line per check. */
function printEvidenceReport(report: EvidenceReport): void {
  const line = (state: "ok" | "fail" | "skip", label: string, text: string): void => {
    const mark =
      state === "ok" ? pc.green("OK  ") : state === "fail" ? pc.red("FAIL") : pc.dim("--  ");
    console.log(`  ${mark} ${label.padEnd(10)} ${text}`);
  };
  const short = (value: string | undefined): string =>
    value && value.length > 16 ? `${value.slice(0, 8)}...${value.slice(-4)}` : (value ?? "");
  const detail = (text: string): void => console.log(pc.red(`${" ".repeat(18)}${text}`));

  console.log(pc.dim(`receipt verify: ${report.source}`));
  const bad = report.receipts.filter((r) => !r.valid);
  if (bad.length === 0) {
    line(
      "ok",
      "signature",
      `${report.receipts.length} receipt(s): each hashes to its stated hash and is signed by ${short(report.chain.signer)}`,
    );
  } else {
    line("fail", "signature", `${bad.length} of ${report.receipts.length} receipt(s) do not verify`);
    for (const receipt of bad)
      for (const issue of receipt.issues) detail(`[${issue.code}] ${issue.message}`);
  }

  if (report.chain.ok) {
    line(
      "ok",
      "chain",
      report.receipts.length === 1
        ? "one receipt: nothing to link"
        : `one signer${report.chain.gaps > 0 ? `; ${report.chain.gaps} pair(s) not consecutive, so their link cannot be checked from here` : ", every link intact"}`,
    );
  } else {
    line("fail", "chain", `${report.chain.issues.length} issue(s)`);
    for (const issue of report.chain.issues) detail(`[${issue.code}] ${issue.message}`);
  }

  const payment = report.payment.result;
  if (!report.payment.checked) {
    line("skip", "payment", `not checked: ${report.payment.reason ?? ""}`);
  } else if (payment?.confirmed) {
    line(
      "ok",
      "payment",
      `tx ${short(payment.txHash)} credited ${payment.credited?.amount} ${payment.credited?.assetCode} to ${short(payment.credited?.account)} (ledger ${payment.ledger})`,
    );
  } else {
    line("fail", "payment", payment?.reason ?? "not confirmed");
  }

  const feedback = report.feedback;
  if (!feedback.checked) {
    line("skip", "feedback", `not checked: ${feedback.reason ?? ""}`);
  } else if (feedback.level === "receipt-hash") {
    line(
      "ok",
      "feedback",
      `agent ${feedback.agentId} on Stellar 8004 (${feedback.network}): record #${feedback.index} by ${short(feedback.author)} carries this receipt's hash (tx ${short(feedback.txHash)})`,
    );
  } else if (feedback.level === "payment") {
    line(
      "fail",
      "feedback",
      `agent ${feedback.agentId}: record #${feedback.index} by ${short(feedback.author)} names this payment, but the receipt hash was not compared. Pass --feedback-tx <hash>.`,
    );
  } else {
    line("fail", "feedback", `agent ${feedback.agentId}: no feedback matches this receipt`);
    for (const issue of feedback.issues ?? []) detail(`[${issue.code}] ${issue.message}`);
  }
  if (feedback.checked && feedback.agentKeyControlsAgent !== undefined) {
    console.log(
      pc.dim(
        `${" ".repeat(18)}the buyer key on the receipt ${feedback.agentKeyControlsAgent ? "controls" : "does NOT control"} agent ${feedback.agentId} in the identity registry today`,
      ),
    );
  }
  console.log(report.ok ? pc.green("\nRECEIPT VERIFIED") : pc.red("\nRECEIPT NOT VERIFIED"));
}

program
  .command("receipt")
  .description(
    "Verify a receipt as a third party: signature, chain, payment on the ledger, and its feedback on Stellar 8004",
  )
  .argument("<action>", "verify")
  .argument("<source>", "receipt JSON file, or the URL of an order's receipt")
  .option(
    "--agent <id>",
    "agent id in the Stellar 8004 identity registry, when the store gave no pointer",
  )
  .option(
    "--feedback-tx <hash>",
    "transaction that wrote the feedback, when the store gave no pointer",
  )
  .option("--require-feedback", "fail unless the feedback is confirmed on the registry")
  .option("--offline", "only check signature and chain; touch no network")
  .option("--rpc-url <url>", "Soroban RPC to read the registry from (required on mainnet)")
  .option("--json", "print the report as JSON")
  .action(
    async (
      action: string,
      source: string,
      opts: {
        agent?: string;
        feedbackTx?: string;
        requireFeedback?: boolean;
        offline?: boolean;
        rpcUrl?: string;
        json?: boolean;
      },
    ) => {
      try {
        if (action !== "verify") {
          throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
            hint: "Use: agentpos receipt verify <file or URL>",
          });
        }
        if (opts.agent !== undefined && !/^\d{1,10}$/.test(opts.agent)) {
          throw new AgentPOSError("CONFIG_INVALID", `'${opts.agent}' is not an agent id`, {
            hint: "Agent ids are the numbers the identity registry assigns.",
          });
        }
        const report = await verifyEvidence(await loadEvidence(source), {
          offline: opts.offline,
          requireFeedback: opts.requireFeedback,
          feedbackTx: opts.feedbackTx,
          rpcUrl: opts.rpcUrl ?? process.env.AGENTPOS_RPC_URL,
          ...(opts.agent !== undefined ? { agentId: Number(opts.agent) } : {}),
        });
        if (opts.json) console.log(JSON.stringify(report, null, 2));
        else printEvidenceReport(report);
        if (!report.ok) process.exitCode = 1;
      } catch (err) {
        die(err);
      }
    },
  );

// ---------------------------------------------------------------------------
program
  .command("wallet")
  .description("Prove that the store's wallet is the merchant's, with a transaction they sign")
  .argument("[action]", "link | verify | show", "show")
  .action(async (action: string) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      const site = loadSiteConfig(cwd);
      const core = coreConfigFromEnv();
      const dataDir = resolve(cwd, site.dataDir);
      const explorer = core.network === "mainnet" ? "public" : "testnet";
      const describe = (link: WalletLink): void => {
        if (link.proof) {
          console.log(pc.green(`LINKED  ${link.address} on ${link.network}`));
          console.log(`  proof  https://stellar.expert/explorer/${explorer}/tx/${link.proof.txHash}`);
          console.log(pc.dim(`  signed ${link.proof.signedAt}, code ${link.memo}`));
          return;
        }
        const receiptKey = loadOrCreateReceiptSigner(dataDir).publicKey;
        console.log(pc.yellow(`PENDING ${link.address} on ${link.network}`));
        console.log(`
From that wallet, send any payment with this text memo:

  ${pc.bold(link.memo)}
`);
        console.log(
          `Any amount to any address works. A useful one: 2 XLM to this store's receipt key,
which pays for the feedback it writes:

  ${receiptKey}
`,
        );
        console.log(pc.dim(`The code is valid until ${link.expiresAt}. Then: npx agentpos wallet verify`));
      };
      if (action === "link") {
        describe(createWalletLink({ dataDir, address: site.payTo, network: core.caip2 }));
      } else if (action === "verify") {
        const link = await verifyWalletLink({
          dataDir,
          horizonUrl: core.horizonUrl,
          address: site.payTo,
          network: core.caip2,
        });
        describe(link);
        if (!link.proof) process.exitCode = 1;
      } else if (action === "show") {
        const link = readWalletLink(dataDir);
        if (!link || link.address !== site.payTo || link.network !== core.caip2) {
          console.log(`${site.payTo} is not linked yet. Run: npx agentpos wallet link`);
        } else describe(link);
      } else {
        throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
          hint: "Use link, verify or show.",
        });
      }
    } catch (err) {
      die(err);
    }
  });

// ---------------------------------------------------------------------------
program
  .command("feedback")
  .description("Feedback this store writes to Stellar 8004 after each settled order")
  .argument("[action]", "list | run", "list")
  .action(async (action: string) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      const gate = await createAgentPOS({ cwd });
      const feedback = gate.agentFeedback;
      if (!feedback) {
        throw new AgentPOSError("CONFIG_INVALID", "This store writes no agent feedback", {
          hint: 'Set "stellar8004": { "enabled": true } in agentpos.config.json (receipts must be on).',
        });
      }
      if (action === "run") {
        const done = await feedback.process();
        console.log(`${done.length} record(s) attempted`);
      } else if (action !== "list") {
        throw new AgentPOSError("CONFIG_INVALID", `Unknown action '${action}'`, {
          hint: "Use list or run.",
        });
      }
      console.log(
        pc.dim(
          `feedback is signed by ${feedback.author} (your receipt key); it pays the network fee of each record, so keep a little XLM in it`,
        ),
      );
      const jobs = feedback.list({ limit: 50 });
      if (jobs.length === 0) console.log("no feedback yet");
      for (const job of jobs) {
        const color =
          job.status === "sent" ? pc.green : job.status === "failed" ? pc.red : pc.yellow;
        console.log(
          `${color(job.status.padEnd(7))} order ${job.orderId} agent ${job.agentId} ${job.feedbackTxHash ? `tx ${job.feedbackTxHash}` : ""}`,
        );
        if (job.status !== "sent" && job.lastError)
          console.log(pc.dim(`        ${job.lastError.code}: ${job.lastError.message}`));
      }
      gate.storage.close();
    } catch (err) {
      die(err);
    }
  });

// ---------------------------------------------------------------------------
program
  .command("backup")
  .description(
    "Consistent backup of the local database, with the receipt signing key next to it",
  )
  .argument("[dir]", "destination directory", "./backups")
  .action((dir: string) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      const site = loadSiteConfig(cwd);
      const storage = new SiteStorage(resolve(cwd, site.dataDir, "agentpos.sqlite"));
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const dest = resolve(cwd, dir, `agentpos-${stamp}.sqlite`);
      storage.backup(dest);
      const c = storage.counts();
      storage.close();
      console.log(pc.green(`backup written: ${dest}`));
      // The database without its receipt key is half a backup: restored alone, the store
      // signs with a new key, the receipt chain breaks at that point, and feedback written
      // with the old key can no longer be continued.
      const keyFile = resolve(cwd, site.dataDir, RECEIPT_KEY_FILE);
      if (process.env.AGENTPOS_RECEIPT_SECRET) {
        console.log(
          pc.yellow(
            "receipt key: it comes from AGENTPOS_RECEIPT_SECRET, so it is not in this backup. Keep that value with it.",
          ),
        );
      } else if (existsSync(keyFile)) {
        const keyDest = resolve(cwd, dir, `receipt-signer-${stamp}.json`);
        copyFileSync(keyFile, keyDest);
        try {
          chmodSync(keyDest, 0o600);
        } catch {
          // Windows ACLs do not map onto POSIX modes.
        }
        console.log(pc.green(`receipt key copied: ${keyDest}`));
        console.log(
          pc.dim(
            "It signs your receipts and your agent feedback. It holds no payments. Keep it as private as the database.",
          ),
        );
      } else {
        console.log(pc.dim("receipt key: none yet (it is created with the first receipt)."));
      }
      console.log(
        pc.dim(
          `items=${c.items} orders=${c.orders} payments=${c.payments}. Restore, with the sidecar stopped: copy the database over ${site.dataDir}/agentpos.sqlite and the key over ${site.dataDir}/receipt-signer.json.`,
        ),
      );
    } catch (err) {
      die(err);
    }
  });

// ---------------------------------------------------------------------------
/**
 * The reverse-proxy rules the merchant has to paste into their own web server, for every server
 * we can write honestly. Printed after the sidecar starts, because the port is only certain then
 * (`--port 0` picks one). `--proxy <server>` narrows it to a single block, which is what you
 * want when you already know your stack and just want to copy it.
 */
function printProxyConfig(
  siteUrl: string,
  basePath: string,
  host: string,
  port: number,
  only?: string,
): void {
  // 0.0.0.0 means "every interface"; the proxy reaches it over loopback.
  const upstream = `http://${host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host}:${port}`;
  const input = { siteUrl, basePath, upstream };
  console.log("");
  console.log(
    pc.dim(
      `Reverse-proxy these paths from your domain to the sidecar: ${agentposProxyPaths(basePath).join(", ")}`,
    ),
  );
  const blocks = only
    ? [{ label: PROXY_LABELS[only as ProxyTarget], snippet: proxySnippet(only as ProxyTarget, input) }]
    : proxySnippets(input);
  for (const block of blocks) {
    console.log("");
    console.log(pc.bold(`--- ${block.label} ---`));
    console.log(block.snippet);
  }
  if (!only)
    console.log(pc.dim(`\nJust one of them: npx agentpos serve --proxy ${PROXY_TARGETS[0]}`));
}

program
  .command("serve")
  .description("Run the sidecar HTTP server")
  .option("-p, --port <port>", "port", "8402")
  .option("-H, --host <host>", "bind address", "0.0.0.0")
  .option(
    "--proxy <server>",
    `print only this proxy's configuration (${PROXY_TARGETS.join(" | ")})`,
  )
  .action(async (opts: { port: string; host: string; proxy?: string }) => {
    const cwd = program.opts<{ cwd: string }>().cwd;
    loadDotEnv(cwd);
    try {
      // Validated before anything starts: a typo should not cost a server boot.
      if (opts.proxy !== undefined && !PROXY_TARGETS.includes(opts.proxy as ProxyTarget)) {
        throw new AgentPOSError("CONFIG_INVALID", `Unknown proxy '${opts.proxy}'`, {
          hint: `Use one of: ${PROXY_TARGETS.join(", ")}.`,
        });
      }
      const format =
        process.env.AGENTPOS_LOG_FORMAT === "pretty" ||
        (process.stdout.isTTY && !process.env.AGENTPOS_LOG_FORMAT)
          ? "pretty"
          : "json";
      const gate = await createAgentPOS({ cwd, logger: createLogger({ format }) });
      const { port } = await gate.serve(Number(opts.port), opts.host);
      console.log(
        pc.green(
          `AgentPOS sidecar for ${gate.site.displayName} on http://${opts.host}:${port}${gate.site.basePath}`,
        ),
      );
      console.log(
        `network ${gate.core.caip2}, asset ${gate.core.checkoutAsset}, payTo ${gate.site.payTo}`,
      );
      printProxyConfig(gate.site.siteUrl, gate.site.basePath, opts.host, port, opts.proxy);
    } catch (err) {
      die(err);
    }
  });

program.parseAsync(process.argv).catch(die);
