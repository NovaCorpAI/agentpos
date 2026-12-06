/**
 * End to end on Stellar TESTNET against a real store on Impulsa:
 *   seller side: read the store's catalog through the Impulsa connector -> confirm one item at a
 *                price a person chose -> publish -> sidecar
 *   buyer side:  BuyerService under a mandate -> cart -> buy (real facilitator, testnet USDC)
 *   proof:       tx hash on-chain, the sale PAID in the store's panel on Impulsa with that hash,
 *                and a repeated call for the same payment returning the same sale.
 *
 * It writes ONE paid sale in the store's panel, so point it at a store that agreed to it:
 *   E2E_IMPULSA_SLUG=<slug> AGENTPOS_IMPULSA_BRIDGE_SECRET=<secret> pnpm e2e:impulsa
 * The item is the one whose title contains E2E_ITEM (default "prueba"), sold at E2E_PRICE_USDC
 * (default 5). The buyer is E2E_BUYER_SECRET or SMOKE_USDC_SOURCE_SECRET, holding testnet USDC.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Asset,
  BASE_FEE,
  Horizon,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import {
  AgentPOSError,
  FRIENDBOT_URL,
  configFromEnv,
  createLocalKeypairSigner,
  createLogger,
  usdc,
} from "@agentpos/core";
import { ImpulsaConnector } from "@agentpos/connectors";
import { scanSite } from "@agentpos/scanner";
import { createAgentPOS, SiteStorage } from "@agentpos/site";
import { BuyerService } from "../src/buyer.js";
import { mandateSchema } from "../src/mandate.js";
import type { Profile } from "../src/profile.js";
import { SpendingLog } from "../src/spending.js";

for (const candidate of [process.env.AGENTPOS_ENV_FILE, "../../../.env", "../.env"]) {
  if (!candidate) continue;
  try {
    process.loadEnvFile(
      candidate === process.env.AGENTPOS_ENV_FILE
        ? candidate
        : fileURLToPath(new URL(candidate, import.meta.url)),
    );
    break;
  } catch {
    /* no .env here */
  }
}

const BASE_URL = process.env.E2E_IMPULSA_URL ?? "https://impulsaapp.cl";
const SLUG = process.env.E2E_IMPULSA_SLUG;
const SECRET = process.env.AGENTPOS_IMPULSA_BRIDGE_SECRET;
const ITEM = (process.env.E2E_ITEM ?? "prueba").toLowerCase();
const PRICE = process.env.E2E_PRICE_USDC ?? "5";
if (!SLUG) throw new Error("E2E_IMPULSA_SLUG is required: the store that agreed to this test sale");
if (!SECRET) throw new Error("AGENTPOS_IMPULSA_BRIDGE_SECRET is required");

const core = configFromEnv({
  ...process.env,
  AGENTPOS_NETWORK: "testnet",
  AGENTPOS_ALLOW_MAINNET: "false",
  AGENTPOS_CHECKOUT_ASSET: "USDC",
});
if (core.facilitatorApiKeys.length === 0)
  throw new Error("facilitator API key missing (AGENTPOS_FACILITATOR_API_KEY_TESTNET)");

const t0 = Date.now();
const step = (m: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);

async function newSeller(): Promise<Keypair> {
  const kp = Keypair.random();
  const res = await fetch(`${FRIENDBOT_URL}?addr=${kp.publicKey()}`);
  if (!res.ok) throw new Error(`friendbot failed: ${res.status}`);
  const horizon = new Horizon.Server(core.horizonUrl);
  const account = await horizon.loadAccount(kp.publicKey());
  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", core.usdcIssuer) }))
    .setTimeout(60)
    .build();
  tx.sign(kp);
  await horizon.submitTransaction(tx);
  return kp;
}

async function main(): Promise<void> {
  const buyerSecret = process.env.E2E_BUYER_SECRET ?? process.env.SMOKE_USDC_SOURCE_SECRET;
  if (!buyerSecret) throw new Error("E2E_BUYER_SECRET (or SMOKE_USDC_SOURCE_SECRET) is required");
  const buyerKp = Keypair.fromSecret(buyerSecret);
  const seller = await newSeller();
  step(`store ${SLUG} on ${BASE_URL}; seller ${seller.publicKey()}; buyer ${buyerKp.publicKey()}`);

  // ---- seller side -----------------------------------------------------------
  const connector = new ImpulsaConnector({
    baseUrl: BASE_URL,
    slug: SLUG as string,
    bridgeSecret: SECRET,
    agentName: "AgentPOS e2e",
  });
  const storage = new SiteStorage(":memory:");
  const gate = await createAgentPOS({
    site: {
      siteUrl: "http://127.0.0.1",
      displayName: `Impulsa ${SLUG}`,
      payTo: seller.publicKey(),
      platform: "impulsa",
      impulsa: { baseUrl: BASE_URL, slug: SLUG as string },
      fiatCurrency: "CLP",
    },
    core,
    connector,
    storage,
    logger: createLogger({ format: "pretty", sink: (line) => step(`site: ${line}`) }),
  });
  const scan = await scanSite({
    baseUrl: "http://127.0.0.1:9",
    connector,
    fetcher: { minIntervalMs: 0 },
    maxPages: 0,
  });
  step(`catalog: ${scan.drafts.length} drafts from Impulsa`);
  storage.replaceDrafts(scan.drafts);
  const draft = scan.drafts.find((d) => d.title.toLowerCase().includes(ITEM));
  if (!draft) throw new Error(`no product with '${ITEM}' in its title in ${SLUG}`);
  const item = gate.catalog.confirm(draft, usdc(PRICE));
  gate.catalog.publishAll();
  step(`published "${item.title}" at ${PRICE} USDC (source ${draft.priceSrc?.amount} ${draft.priceSrc?.currency})`);
  const { port, close } = await gate.serve(0, "127.0.0.1");
  const siteUrl = `http://127.0.0.1:${port}`;

  // ---- buyer side --------------------------------------------------------------
  const home = mkdtempSync(join(tmpdir(), "agentpos-e2e-"));
  process.env.AGENTPOS_HOME = home;
  const profile: Profile = {
    name: "e2e",
    network: core.network,
    keyFile: "unused-in-e2e",
    address: buyerKp.publicKey(),
    mandate: mandateSchema.parse({
      maxPerTx: PRICE,
      maxTotal: "100",
      period: "day",
      allowedSellers: [new URL(siteUrl).host],
      allowPhysicalGoods: false,
      shippingAddressLocked: true,
    }),
    buyer: { email: "agent@example.com", name: "Agente de prueba AgentPOS" },
    sites: [siteUrl],
    createdAt: new Date().toISOString(),
  };
  const spending = new SpendingLog(join(home, "spending.jsonl"));
  const buyer = new BuyerService({
    profile,
    core,
    signer: createLocalKeypairSigner(buyerKp.secret(), core.network),
    spendingLog: spending,
    log: (m) => step(`buyer: ${m}`),
  });

  const cart = await buyer.createCart(siteUrl, [{ itemId: item.id, quantity: 1 }]);
  step(`cart ${cart.cartId} total ${cart.quote.total} USDC payTo ${cart.quote.payTo}`);
  const result = await buyer.buy(siteUrl, cart.cartId);
  const tx = result.receipt.txHash;
  step(`PAID tx=${tx} https://stellar.expert/explorer/testnet/tx/${tx}`);
  if (!result.order.externalOrderId)
    throw new Error(`sale not recorded on Impulsa: ${JSON.stringify(result.order)}`);
  const saleId = result.order.externalOrderId;
  step(`order ${result.orderId} -> Impulsa sale ${saleId}`);

  // ---- proof in the store's own system ------------------------------------------
  const status = await connector.getOrderStatus(saleId);
  step(`Impulsa says: ${JSON.stringify((status.raw as { pedido?: unknown }).pedido)}`);
  if (status.status !== "pagado") throw new Error(`unexpected sale status ${status.status}`);

  // The same payment a second time returns the same sale, never a second one.
  const repeat = await fetch(`${BASE_URL}/api/agentic/${SLUG}/pagos-externos`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${SECRET}` },
    body: JSON.stringify({
      tx_hash: tx,
      red: core.caip2,
      activo: "USDC",
      monto: PRICE,
      orden_id: result.orderId,
      items: [{ producto_id: item.externalId, cantidad: 1 }],
    }),
  });
  const again = (await repeat.json()) as { pedido?: { id?: string }; ya_registrado?: boolean };
  if (again.pedido?.id !== saleId || again.ya_registrado !== true)
    throw new Error(`a repeated call did not return the same sale: ${JSON.stringify(again)}`);
  step(`repeated call: same sale ${again.pedido.id}, ya_registrado=${String(again.ya_registrado)}`);

  // And without the secret the endpoint records nothing.
  const open = await fetch(`${BASE_URL}/api/agentic/${SLUG}/pagos-externos`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  if (open.status !== 401) throw new Error(`endpoint answered ${open.status} without the secret`);
  step("without the secret: 401");

  close();
  rmSync(home, { recursive: true, force: true });
  console.log(
    `\nE2E OK in ${((Date.now() - t0) / 1000).toFixed(1)}s: an agent bought "${item.title}" from ${SLUG} on testnet, sale ${saleId} paid on Impulsa, tx ${tx}`,
  );
}

main().catch((err) => {
  if (err instanceof AgentPOSError)
    console.error(`E2E FAILED ${err.code}: ${err.message}\nhint: ${err.hint}`, err.details ?? "");
  else console.error("E2E FAILED", err);
  process.exit(1);
});
