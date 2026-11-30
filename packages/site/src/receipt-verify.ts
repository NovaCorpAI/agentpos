/**
 * `agentpos receipt verify`: everything a third party can check about a receipt, holding only
 * the JSON and a network connection. No store database, no token, no account.
 *
 *  1. Signature: each receipt hashes to what it states and is signed by the key it names.
 *  2. Chain: the receipts given belong to one chain, by one signer, linked where they are
 *     consecutive.
 *  3. Payment: the ledger shows the payment the receipt records.
 *  4. Feedback: the Stellar 8004 reputation registry holds feedback about the buying agent,
 *     written by the receipt's signer, carrying this receipt's hash.
 *
 * Steps 3 and 4 read public endpoints. The store's own answer is used only as a pointer to
 * where the feedback is; what is believed is what the network says.
 */
import { readFileSync } from "node:fs";
import { AgentPOSError } from "@agentpos/core";
import { verifyPaymentOnChain, verifyReceipt } from "@agentpos/receipts";
import type { OnChainResult, Receipt, VerificationIssue } from "@agentpos/receipts";
import { Stellar8004, Stellar8004Error, verifyReceiptFeedback } from "@agentpos/stellar8004";
import type { FeedbackReader, ReceiptLinkResult } from "@agentpos/stellar8004";

/** Where a store says its feedback for a receipt lives. Untrusted: it only says where to look. */
export interface FeedbackPointer {
  network?: string | undefined;
  agentId?: number | undefined;
  author?: string | undefined;
  status?: string | undefined;
  paymentTxHash?: string | undefined;
  receiptHash?: string | undefined;
  txHash?: string | undefined;
  index?: number | undefined;
}

export interface Evidence {
  receipts: unknown[];
  feedback?: FeedbackPointer | undefined;
  /** Where it was read from, for the report. */
  source: string;
}

/** The part of the registry client the verifier needs. Tests hand in a fake. */
export interface EvidenceRegistry extends FeedbackReader {
  controls(address: string, agentId: number): Promise<boolean>;
}

export interface VerifyEvidenceOptions {
  /** Skip the two network checks. */
  offline?: boolean | undefined;
  /** Agent id to look for, when the evidence carries no pointer. */
  agentId?: number | undefined;
  /** Transaction that wrote the feedback, when the evidence carries no pointer. */
  feedbackTx?: string | undefined;
  /** Fail when the feedback cannot be confirmed, even if the store published no pointer. */
  requireFeedback?: boolean | undefined;
  /** Soroban RPC to read the registry from. Required on mainnet. */
  rpcUrl?: string | undefined;
  fetchImpl?: typeof globalThis.fetch | undefined;
  /** Tests only. */
  registryFor?: ((network: string) => EvidenceRegistry) | undefined;
}

export interface EvidenceReport {
  source: string;
  receipts: Array<{
    seq?: number;
    hash?: string;
    event?: string;
    valid: boolean;
    issues: VerificationIssue[];
  }>;
  chain: {
    ok: boolean;
    signer?: string;
    /** Pairs of receipts that are not consecutive: the link between them cannot be checked. */
    gaps: number;
    issues: Array<{ code: string; message: string }>;
  };
  payment: { checked: boolean; reason?: string; result?: OnChainResult };
  feedback: {
    checked: boolean;
    /** Why it was not checked, or what is missing. */
    reason?: string;
    network?: string;
    agentId?: number;
    author?: string;
    txHash?: string;
    level?: ReceiptLinkResult["level"];
    issues?: ReceiptLinkResult["issues"];
    index?: number;
    /** The key the receipt names as the buyer's still controls the agent in the registry. */
    agentKeyControlsAgent?: boolean;
  };
  /** True when nothing that was checked failed, and everything required was checked. */
  ok: boolean;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Accepts the shapes a store hands out, or a bare receipt, or a list of receipts. */
export function parseEvidence(raw: unknown, source: string): Evidence {
  if (Array.isArray(raw)) return { receipts: raw, source };
  if (isObject(raw)) {
    const feedback = isObject(raw.feedback) ? (raw.feedback as FeedbackPointer) : undefined;
    if (Array.isArray(raw.receipts)) return { receipts: raw.receipts, feedback, source };
    if (isObject(raw.receipt)) return { receipts: [raw.receipt], feedback, source };
    if (isObject(raw.body)) return { receipts: [raw], source };
  }
  throw new AgentPOSError("RECEIPT_UNVERIFIABLE", `No receipt found in ${source}`, {
    hint: "Pass a receipt JSON file, or the URL of an order's receipt (…/agentpos/orders/<id>/receipt).",
  });
}

/** Reads evidence from a file path or an http(s) URL. */
export async function loadEvidence(
  source: string,
  fetchImpl: typeof globalThis.fetch = globalThis.fetch,
): Promise<Evidence> {
  if (/^https?:\/\//i.test(source)) {
    let response: Response;
    try {
      response = await fetchImpl(source, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new AgentPOSError("RECEIPT_UNVERIFIABLE", `Could not fetch ${source}`, {
        hint: "Check the URL, or save the receipt to a file and pass the file.",
        retryable: true,
        details: { reason: error instanceof Error ? error.message : String(error) },
      });
    }
    if (!response.ok) {
      throw new AgentPOSError("RECEIPT_NOT_FOUND", `${source} answered ${response.status}`, {
        hint: "Receipts are written when a payment settles; check the order id.",
      });
    }
    return parseEvidence(await response.json(), source);
  }
  let text: string;
  try {
    text = readFileSync(source, "utf8");
  } catch {
    throw new AgentPOSError("RECEIPT_NOT_FOUND", `Cannot read ${source}`, {
      hint: "Pass a receipt JSON file, or the URL of an order's receipt.",
    });
  }
  try {
    return parseEvidence(JSON.parse(text), source);
  } catch (error) {
    if (error instanceof AgentPOSError) throw error;
    throw new AgentPOSError("RECEIPT_UNVERIFIABLE", `${source} is not JSON`, {
      hint: "Pass the receipt exactly as the store handed it out.",
    });
  }
}

export async function verifyEvidence(
  evidence: Evidence,
  options: VerifyEvidenceOptions = {},
): Promise<EvidenceReport> {
  // 1. Each receipt on its own terms.
  const checked = evidence.receipts.map((candidate) => {
    const result = verifyReceipt(candidate);
    const receipt = isObject(candidate) ? (candidate as Partial<Receipt>) : undefined;
    return {
      candidate,
      valid: result.valid,
      issues: result.issues,
      seq: receipt?.body?.seq,
      hash: receipt?.hash,
      event: receipt?.body?.event,
    };
  });
  const valid = checked.filter((r) => r.valid).map((r) => r.candidate as Receipt);

  // 2. The chain, as far as the receipts given allow. A store hands out the receipts of one
  //    order, which need not be neighbours in its chain: a gap is reported, not held against it.
  const ordered = [...valid].sort((a, b) => a.body.seq - b.body.seq);
  const chainIssues: EvidenceReport["chain"]["issues"] = [];
  let gaps = 0;
  for (let i = 1; i < ordered.length; i += 1) {
    const previous = ordered[i - 1] as Receipt;
    const current = ordered[i] as Receipt;
    if (current.body.store.signer !== previous.body.store.signer) {
      chainIssues.push({
        code: "CHAIN_SIGNER_CHANGED",
        message: `Receipts ${previous.body.seq} and ${current.body.seq} are signed by different keys`,
      });
    }
    if (current.body.seq === previous.body.seq + 1) {
      if (current.body.prev !== previous.hash) {
        chainIssues.push({
          code: "CHAIN_LINK_BROKEN",
          message: `Receipt ${current.body.seq} does not point at receipt ${previous.body.seq}`,
        });
      }
    } else if (current.body.seq === previous.body.seq) {
      chainIssues.push({
        code: "CHAIN_LINK_BROKEN",
        message: `Two receipts claim position ${current.body.seq}`,
      });
    } else {
      gaps += 1;
    }
  }
  const signer = ordered[0]?.body.store.signer;
  const chain = {
    ok: chainIssues.length === 0,
    ...(signer ? { signer } : {}),
    gaps,
    issues: chainIssues,
  };

  const settled = ordered.filter((r) => r.body.event === "order.settled").at(-1);
  const report: EvidenceReport = {
    source: evidence.source,
    receipts: checked.map(({ candidate: _candidate, ...rest }) => ({
      valid: rest.valid,
      issues: rest.issues,
      ...(rest.seq !== undefined ? { seq: rest.seq } : {}),
      ...(rest.hash !== undefined ? { hash: rest.hash } : {}),
      ...(rest.event !== undefined ? { event: rest.event } : {}),
    })),
    chain,
    payment: { checked: false },
    feedback: { checked: false },
    ok: false,
  };
  const offlineOk = checked.length > 0 && checked.every((r) => r.valid) && chain.ok;

  if (options.offline) {
    report.payment.reason = "offline";
    report.feedback.reason = "offline";
    report.ok = offlineOk && !options.requireFeedback;
    return report;
  }
  if (!settled?.body.payment) {
    const reason = "no settled order among these receipts";
    report.payment.reason = reason;
    report.feedback.reason = reason;
    report.ok = offlineOk && !options.requireFeedback;
    return report;
  }

  // 3. The payment, on the ledger.
  const payment = settled.body.payment;
  const onChain = await verifyPaymentOnChain(settled, {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  });
  report.payment = { checked: true, result: onChain };

  // 4. The feedback, on the registry.
  const pointer = evidence.feedback;
  const agentId = options.agentId ?? pointer?.agentId;
  const feedbackTx = options.feedbackTx ?? pointer?.txHash;
  let feedbackOk = !options.requireFeedback;
  if (!payment.network.startsWith("stellar:")) {
    report.feedback.reason = `the payment settled on ${payment.network}, which has no Stellar 8004 registry`;
  } else if (agentId === undefined) {
    report.feedback.reason =
      "the store published no feedback for this order (the agent named no registry entry); pass --agent <id> to look anyway";
  } else if (
    feedbackTx === undefined &&
    pointer?.status !== undefined &&
    pointer.status !== "sent"
  ) {
    report.feedback = {
      checked: false,
      network: payment.network,
      agentId,
      reason: `the store reports its feedback for this order as '${pointer.status}': not on the registry yet`,
    };
  } else {
    try {
      const registry = options.registryFor
        ? options.registryFor(payment.network)
        : new Stellar8004({ network: payment.network, rpcUrl: options.rpcUrl });
      const link = await verifyReceiptFeedback(registry, {
        receiptHash: settled.hash,
        storeSigner: settled.body.store.signer,
        agentId,
        paymentTxHash: payment.txHash,
        feedbackTxHash: feedbackTx,
        feedbackIndex: pointer?.index,
      });
      const agentKey = settled.body.agent?.agentKey;
      report.feedback = {
        checked: true,
        network: payment.network,
        agentId,
        author: settled.body.store.signer,
        ...(feedbackTx ? { txHash: feedbackTx } : {}),
        level: link.level,
        issues: link.issues,
        ...(link.record ? { index: link.record.index } : {}),
        ...(agentKey ? { agentKeyControlsAgent: await registry.controls(agentKey, agentId) } : {}),
      };
      // A store that pointed at feedback, or a caller that asked for it, gets held to it. The
      // receipt hash is the proof: a record that only matches the payment is not enough.
      feedbackOk = link.level === "receipt-hash";
    } catch (error) {
      if (!(error instanceof Stellar8004Error)) throw error;
      // The registry could not be asked. That is "unknown", never "invalid": the report says
      // why, and it does not pass, because nothing was confirmed.
      report.feedback = {
        checked: false,
        network: payment.network,
        agentId,
        reason: `the registry could not be read (${error.code}): ${error.message}. ${error.hint}`,
      };
      feedbackOk = false;
    }
  }

  report.ok = offlineOk && onChain.confirmed && feedbackOk;
  return report;
}
