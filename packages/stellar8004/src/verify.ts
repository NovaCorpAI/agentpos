/**
 * Does the network agree that a store left feedback for this receipt?
 *
 * Two independent facts are checked, because the registry keeps them in two places:
 *
 *  1. State. The reputation registry stores each feedback record with its two tags. A store
 *     that follows the AgentPOS convention puts the payment's transaction hash in `tag2`, so
 *     the record can be found by walking the store's feedback about the agent. This read never
 *     expires.
 *  2. Transaction. The receipt's hash travels as `feedback_hash`, which the registry takes as
 *     an argument but does not keep in its state (as in ERC-8004). It is read from the
 *     transaction that wrote the feedback, so this half needs that transaction's hash.
 *
 * Nothing here trusts the store: its only input is where to look.
 */
import type { FeedbackCall, FeedbackRecord, TransactionLookup } from "./client.js";

/** The two reads the check needs. `Stellar8004` provides them; so can a test double. */
export interface FeedbackReader {
  readonly network: string;
  findFeedback(
    agentId: number,
    author: string,
    match: { tag1?: string; tag2: string },
  ): Promise<FeedbackRecord | undefined>;
  feedbackInTransaction(txHash: string): Promise<TransactionLookup>;
  /** Reads one record by its index. Used to skip the walk when the index is known. */
  readFeedback?(
    agentId: number,
    author: string,
    index: number,
  ): Promise<FeedbackRecord | undefined>;
}

/** `tag1` of the feedback an AgentPOS store writes for a settled order. */
export const ORDER_FEEDBACK_TAG = "agentpos.order";

export interface ReceiptLink {
  /** SHA-256 of the receipt's canonical body, lowercase hex. */
  receiptHash: string;
  /** Key that signed the receipt. The feedback must be authored by the same key. */
  storeSigner: string;
  agentId: number;
  /** Hash of the payment the receipt records. */
  paymentTxHash: string;
  /** Hash of the transaction that wrote the feedback, when known. */
  feedbackTxHash?: string | undefined;
  /**
   * Where the record is said to be among the signer's feedback about the agent. A hint: it is
   * read first, and believed only if it names this payment. Otherwise the records are walked.
   */
  feedbackIndex?: number | undefined;
}

export const RECEIPT_LINK_ISSUES = [
  "FEEDBACK_NOT_FOUND",
  "FEEDBACK_REVOKED",
  "FEEDBACK_TX_NOT_FOUND",
  "FEEDBACK_TX_FAILED",
  "FEEDBACK_TX_NOT_FEEDBACK",
  "FEEDBACK_AUTHOR_MISMATCH",
  "FEEDBACK_AGENT_MISMATCH",
  "FEEDBACK_PAYMENT_MISMATCH",
  "FEEDBACK_HASH_MISMATCH",
] as const;
export type ReceiptLinkIssueCode = (typeof RECEIPT_LINK_ISSUES)[number];

export interface ReceiptLinkResult {
  /**
   * - `receipt-hash`: the feedback on chain carries this receipt's hash. The full proof.
   * - `payment`: the store's feedback about this payment exists, but without the feedback
   *   transaction the receipt hash could not be compared.
   * - `none`: no usable link.
   */
  level: "receipt-hash" | "payment" | "none";
  issues: Array<{ code: ReceiptLinkIssueCode; message: string }>;
  /** The record in the registry's state, when found. */
  record?: FeedbackRecord;
  /** The call read from the feedback transaction, when one was given and found. */
  call?: FeedbackCall;
}

export async function verifyReceiptFeedback(
  registry: FeedbackReader,
  link: ReceiptLink,
): Promise<ReceiptLinkResult> {
  const issues: ReceiptLinkResult["issues"] = [];
  const add = (code: ReceiptLinkIssueCode, message: string): void => {
    issues.push({ code, message });
  };

  let record: FeedbackRecord | undefined;
  if (link.feedbackIndex !== undefined && registry.readFeedback) {
    const hinted = await registry.readFeedback(link.agentId, link.storeSigner, link.feedbackIndex);
    if (hinted?.tag1 === ORDER_FEEDBACK_TAG && hinted.tag2 === link.paymentTxHash) record = hinted;
  }
  record ??= await registry.findFeedback(link.agentId, link.storeSigner, {
    tag1: ORDER_FEEDBACK_TAG,
    tag2: link.paymentTxHash,
  });
  if (!record) {
    add(
      "FEEDBACK_NOT_FOUND",
      `The registry holds no feedback by ${link.storeSigner} about agent ${link.agentId} for payment ${link.paymentTxHash}`,
    );
  } else if (record.revoked) {
    add("FEEDBACK_REVOKED", `Feedback #${record.index} exists, and its author revoked it`);
  }

  let call: FeedbackCall | undefined;
  let hashConfirmed = false;
  if (link.feedbackTxHash !== undefined) {
    const lookup = await registry.feedbackInTransaction(link.feedbackTxHash);
    if (!lookup.found) {
      add("FEEDBACK_TX_NOT_FOUND", `No transaction ${link.feedbackTxHash} on ${registry.network}`);
    } else if (!lookup.successful) {
      add("FEEDBACK_TX_FAILED", `Transaction ${link.feedbackTxHash} failed on chain`);
    } else if (!lookup.feedback) {
      add(
        "FEEDBACK_TX_NOT_FEEDBACK",
        `Transaction ${link.feedbackTxHash} does not write feedback to the reputation registry`,
      );
    } else {
      call = lookup.feedback;
      const before = issues.length;
      if (call.author !== link.storeSigner) {
        add(
          "FEEDBACK_AUTHOR_MISMATCH",
          `The feedback was written by ${call.author}, not by the receipt's signer ${link.storeSigner}`,
        );
      }
      if (call.agentId !== link.agentId) {
        add(
          "FEEDBACK_AGENT_MISMATCH",
          `The feedback is about agent ${call.agentId}, not agent ${link.agentId}`,
        );
      }
      if (call.tag2 !== link.paymentTxHash) {
        add(
          "FEEDBACK_PAYMENT_MISMATCH",
          `The feedback names payment ${call.tag2}, not ${link.paymentTxHash}`,
        );
      }
      if (call.feedbackHash !== link.receiptHash) {
        add(
          "FEEDBACK_HASH_MISMATCH",
          `The feedback carries hash ${call.feedbackHash}, not the receipt's ${link.receiptHash}`,
        );
      }
      hashConfirmed = issues.length === before;
    }
  }

  const level = issues.length > 0 ? "none" : hashConfirmed ? "receipt-hash" : "payment";
  return {
    level,
    issues,
    ...(record ? { record } : {}),
    ...(call ? { call } : {}),
  };
}
