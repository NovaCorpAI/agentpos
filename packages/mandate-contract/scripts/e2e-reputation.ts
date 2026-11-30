/**
 * End to end on Stellar TESTNET: the buying agent has a public identity, the store checks it
 * before it sells, and the settled order leaves a reputation record anyone can tie to the
 * receipt.
 *
 *   agent:    registered in the Stellar 8004 identity registry, owned by the agent's key. Its
 *             public profile carries the limits of its mandate account and no personal data.
 *   store:    only sells to registered agents (`policy.agentRegistry.requireRegistered`).
 *   1.        an unregistered agent asks for a quote: refused, with a code it can act on.
 *   2.        another key claims the registered agent's id: refused.
 *   3.        the registered agent buys, paying from the mandate account: order in WooCommerce.
 *   4.        the store writes feedback to the reputation registry, signed with its receipt
 *             key, carrying the receipt's hash and the payment's transaction hash.
 *   5.        `agentpos receipt verify` checks the receipt against the network.
 *
 * Requirements: the demo store (`pnpm demo:up`, or DEMO_STORE_URL), a deployment
 * (`deploy:testnet`), AGENTPOS_FACILITATOR_API_KEY, and `pnpm build` (step 5 runs the CLI).
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Contract, Keypair, scValToNative } from "@stellar/stellar-sdk";
import {
  AgentPOSError,
  createLogger,
  encryptSecret,
  generateAndStoreKeypair,
  keysDir,
  scv,
  usdc,
  type CoreConfig,
  type UsdcMinor,
} from "@agentpos/core";
import { WooCommerceConnector } from "@agentpos/connectors";
import { BuyerService, SpendingLog, mandateSchema, type Profile } from "@agentpos/mcp-buyer";
import { scanSite } from "@agentpos/scanner";
import { SiteStorage, createAgentPOS } from "@agentpos/site";
import { Stellar8004, profileFromDataUri } from "@agentpos/stellar8004";
import { issueSession, revokeSession, submit, type MandateChain } from "../src/index.js";
import {
  STATE_FILE,
  chainFor,
  explorerTx,
  friendbot,
  fundingSource,
  loadConfig,
  readState,
  tokenContract,
  writeJson,
  type TestnetState,
} from "./testnet.js";

const WOO_URL = process.env.DEMO_STORE_URL ?? "http://localhost:8080";
const WOO_CK =
  process.env.AGENTPOS_WOO_CONSUMER_KEY ?? "ck_agentposdemo0000000000000000000000000000";
const WOO_CS =
  process.env.AGENTPOS_WOO_CONSUMER_SECRET ?? "cs_agentposdemo0000000000000000000000000000";
const ITEM_QUERY = process.env.E2E_ITEM ?? "sticker";
const DAY_IN_LEDGERS = 17_280;
const NETWORK = "stellar:testnet";
const CLI = fileURLToPath(new URL("../../site/bin/agentpos.js", import.meta.url));

const t0 = Date.now();
const step = (message: string): void =>
  console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${message}`);

async function balanceOf(chain: MandateChain, token: string, holder: string): Promise<bigint> {
  const account = await chain.server.getAccount(chain.payer.publicKey());
  const { TransactionBuilder, BASE_FEE, rpc } = await import("@stellar/stellar-sdk");
  const tx = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: chain.networkPassphrase,
  })
    .addOperation(new Contract(token).call("balance", scv.address(holder)))
    .setTimeout(60)
    .build();
  const sim = await chain.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error("cannot read the balance");
  return scValToNative(sim.result.retval) as bigint;
}

/** Tops the account up from the faucet-funded account when it cannot cover `needed`. */
async function ensureBalance(
  core: CoreConfig,
  chain: MandateChain,
  state: TestnetState,
  needed: bigint,
): Promise<void> {
  const balance = await balanceOf(chain, state.token, state.account);
  if (balance >= needed) return;
  const source = fundingSource(core, chain.payer);
  if (!source) {
    throw new Error(
      `The account holds ${balance} units and needs ${needed}. Set SMOKE_USDC_SOURCE_SECRET or fund ${state.account}.`,
    );
  }
  await submit(
    { ...chain, payer: source },
    new Contract(state.token).call(
      "transfer",
      scv.address(source.publicKey()),
      scv.address(state.account),
      scv.i128(needed - balance),
    ),
  );
  step(`account topped up to ${needed} units`);
}

/** The seller is a throwaway key of this deployment: a run gives the account its funds back. */
async function returnToAccount(
  chain: MandateChain,
  state: TestnetState,
  amount: bigint,
): Promise<void> {
  const seller = Keypair.fromSecret(state.sellerSecret);
  await submit(
    { ...chain, payer: seller },
    new Contract(state.token).call(
      "transfer",
      scv.address(seller.publicKey()),
      scv.address(state.account),
      scv.i128(amount),
    ),
  );
  step(`test funds recycled: ${amount} units from the seller back to the account`);
}

/** Funds a testnet account that does not exist yet. It only ever pays network fees. */
async function ensureFunded(chain: MandateChain, keypair: Keypair, what: string): Promise<void> {
  try {
    await chain.server.getAccount(keypair.publicKey());
  } catch {
    await friendbot(keypair);
    step(`${what} ${keypair.publicKey()} funded by friendbot (it pays network fees only)`);
  }
}

/** Writes a known key the way `agentpos-buyer init` keeps one: encrypted, under AGENTPOS_HOME. */
function storeKey(name: string, keypair: Keypair, passphrase: string): void {
  mkdirSync(keysDir(), { recursive: true });
  writeFileSync(
    join(keysDir(), `${name}.json`),
    JSON.stringify(encryptSecret(keypair.secret(), passphrase, keypair.publicKey())),
    { mode: 0o600 },
  );
}

function refusal(error: unknown): { code: string; status: unknown; message: string } {
  if (error instanceof AgentPOSError) {
    return { code: error.code, status: error.details?.status, message: error.message };
  }
  throw error;
}

async function main(): Promise<void> {
  const core = loadConfig();
  const asset = core.checkoutAsset;
  if (core.facilitatorApiKeys.length === 0) {
    throw new Error("facilitator API key missing (AGENTPOS_FACILITATOR_API_KEY)");
  }
  if (!existsSync(CLI)) throw new Error(`CLI not found at ${CLI}`);
  const state = readState() as TestnetState & { registryAgentId?: number };
  if (state.token !== tokenContract(core)) {
    throw new Error(
      `The deployment's session token is not ${asset}. Deploy and run with the same AGENTPOS_CHECKOUT_ASSET.`,
    );
  }
  const chain = chainFor(core, Keypair.fromSecret(state.payerSecret));
  const owner = {
    account: state.account,
    contextRuleId: 0,
    verifier: state.verifier,
    keys: [Keypair.fromSecret(state.ownerSecret)],
  };
  const sellerAddress = Keypair.fromSecret(state.sellerSecret).publicKey();
  const agent = Keypair.fromSecret(state.agentSecret);
  const registry = new Stellar8004({ network: NETWORK, rpcUrl: core.rpcUrl });

  // ---- seller side: a store that only sells to registered agents -----------------------
  const connector = new WooCommerceConnector({
    baseUrl: WOO_URL,
    consumerKey: WOO_CK,
    consumerSecret: WOO_CS,
    allowInsecureHttp: true,
  });
  const storage = new SiteStorage(":memory:");
  const gate = await createAgentPOS({
    site: {
      siteUrl: WOO_URL,
      displayName: "AgentPOS Demo Store",
      payTo: sellerAddress,
      platform: "woocommerce",
      woocommerce: { baseUrl: WOO_URL, allowInsecureHttp: true },
      stellar8004: { enabled: true },
      policy: { agentRegistry: { requireRegistered: true } },
    },
    core,
    connector,
    storage,
    logger: createLogger({ format: "pretty", sink: (line) => step(`site: ${line}`) }),
  });
  const feedback = gate.agentFeedback;
  const storeSigner = gate.receipts?.signer;
  if (!feedback || !storeSigner) throw new Error("the store did not start its feedback service");
  const scan = await scanSite({
    baseUrl: WOO_URL,
    connector,
    fetcher: { minIntervalMs: 0 },
    maxPages: 20,
  });
  storage.replaceDrafts(scan.drafts);
  for (const draft of scan.drafts) {
    if (draft.priceUsdcSuggested !== undefined) {
      gate.catalog.confirm(draft, draft.priceUsdcSuggested);
    }
  }
  const published = gate.catalog.publishAll();
  if (published.length === 0) throw new Error("nothing published; is the demo store seeded?");
  const { port, close } = await gate.serve(0, "127.0.0.1");
  const siteUrl = `http://127.0.0.1:${port}`;
  step(
    `store: ${published.length} items published, sidecar at ${siteUrl}; it only sells to agents registered in Stellar 8004`,
  );
  step(`store signs receipts and feedback with ${storeSigner}`);
  await ensureFunded(chain, Keypair.fromPublicKey(storeSigner), "store receipt key");

  const home = mkdtempSync(join(tmpdir(), "agentpos-e2e-reputation-"));
  process.env.AGENTPOS_HOME = home;
  const passphrase = randomBytes(24).toString("hex");
  storeKey("e2e-agent", agent, passphrase);
  const stranger = Keypair.fromPublicKey(
    generateAndStoreKeypair("e2e-stranger", passphrase).publicKey,
  );
  let session: number | undefined;
  try {
    const profileOf = (
      keyFile: string,
      address: string,
      extra: Partial<Profile> = {},
    ): Profile => ({
      name: keyFile,
      network: core.network,
      keyFile,
      address,
      mandate: mandateSchema.parse({
        maxPerTx: "100",
        maxTotal: "100",
        period: "day",
        allowedSellers: [new URL(siteUrl).host],
        allowPhysicalGoods: true,
        shippingAddressLocked: true,
      }),
      buyer: { email: "agent@example.com", name: "Agent Smith" },
      shipping: {
        name: "Agent Smith",
        line1: "1 Loop St",
        city: "Springfield",
        postalCode: "12345",
        country: "US",
      },
      sites: [siteUrl],
      createdAt: new Date().toISOString(),
      ...extra,
    });
    const spending = new SpendingLog(join(home, "spending.jsonl"));
    const buyerOf = (profile: Profile): BuyerService =>
      new BuyerService({
        profile,
        passphrase,
        core,
        spendingLog: spending,
        log: (message) => step(`buyer: ${message}`),
      });

    // ---- the agent's session on the mandate account ----------------------------------
    const offer = (
      await buyerOf(profileOf("e2e-agent", agent.publicKey())).searchOffers(ITEM_QUERY)
    )[0];
    if (!offer) throw new Error(`no offers for '${ITEM_QUERY}'`);
    const price: UsdcMinor = usdc(offer.price.amount);
    await ensureBalance(core, chain, state, price);
    const latest = await chain.server.getLatestLedger();
    const issued = await issueSession(chain, owner, {
      token: state.token,
      policy: state.policy,
      signers: [{ verifier: state.verifier, publicKey: agent.rawPublicKey() }],
      validUntilLedger: latest.sequence + DAY_IN_LEDGERS,
      mandate: {
        perPaymentCap: price,
        periodCap: price * 2n,
        periodLedgers: DAY_IN_LEDGERS,
        sellers: [sellerAddress],
      },
      name: "e2e reputation",
    });
    session = issued.contextRuleId;
    const mandateAccount = {
      account: state.account,
      verifier: state.verifier,
      sessionRule: session,
    };
    step(`owner issued session ${session} for agent key ${agent.publicKey()}`);

    // ---- the agent's public identity --------------------------------------------------
    await ensureFunded(chain, agent, "agent key");
    let known = state.registryAgentId;
    if (known !== undefined && !(await registry.controls(agent.publicKey(), known))) {
      known = undefined;
    }
    let agentId: number;
    if (known === undefined) {
      const registered = await buyerOf(
        profileOf("e2e-agent", agent.publicKey(), { mandateAccount }),
      ).registerAgent();
      agentId = registered.agentId;
      state.registryAgentId = agentId;
      writeJson(STATE_FILE, state);
      step(
        `REGISTERED agent ${agentId} in the Stellar 8004 identity registry, tx=${registered.txHash} ${explorerTx(registered.txHash)}`,
      );
    } else {
      agentId = known;
      step(`agent key is already agent ${agentId} in the Stellar 8004 identity registry`);
    }
    const onRegistry = await registry.getAgent(agentId);
    if (onRegistry?.owner !== agent.publicKey()) {
      throw new Error(`agent ${agentId} is not owned by the agent key`);
    }
    const publicProfile = onRegistry.uri ? profileFromDataUri(onRegistry.uri) : undefined;
    step(`agent ${agentId} public profile: ${JSON.stringify(publicProfile ?? onRegistry.uri)}`);
    if (JSON.stringify(publicProfile ?? "").includes("agent@example.com")) {
      throw new Error("the public profile carries the buyer's contact");
    }
    const entry = { network: NETWORK, agentId };

    // ---- 1. an unregistered agent is refused ------------------------------------------
    let refused: unknown;
    try {
      await buyerOf(profileOf("e2e-stranger", stranger.publicKey())).createCart(siteUrl, [
        { itemId: offer.id, quantity: 1 },
      ]);
    } catch (error) {
      refused = error;
    }
    if (refused === undefined) throw new Error("the store quoted for an unregistered agent");
    const first = refusal(refused);
    step(
      `REFUSED an unregistered agent: ${first.code} (HTTP ${String(first.status)}) | ${first.message}`,
    );
    if (first.code !== "POLICY_AGENT_NOT_REGISTERED") {
      throw new Error(`expected POLICY_AGENT_NOT_REGISTERED, got ${first.code}`);
    }

    // ---- 2. a key that claims someone else's agent is refused ------------------------
    refused = undefined;
    try {
      await buyerOf(
        profileOf("e2e-stranger", stranger.publicKey(), { agentRegistry: entry }),
      ).createCart(siteUrl, [{ itemId: offer.id, quantity: 1 }]);
    } catch (error) {
      refused = error;
    }
    if (refused === undefined) throw new Error("the store believed a borrowed agent id");
    const second = refusal(refused);
    step(
      `REFUSED a key claiming agent ${agentId}: ${second.code} (HTTP ${String(second.status)}) | ${second.message}`,
    );
    if (second.code !== "AGENT_REGISTRY_MISMATCH") {
      throw new Error(`expected AGENT_REGISTRY_MISMATCH, got ${second.code}`);
    }

    // ---- 3. the registered agent buys, paying from the mandate account ----------------
    const buyer = buyerOf(
      profileOf("e2e-agent", agent.publicKey(), { mandateAccount, agentRegistry: entry }),
    );
    const cart = await buyer.createCart(siteUrl, [{ itemId: offer.id, quantity: 1 }]);
    step(`cart ${cart.cartId} quoted for agent ${agentId}: ${cart.quote.total} ${asset}`);
    const result = await buyer.buy(siteUrl, cart.cartId);
    step(`PAID tx=${result.receipt.txHash} ${explorerTx(result.receipt.txHash)}`);
    if (result.receipt.payer !== state.account) {
      throw new Error(`the payer was ${result.receipt.payer}, not the mandate account`);
    }
    if (!result.order.externalOrderId) {
      throw new Error(`order not created in WooCommerce: ${JSON.stringify(result.order)}`);
    }
    step(`order ${result.orderId} -> WooCommerce #${result.order.externalOrderId}`);
    const receipt = gate.receipts?.forOrder(result.orderId).at(-1);
    if (!receipt) throw new Error("the store wrote no receipt for the order");
    step(`signed receipt ${receipt.hash}`);

    // ---- 4. the store writes feedback to the reputation registry ----------------------
    let job = feedback.forOrder(result.orderId);
    for (let attempt = 0; attempt < 30 && job?.status !== "sent"; attempt += 1) {
      // The first attempt started when the order settled. If the receipt key had no XLM yet it
      // failed, and the next one is due after the retry delay: ask for it now.
      await feedback.process(new Date(Date.now() + 2 * 3600_000));
      job = feedback.forOrder(result.orderId);
      if (job?.status === "failed") break;
    }
    if (job?.status !== "sent" || !job.feedbackTxHash) {
      throw new Error(`feedback was not written: ${JSON.stringify(job)}`);
    }
    step(
      `FEEDBACK tx=${job.feedbackTxHash} ${explorerTx(job.feedbackTxHash)} | record #${job.feedbackIndex} by ${job.author} about agent ${job.agentId}`,
    );
    const written = await registry.feedbackInTransaction(job.feedbackTxHash);
    if (
      written.feedback?.feedbackHash !== receipt.hash ||
      written.feedback.tag2 !== result.receipt.txHash
    ) {
      throw new Error(`the feedback does not carry the receipt: ${JSON.stringify(written)}`);
    }
    step(
      `the record carries the receipt hash ${written.feedback.feedbackHash} and the payment tx ${written.feedback.tag2}`,
    );

    // The same order, settled again, must not write a second record.
    const before = await registry.lastFeedbackIndex(agentId, storeSigner);
    feedback.enqueue(gate.checkout.getOrder(result.orderId), receipt);
    await feedback.process(new Date(Date.now() + 2 * 3600_000));
    const after = await registry.lastFeedbackIndex(agentId, storeSigner);
    if (after !== before) throw new Error("the same payment produced a second feedback record");
    step(`idempotent: processing the order again wrote nothing (still ${after} record(s))`);

    // ---- 5. anyone verifies the receipt against the network ---------------------------
    const receiptUrl = `${siteUrl}/agentpos/orders/${result.orderId}/receipt`;
    step(`$ agentpos receipt verify ${receiptUrl} --require-feedback`);
    // Not the sync variant: the sidecar answering the CLI runs in this same process.
    const { stdout: output } = await promisify(execFile)(
      process.execPath,
      [CLI, "receipt", "verify", receiptUrl, "--require-feedback"],
      { encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } },
    );
    console.log(output.trimEnd());
    if (!output.includes("RECEIPT VERIFIED")) throw new Error("the verifier did not pass");

    const summary = await registry.summary(agentId, { reviewers: [storeSigner] });
    step(
      `agent ${agentId} reputation from this store: ${summary.count} record(s), average ${Number(summary.value) / 10 ** summary.decimals}`,
    );

    await returnToAccount(chain, state, price);
    console.log(
      `\nE2E OK in ${((Date.now() - t0) / 1000).toFixed(1)}s: agent ${agentId} bought "${offer.title}" (WooCommerce order #${result.order.externalOrderId}, tx ${result.receipt.txHash}); feedback ${job.feedbackTxHash} carries receipt ${receipt.hash}; an unregistered agent was refused with ${first.code}`,
    );
  } finally {
    if (session !== undefined) {
      const revoked = await revokeSession(chain, owner, session);
      step(`owner revoked session ${session} in ${explorerTx(revoked.hash)}`);
    }
    close();
    rmSync(home, { recursive: true, force: true });
  }
}

main().catch((error: unknown) => {
  if (
    error instanceof AgentPOSError &&
    String(error.details?.facilitatorReason).includes("fee_exceeds_maximum")
  ) {
    console.error(
      "The facilitator refused the payment for its network fee. The first payment of a freshly deployed account costs more and sits at the facilitator's ceiling: run `pnpm e2e:mandate` once on this deployment, then this script again.",
    );
  }
  if (error instanceof AgentPOSError) {
    console.error(`E2E FAILED ${error.code}: ${error.message}\nhint: ${error.hint}`, error.details);
  } else {
    console.error("E2E FAILED", error);
  }
  process.exit(1);
});
