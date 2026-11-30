/**
 * Probe on Stellar TESTNET, with throwaway keys funded by friendbot: every call this package
 * makes, against the live registries. It answers the question the week-1 spike left open:
 * do the registries work through plain contract calls, without the vendor SDK?
 */
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { Stellar8004, Stellar8004Error, keypairSigner } from "../src/index.js";

const registry = new Stellar8004({ network: "stellar:testnet" });
const log = (label: string, value: unknown): void =>
  console.log(`${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);

async function fund(address: string): Promise<void> {
  const response = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
  if (!response.ok) throw new Error(`friendbot answered ${response.status}`);
}

const known = Number(process.env.PROBE_AGENT_ID ?? 167);
log(`agent ${known}`, await registry.getAgent(known));
log(`agent ${known} summary`, await registry.summary(known));
log("agent 4000000000", (await registry.getAgent(4_000_000_000)) ?? "not registered");

const owner = Keypair.random();
const store = Keypair.random();
await Promise.all([fund(owner.publicKey()), fund(store.publicKey())]);

const registered = await registry.register(
  keypairSigner(owner.secret()),
  `data:application/json;base64,${Buffer.from(JSON.stringify({ type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1", name: "AgentPOS probe agent" })).toString("base64")}`,
);
log("registered", registered);
log("controls (owner)", await registry.controls(owner.publicKey(), registered.agentId));
log("controls (store)", await registry.controls(store.publicKey(), registered.agentId));

const paymentTx = createHash("sha256").update("probe payment").digest("hex");
const receiptHash = createHash("sha256").update("probe receipt").digest("hex");
const feedback = await registry.giveFeedback(keypairSigner(store.secret()), {
  agentId: registered.agentId,
  value: 100,
  tag1: "agentpos.order",
  tag2: paymentTx,
  endpoint: "https://store.example",
  feedbackUri: `https://store.example/agentpos/receipts/${receiptHash}`,
  feedbackHash: receiptHash,
});
log("feedback", feedback);
log(
  "found by tag",
  await registry.findFeedback(registered.agentId, store.publicKey(), { tag2: paymentTx }),
);
log("in transaction", await registry.feedbackInTransaction(feedback.txHash));
log("summary", await registry.summary(registered.agentId, { reviewers: [store.publicKey()] }));
log("summary, every author", await registry.summary(registered.agentId));

try {
  await registry.giveFeedback(keypairSigner(owner.secret()), {
    agentId: registered.agentId,
    value: 100,
    feedbackHash: receiptHash,
  });
  throw new Error("the registry accepted feedback from the agent's own owner");
} catch (error) {
  if (!(error instanceof Stellar8004Error)) throw error;
  log("self feedback refused", error.toJSON());
}
console.log("PROBE OK");
