/**
 * Agent identity and reputation from a public registry (Stellar 8004).
 *
 * Two jobs, both optional for a store:
 *
 *  - Before quoting: an agent that names its registry id is believed only if the key that
 *    signed the request controls that agent on the network. A key cannot borrow the reputation
 *    of an agent it does not control. The facts read here feed the merchant policy.
 *  - After settling: the store writes feedback about the agent, carrying the hash of the
 *    signed receipt and the payment's transaction hash. Once per payment, with retries.
 *
 * The feedback is signed with the store's receipt key: the same key that signed the receipt
 * vouches for it on chain, so a reader can tie the two together without asking the store. That
 * key holds no payments (guardrail 1); it only needs a little XLM for network fees.
 */
import { AgentPOSError, silentLogger } from "@agentpos/core";
import type { AgentIdentityRecord, AgentRegistryRecord, Logger, Order } from "@agentpos/core";
import { requiresRegisteredAgent } from "@agentpos/policy";
import type { AgentRegistryPolicy } from "@agentpos/policy";
import type { Receipt } from "@agentpos/receipts";
import {
  AGENT_REGISTRY_ID_HEADER,
  ORDER_FEEDBACK_TAG,
  SETTLED_ORDER_VALUE,
  Stellar8004Error,
  parseAgentRegistryId,
} from "@agentpos/stellar8004";
import type {
  AgentRecord,
  FeedbackInput,
  FeedbackRecord,
  ReputationSummary,
  TransactionSigner,
} from "@agentpos/stellar8004";

/** The part of the registry client the store uses. Tests hand in a fake. */
export interface AgentRegistry {
  readonly network: string;
  getAgent(agentId: number): Promise<AgentRecord | undefined>;
  controls(address: string, agentId: number): Promise<boolean>;
  summary(agentId: number, options?: { reviewers?: string[] }): Promise<ReputationSummary>;
  findFeedback(
    agentId: number,
    author: string,
    match: { tag1?: string; tag2: string },
  ): Promise<FeedbackRecord | undefined>;
  giveFeedback(
    signer: TransactionSigner,
    input: FeedbackInput,
  ): Promise<{ txHash: string; feedbackIndex: number }>;
}

const CACHE_TTL_MS = 60_000;
const CACHE_MAX = 500;

export interface AgentRegistryCheckOptions {
  registry: AgentRegistry;
  rules: AgentRegistryPolicy;
  logger?: Logger;
}

/** Reads the registry for a request and decides what the store may believe about the agent. */
export class AgentRegistryCheck {
  private readonly registry: AgentRegistry;
  private readonly rules: AgentRegistryPolicy;
  private readonly logger: Logger;
  private readonly cache = new Map<string, { at: number; record: AgentRegistryRecord }>();

  constructor(options: AgentRegistryCheckOptions) {
    this.registry = options.registry;
    this.rules = options.rules;
    this.logger = options.logger ?? silentLogger;
  }

  /**
   * Returns the identity to record on the cart, with the registry entry when the claim holds.
   * A claim that does not hold is an error, whatever the policy: a store never records a
   * half-true identity. A registry that cannot be reached blocks the sale only when the
   * policy depends on it.
   */
  async resolve(
    claim: string | null | undefined,
    identity: AgentIdentityRecord,
    now: Date = new Date(),
  ): Promise<AgentIdentityRecord> {
    if (claim === null || claim === undefined || claim.trim() === "") return identity;
    const agentId = parseAgentRegistryId(claim);
    if (agentId === undefined) {
      throw new AgentPOSError(
        "AGENT_REGISTRY_MISMATCH",
        `${AGENT_REGISTRY_ID_HEADER} is not an agent id`,
        {
          hint: "Send the numeric id the Stellar 8004 identity registry assigned to the agent.",
        },
      );
    }
    if (!identity.agentKey) {
      throw new AgentPOSError(
        "AGENT_IDENTITY_REQUIRED",
        "A registry id only counts on a signed request",
        {
          hint: "Sign the cart request with the key that owns the agent in the registry, then send its id.",
          details: { agentId },
        },
      );
    }

    const cacheKey = `${agentId}:${identity.agentKey}`;
    const cached = this.cache.get(cacheKey);
    if (cached && now.getTime() - cached.at < CACHE_TTL_MS) {
      return { ...identity, registry: cached.record };
    }

    let agent: AgentRecord | undefined;
    let controls = false;
    let reputation: AgentRegistryRecord["reputation"];
    try {
      [agent, controls] = await Promise.all([
        this.registry.getAgent(agentId),
        this.registry.controls(identity.agentKey, agentId),
      ]);
      if (
        agent &&
        controls &&
        (this.rules.minFeedbackCount !== undefined || this.rules.minReputation !== undefined)
      ) {
        const summary = await this.registry.summary(agentId, {
          reviewers: this.rules.trustedReviewers,
        });
        reputation = { count: summary.count, value: summary.value, decimals: summary.decimals };
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (requiresRegisteredAgent(this.rules)) {
        throw new AgentPOSError(
          "AGENT_REGISTRY_UNAVAILABLE",
          "The agent registry could not be read, and this store needs it to sell",
          {
            hint: "Nothing was charged. Try again in a moment.",
            retryable: true,
            details: { agentId, reason },
          },
        );
      }
      // The policy does not depend on the registry: the sale goes on without the claim.
      this.logger.warn("agent.registry_unavailable", { agentId, reason });
      return identity;
    }

    if (!agent || !controls) {
      throw new AgentPOSError(
        "AGENT_REGISTRY_MISMATCH",
        agent
          ? `The key that signed this request does not control agent ${agentId}`
          : `Agent ${agentId} is not registered on ${this.registry.network}`,
        {
          hint: "Sign with the key that owns the agent (or its declared wallet), or drop the registry id.",
          details: { agentId, network: this.registry.network, agentKey: identity.agentKey },
        },
      );
    }

    const record: AgentRegistryRecord = {
      network: this.registry.network,
      agentId,
      owner: agent.owner,
      ...(reputation ? { reputation } : {}),
      checkedAt: now.toISOString(),
    };
    if (this.cache.size >= CACHE_MAX) this.cache.clear();
    this.cache.set(cacheKey, { at: now.getTime(), record });
    this.logger.info("agent.registry_confirmed", {
      agentId,
      agentKey: identity.agentKey,
      network: record.network,
      reputation: record.reputation,
    });
    return { ...identity, registry: record };
  }
}

// ---------------------------------------------------------------------------------------------

export const FEEDBACK_STATUSES = ["pending", "sent", "failed"] as const;
export type FeedbackStatus = (typeof FEEDBACK_STATUSES)[number];

/** One feedback record the store owes, or has written, for one settled payment. */
export interface FeedbackJob {
  /** The payment this feedback is about. The key: one job per payment, ever. */
  paymentTxHash: string;
  orderId: string;
  network: string;
  agentId: number;
  /** Hash of the signed receipt the feedback carries. */
  receiptHash: string;
  /** Key that writes the feedback: the store's receipt signer. */
  author: string;
  status: FeedbackStatus;
  attempts: number;
  /** Transaction that wrote the feedback (or the last one sent, while still pending). */
  feedbackTxHash?: string | undefined;
  feedbackIndex?: number | undefined;
  lastError?: { code: string; message: string } | undefined;
  nextAttemptAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface FeedbackStore {
  /** Returns false when a job for this payment already exists. */
  insert(job: FeedbackJob): boolean;
  update(job: FeedbackJob): void;
  get(paymentTxHash: string): FeedbackJob | undefined;
  byOrder(orderId: string): FeedbackJob | undefined;
  /** Pending jobs whose next attempt is due, oldest first. */
  due(now: Date, limit: number): FeedbackJob[];
  list(options?: { status?: FeedbackStatus; limit?: number }): FeedbackJob[];
}

export class MemoryFeedbackStore implements FeedbackStore {
  private readonly jobs = new Map<string, FeedbackJob>();
  insert(job: FeedbackJob): boolean {
    if (this.jobs.has(job.paymentTxHash)) return false;
    this.jobs.set(job.paymentTxHash, job);
    return true;
  }
  update(job: FeedbackJob): void {
    this.jobs.set(job.paymentTxHash, job);
  }
  get(paymentTxHash: string): FeedbackJob | undefined {
    return this.jobs.get(paymentTxHash);
  }
  byOrder(orderId: string): FeedbackJob | undefined {
    return [...this.jobs.values()].find((job) => job.orderId === orderId);
  }
  due(now: Date, limit: number): FeedbackJob[] {
    return [...this.jobs.values()]
      .filter((job) => job.status === "pending" && job.nextAttemptAt <= now.toISOString())
      .sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1))
      .slice(0, limit);
  }
  list(options: { status?: FeedbackStatus; limit?: number } = {}): FeedbackJob[] {
    return [...this.jobs.values()]
      .filter((job) => !options.status || job.status === options.status)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1))
      .slice(0, options.limit ?? 200);
  }
}

/**
 * A transaction is valid for 60 seconds. Waiting longer than that before a retry means the
 * earlier attempt has either landed (and is found in the registry) or can no longer land, so
 * a retry never writes the same feedback twice.
 */
const MIN_RETRY_MS = 90_000;
const MAX_RETRY_MS = 60 * 60_000;

export function retryDelayMs(attempts: number): number {
  return Math.min(MIN_RETRY_MS * 2 ** Math.max(0, attempts - 1), MAX_RETRY_MS);
}

export interface AgentFeedbackOptions {
  registry: AgentRegistry;
  /** The store's receipt key, as a transaction signer. */
  signer: TransactionSigner;
  store: FeedbackStore;
  /** Public URL prefix of the store's AgentPOS routes, e.g. https://shop.example/agentpos */
  receiptsBaseUrl: string;
  /** The store's public URL: the endpoint the feedback is about. */
  siteUrl: string;
  logger?: Logger;
  /** After this many failed attempts a job stops retrying. */
  maxAttempts?: number;
  /**
   * Called when a record needs a person: it failed for good, or it has failed
   * `ATTENTION_AFTER_ATTEMPTS` times and is still being retried (an unfunded key, usually).
   */
  onAttention?: (job: FeedbackJob, hint: string | undefined) => void;
}

/** Failed attempts after which a record that is still retrying is reported once. */
export const ATTENTION_AFTER_ATTEMPTS = 3;

export class AgentFeedbackService {
  private readonly logger: Logger;
  private readonly maxAttempts: number;
  /** One writer at a time: the registry numbers feedback per author. */
  private running: Promise<FeedbackJob[]> | undefined;

  constructor(private readonly opts: AgentFeedbackOptions) {
    this.logger = opts.logger ?? silentLogger;
    this.maxAttempts = opts.maxAttempts ?? 8;
  }

  get author(): string {
    return this.opts.signer.publicKey;
  }

  /**
   * Records that feedback is owed for a settled order. Idempotent by payment hash: settling
   * the same payment twice queues nothing new. Returns undefined when the order earns no
   * feedback (the agent named no registry entry, or paid on another network).
   */
  enqueue(order: Order, receipt: Receipt, now: Date = new Date()): FeedbackJob | undefined {
    const registry = order.agent?.registry;
    const payment = order.payment;
    if (!registry || !payment) return undefined;
    if (registry.network !== this.opts.registry.network || payment.network !== registry.network) {
      return undefined;
    }
    // The registry's tag holds 64 characters: a Stellar transaction hash, and nothing longer.
    if (!/^[0-9a-f]{64}$/.test(payment.txHash)) return undefined;
    const existing = this.opts.store.get(payment.txHash);
    if (existing) return existing;
    const at = now.toISOString();
    const job: FeedbackJob = {
      paymentTxHash: payment.txHash,
      orderId: order.id,
      network: registry.network,
      agentId: registry.agentId,
      receiptHash: receipt.hash,
      author: this.author,
      status: "pending",
      attempts: 0,
      nextAttemptAt: at,
      createdAt: at,
      updatedAt: at,
    };
    if (!this.opts.store.insert(job)) return this.opts.store.get(payment.txHash);
    this.logger.info("feedback.queued", {
      orderId: order.id,
      agentId: job.agentId,
      paymentTxHash: job.paymentTxHash,
      receiptHash: job.receiptHash,
    });
    return job;
  }

  forOrder(orderId: string): FeedbackJob | undefined {
    return this.opts.store.byOrder(orderId);
  }

  list(options?: { status?: FeedbackStatus; limit?: number }): FeedbackJob[] {
    return this.opts.store.list(options);
  }

  /** How many records wait to be written, and how many gave up. For `/health`. */
  counts(): { pending: number; failed: number } {
    return {
      pending: this.opts.store.list({ status: "pending", limit: 1000 }).length,
      failed: this.opts.store.list({ status: "failed", limit: 1000 }).length,
    };
  }

  /** Writes the feedback that is due. Concurrent calls share one run. */
  process(now: Date = new Date()): Promise<FeedbackJob[]> {
    this.running ??= this.run(now).finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async run(now: Date): Promise<FeedbackJob[]> {
    const done: FeedbackJob[] = [];
    for (const job of this.opts.store.due(now, 20)) done.push(await this.attempt(job, now));
    return done;
  }

  private async attempt(job: FeedbackJob, now: Date): Promise<FeedbackJob> {
    const { registry, signer, store } = this.opts;
    const save = (changes: Partial<FeedbackJob>): FeedbackJob => {
      const next = { ...job, ...changes, updatedAt: new Date().toISOString() };
      store.update(next);
      return next;
    };
    try {
      // The registry is the source of truth: an earlier attempt may have landed after we
      // stopped waiting for it, or before a crash. A first attempt has nothing to look for, so
      // it skips the walk through the store's earlier feedback about this agent.
      const existing =
        job.attempts > 0
          ? await registry.findFeedback(job.agentId, signer.publicKey, {
              tag1: ORDER_FEEDBACK_TAG,
              tag2: job.paymentTxHash,
            })
          : undefined;
      if (existing) {
        const sent = save({ status: "sent", feedbackIndex: existing.index, lastError: undefined });
        this.logger.info("feedback.already_on_chain", {
          orderId: job.orderId,
          agentId: job.agentId,
          feedbackIndex: existing.index,
          feedbackTxHash: sent.feedbackTxHash,
        });
        return sent;
      }
      // Written down before sending: if the process dies after the transaction leaves, the
      // next run knows an attempt was made and asks the registry first.
      save({ attempts: job.attempts + 1 });
      const written = await registry.giveFeedback(signer, {
        agentId: job.agentId,
        value: SETTLED_ORDER_VALUE,
        valueDecimals: 0,
        tag1: ORDER_FEEDBACK_TAG,
        tag2: job.paymentTxHash,
        endpoint: this.opts.siteUrl,
        feedbackUri: `${this.opts.receiptsBaseUrl}/receipts/${job.receiptHash}`,
        feedbackHash: job.receiptHash,
      });
      const sent = save({
        status: "sent",
        attempts: job.attempts + 1,
        feedbackTxHash: written.txHash,
        feedbackIndex: written.feedbackIndex,
        lastError: undefined,
      });
      this.logger.info("feedback.written", {
        orderId: job.orderId,
        agentId: job.agentId,
        paymentTxHash: job.paymentTxHash,
        receiptHash: job.receiptHash,
        feedbackTxHash: written.txHash,
        feedbackIndex: written.feedbackIndex,
      });
      return sent;
    } catch (error) {
      const attempts = job.attempts + 1;
      const known = error instanceof Stellar8004Error ? error : undefined;
      const lastError = {
        code: known?.code ?? "UNEXPECTED",
        message: error instanceof Error ? error.message : String(error),
      };
      // The contract said no (the agent is gone, or the store's key owns it): asking again
      // gets the same answer. Everything else is worth another try, up to the limit.
      const final = known?.code === "REGISTRY_REJECTED" || attempts >= this.maxAttempts;
      const next = save({
        status: final ? "failed" : "pending",
        attempts,
        lastError,
        ...(known?.txHash ? { feedbackTxHash: known.txHash } : {}),
        nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempts)).toISOString(),
      });
      if (final || attempts === ATTENTION_AFTER_ATTEMPTS) {
        try {
          this.opts.onAttention?.(next, known?.hint);
        } catch {
          // Reporting must not break the queue.
        }
      }
      this.logger[final ? "error" : "warn"](
        final ? "feedback.failed" : "feedback.retry_scheduled",
        {
          orderId: job.orderId,
          agentId: job.agentId,
          attempts,
          ...lastError,
          hint: known?.hint,
          nextAttemptAt: final ? undefined : next.nextAttemptAt,
        },
      );
      return next;
    }
  }
}

/** What a store says about the feedback of an order, next to the receipt it hands out. */
export function feedbackView(job: FeedbackJob | undefined):
  | {
      registry: "stellar8004";
      network: string;
      agentId: number;
      author: string;
      status: FeedbackStatus;
      paymentTxHash: string;
      receiptHash: string;
      txHash?: string;
      index?: number;
    }
  | undefined {
  if (!job) return undefined;
  return {
    registry: "stellar8004",
    network: job.network,
    agentId: job.agentId,
    author: job.author,
    status: job.status,
    paymentTxHash: job.paymentTxHash,
    receiptHash: job.receiptHash,
    ...(job.status === "sent" && job.feedbackTxHash ? { txHash: job.feedbackTxHash } : {}),
    ...(job.feedbackIndex !== undefined ? { index: job.feedbackIndex } : {}),
  };
}
