/**
 * `agentpos receipt verify`: a receipt holds up only when its signature, its chain, the payment
 * on the ledger and the feedback on the registry all agree. Each test breaks one of them.
 */
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { MemoryReceiptStore, ReceiptChain } from "@agentpos/receipts";
import type { Receipt, ReceiptDraft } from "@agentpos/receipts";
import { ORDER_FEEDBACK_TAG, Stellar8004Error } from "@agentpos/stellar8004";
import type { FeedbackCall, TransactionLookup } from "@agentpos/stellar8004";
import { parseEvidence, verifyEvidence } from "./receipt-verify.js";
import type { EvidenceRegistry, FeedbackPointer } from "./receipt-verify.js";

const payTo = Keypair.random().publicKey();
const agentKey = Keypair.random().publicKey();
const PAYMENT_TX = "ab".repeat(32);
const FEEDBACK_TX = "cd".repeat(32);
const AGENT_ID = 167;

function draft(overrides: Partial<ReceiptDraft> = {}): ReceiptDraft {
  return {
    event: "order.settled",
    at: "2026-11-30T12:00:00.000Z",
    order: { id: "ord_1", cartId: "cart_1", status: "paid", externalOrderId: "woo-1" },
    terms: {
      lines: [
        {
          itemId: "mug",
          title: "Ceramic Mug",
          quantity: 1,
          unitPriceMinor: "30000000",
          lineTotalMinor: "30000000",
        },
      ],
      totalMinor: "30000000",
      payTo,
      network: "stellar:testnet",
      asset: "USDC",
      assetAddress: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    },
    policy: { decision: "allowed", evaluatedAt: "2026-11-30T11:59:00.000Z" },
    agent: { authenticated: true, attested: false, agentKey },
    payment: {
      txHash: PAYMENT_TX,
      network: "stellar:testnet",
      asset: "USDC",
      amountMinor: "30000000",
      ts: "2026-11-30T12:00:00.000Z",
    },
    adapterVersion: "test-1",
    ...overrides,
  } as ReceiptDraft;
}

function settledReceipt(): { receipt: Receipt; chain: ReceiptChain } {
  const chain = new ReceiptChain({
    store: new MemoryReceiptStore(),
    signerSecret: Keypair.random().secret(),
    storeName: "Test Shop",
    storeUrl: "https://shop.test",
  });
  return { receipt: chain.append(draft()) as Receipt, chain };
}

/** Horizon, as far as the payment check reads it. */
function horizon(credit: { account: string; amount: string } | undefined): typeof globalThis.fetch {
  return (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.endsWith("/effects?limit=200")) {
      return Response.json({
        _embedded: {
          records: credit ? [{ type: "account_credited", asset_code: "USDC", ...credit }] : [],
        },
      });
    }
    return Response.json({
      successful: true,
      ledger: 6_005_943,
      created_at: "2026-11-30T12:00:00Z",
    });
  }) as typeof globalThis.fetch;
}

/** The registry holding one feedback record for the receipt, with knobs to make it wrong. */
function registryFor(
  receipt: Receipt,
  changes: Partial<FeedbackCall> & { revoked?: boolean } = {},
) {
  const { revoked, ...callChanges } = changes;
  const call: FeedbackCall = {
    registry: "CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55",
    author: receipt.body.store.signer,
    agentId: AGENT_ID,
    value: "100",
    valueDecimals: 0,
    tag1: ORDER_FEEDBACK_TAG,
    tag2: PAYMENT_TX,
    endpoint: "https://shop.test",
    feedbackUri: `https://shop.test/agentpos/receipts/${receipt.hash}`,
    feedbackHash: receipt.hash,
    ...callChanges,
  };
  const registry: EvidenceRegistry = {
    network: "stellar:testnet",
    async findFeedback(agentId, author, match) {
      if (agentId !== AGENT_ID || author !== call.author || match.tag2 !== call.tag2) {
        return undefined;
      }
      return {
        agentId,
        author,
        index: 1,
        value: "100",
        valueDecimals: 0,
        tag1: ORDER_FEEDBACK_TAG,
        tag2: call.tag2,
        revoked: revoked === true,
      };
    },
    async feedbackInTransaction(txHash): Promise<TransactionLookup> {
      return txHash === FEEDBACK_TX
        ? { found: true, successful: true, feedback: call, source: "rpc" }
        : { found: false, successful: false, feedback: undefined, source: "none" };
    },
    async controls(address, agentId) {
      return address === agentKey && agentId === AGENT_ID;
    },
  };
  return () => registry;
}

const pointer = (receipt: Receipt, changes: Partial<FeedbackPointer> = {}): FeedbackPointer => ({
  network: "stellar:testnet",
  agentId: AGENT_ID,
  author: receipt.body.store.signer,
  status: "sent",
  paymentTxHash: PAYMENT_TX,
  receiptHash: receipt.hash,
  txHash: FEEDBACK_TX,
  index: 1,
  ...changes,
});

const credited = horizon({ account: payTo, amount: "3.0000000" });

describe("agentpos receipt verify", () => {
  it("verifies a receipt whose payment and feedback are both on the network", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt), source: "test" },
      { fetchImpl: credited, registryFor: registryFor(receipt) },
    );
    expect(report.ok).toBe(true);
    expect(report.payment.result?.confirmed).toBe(true);
    expect(report.feedback).toMatchObject({
      checked: true,
      level: "receipt-hash",
      agentId: AGENT_ID,
      index: 1,
      agentKeyControlsAgent: true,
    });
  });

  it("fails a receipt edited after it was signed, before it looks at any network", async () => {
    const { receipt } = settledReceipt();
    const edited = structuredClone(receipt);
    (edited.body.terms as { totalMinor: string }).totalMinor = "1";
    const report = await verifyEvidence(
      { receipts: [edited], feedback: pointer(receipt), source: "test" },
      { fetchImpl: credited, registryFor: registryFor(receipt) },
    );
    expect(report.ok).toBe(false);
    expect(report.receipts[0]?.issues[0]?.code).toBe("RECEIPT_TAMPERED");
  });

  it("fails when the feedback on the registry carries another receipt's hash", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt), source: "test" },
      { fetchImpl: credited, registryFor: registryFor(receipt, { feedbackHash: "ee".repeat(32) }) },
    );
    expect(report.ok).toBe(false);
    expect(report.feedback.issues?.map((i) => i.code)).toEqual(["FEEDBACK_HASH_MISMATCH"]);
  });

  it("fails when the feedback was written by a key other than the receipt's signer", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt), source: "test" },
      {
        fetchImpl: credited,
        registryFor: registryFor(receipt, { author: Keypair.random().publicKey() }),
      },
    );
    expect(report.ok).toBe(false);
    expect(report.feedback.issues?.map((i) => i.code)).toContain("FEEDBACK_AUTHOR_MISMATCH");
  });

  it("fails when the store revoked the feedback", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt), source: "test" },
      { fetchImpl: credited, registryFor: registryFor(receipt, { revoked: true }) },
    );
    expect(report.ok).toBe(false);
    expect(report.feedback.issues?.map((i) => i.code)).toEqual(["FEEDBACK_REVOKED"]);
  });

  it("fails when the ledger shows no such payment, even with the feedback in place", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt), source: "test" },
      { fetchImpl: horizon(undefined), registryFor: registryFor(receipt) },
    );
    expect(report.ok).toBe(false);
    expect(report.payment.result?.confirmed).toBe(false);
    expect(report.feedback.level).toBe("receipt-hash");
  });

  it("does not accept a record that only matches the payment as proof of the receipt", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt, { txHash: undefined }), source: "test" },
      { fetchImpl: credited, registryFor: registryFor(receipt) },
    );
    expect(report.feedback.level).toBe("payment");
    expect(report.ok).toBe(false);
  });

  it("passes a receipt with no feedback pointer, and says the feedback was not checked", async () => {
    const { receipt } = settledReceipt();
    const evidence = { receipts: [receipt], source: "test" };
    const options = { fetchImpl: credited, registryFor: registryFor(receipt) };
    const report = await verifyEvidence(evidence, options);
    expect(report.ok).toBe(true);
    expect(report.feedback.checked).toBe(false);
    expect((await verifyEvidence(evidence, { ...options, requireFeedback: true })).ok).toBe(false);
  });

  it("finds the feedback from an agent id and a transaction given by hand", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], source: "test" },
      {
        fetchImpl: credited,
        registryFor: registryFor(receipt),
        agentId: AGENT_ID,
        feedbackTx: FEEDBACK_TX,
        requireFeedback: true,
      },
    );
    expect(report.ok).toBe(true);
  });

  it("reports feedback the store has not written yet as pending, not as a failure", async () => {
    const { receipt } = settledReceipt();
    const evidence = {
      receipts: [receipt],
      feedback: pointer(receipt, { status: "pending", txHash: undefined }),
      source: "test",
    };
    const options = { fetchImpl: credited, registryFor: registryFor(receipt) };
    const report = await verifyEvidence(evidence, options);
    expect(report.feedback.checked).toBe(false);
    expect(report.feedback.reason).toContain("pending");
    expect(report.ok).toBe(true);
    expect((await verifyEvidence(evidence, { ...options, requireFeedback: true })).ok).toBe(false);
  });

  it("reports an unreachable registry as unknown, with the reason, and does not pass", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt), source: "test" },
      {
        fetchImpl: credited,
        registryFor: () => {
          throw new Stellar8004Error(
            "RPC_URL_REQUIRED",
            "mainnet needs an RPC URL",
            "Pass --rpc-url.",
          );
        },
      },
    );
    expect(report.feedback.checked).toBe(false);
    expect(report.feedback.reason).toContain("RPC_URL_REQUIRED");
    expect(report.feedback.reason).toContain("Pass --rpc-url.");
    expect(report.feedback.issues).toBeUndefined();
    expect(report.ok).toBe(false);
  });

  it("checks signature and chain only when asked to stay offline", async () => {
    const { receipt } = settledReceipt();
    const report = await verifyEvidence(
      { receipts: [receipt], feedback: pointer(receipt), source: "test" },
      {
        offline: true,
        fetchImpl: () => Promise.reject(new Error("the network was touched")),
        registryFor: () => {
          throw new Error("the registry was touched");
        },
      },
    );
    expect(report.ok).toBe(true);
    expect(report.payment.checked).toBe(false);
    expect(report.feedback.checked).toBe(false);
  });
});

describe("the chain among the receipts given", () => {
  function three() {
    const { chain } = settledReceipt();
    chain.append(draft({ order: { id: "ord_2", cartId: "cart_2", status: "paid" } }));
    chain.append(draft({ order: { id: "ord_3", cartId: "cart_3", status: "paid" } }));
    return chain.list();
  }

  it("accepts consecutive receipts that link, and counts a gap without failing", async () => {
    const [first, second, third] = three() as [Receipt, Receipt, Receipt];
    const linked = await verifyEvidence(
      { receipts: [first, second, third], source: "test" },
      { offline: true },
    );
    expect(linked.chain).toMatchObject({ ok: true, gaps: 0 });
    const gapped = await verifyEvidence(
      { receipts: [first, third], source: "test" },
      { offline: true },
    );
    expect(gapped.chain).toMatchObject({ ok: true, gaps: 1 });
    expect(gapped.ok).toBe(true);
  });

  it("fails receipts signed by two different stores", async () => {
    const [first] = three() as [Receipt];
    const other = settledReceipt().chain;
    other.append(draft());
    const second = other.list()[1] as Receipt;
    const report = await verifyEvidence(
      { receipts: [first, second], source: "test" },
      { offline: true },
    );
    expect(report.chain.ok).toBe(false);
    expect(report.chain.issues.map((i) => i.code)).toContain("CHAIN_SIGNER_CHANGED");
  });
});

describe("reading evidence", () => {
  it("accepts what a store hands out, a bare receipt and a list", () => {
    const { receipt } = settledReceipt();
    const feedback = pointer(receipt);
    expect(parseEvidence({ receipts: [receipt], feedback }, "a").feedback).toEqual(feedback);
    expect(parseEvidence({ receipt, feedback }, "b").receipts).toEqual([receipt]);
    expect(parseEvidence(receipt, "c").receipts).toEqual([receipt]);
    expect(parseEvidence([receipt], "d").receipts).toEqual([receipt]);
  });

  it("refuses something that holds no receipt", () => {
    expect(() => parseEvidence({ hello: "world" }, "e")).toThrowError(
      expect.objectContaining({ code: "RECEIPT_UNVERIFIABLE" }),
    );
  });
});
