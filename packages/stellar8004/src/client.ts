/**
 * Client for the Stellar 8004 identity and reputation registries (ERC-8004 on Soroban, by
 * Trion Labs). It speaks to the contracts directly through Soroban RPC with
 * `@stellar/stellar-sdk`, and everything it takes and returns is plain data: addresses,
 * numbers, hex strings. No SDK object crosses this boundary, so the caller's SDK version
 * never has to match ours.
 *
 * Zero custody: a write is signed by a `TransactionSigner` the caller holds. This package
 * never stores a key.
 */
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import { Stellar8004Error, contractErrorName, type RegistryName } from "./errors.js";
import { networkProfile, type NetworkProfile, type Registries } from "./networks.js";

/** The registries cap a tag at 64 characters: exactly a transaction hash in hex. */
export const MAX_TAG_LENGTH = 64;
export const MAX_URI_LENGTH = 8192;

/** Any account works as the source of a simulation; this one is the SDK's own convention. */
const SIMULATION_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";
const CLIENTS_PAGE = 50;

/** Signs a transaction envelope (base64 XDR) and returns it signed, also as base64 XDR. */
export interface TransactionSigner {
  publicKey: string;
  signTransaction(envelopeXdr: string, networkPassphrase: string): Promise<string> | string;
}

/** A signer over a local secret seed. The seed stays in the caller's process. */
export function keypairSigner(secret: string): TransactionSigner {
  const keypair = Keypair.fromSecret(secret);
  return {
    publicKey: keypair.publicKey(),
    signTransaction(envelopeXdr, networkPassphrase) {
      const tx = TransactionBuilder.fromXDR(envelopeXdr, networkPassphrase);
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

export interface Stellar8004Options {
  /** CAIP-2 network: `stellar:testnet` or `stellar:pubnet`. */
  network: string;
  /** Soroban RPC endpoint. Required on mainnet; testnet has a public default. */
  rpcUrl?: string | undefined;
  /** Writes on mainnet are refused unless this is true. Reads never need it. */
  allowMainnet?: boolean | undefined;
  /** Other deployments of the same contracts (a local network, a fork). */
  registries?: Partial<Registries> | undefined;
  /** Tests only: a ready RPC server. */
  server?: rpc.Server | undefined;
  fetchImpl?: typeof globalThis.fetch | undefined;
  /** How long to wait for a sent transaction: attempts times interval. Default 60 x 1 s. */
  pollAttempts?: number | undefined;
  pollIntervalMs?: number | undefined;
  /**
   * Inclusion fee of a write, in stroops. By default it follows the network: the 99th
   * percentile of recent Soroban inclusion fees, never under {@link MIN_INCLUSION_FEE} and
   * never over `maxInclusionFee`.
   */
  inclusionFee?: number | undefined;
  /** Ceiling of the inclusion fee, in stroops. Default {@link MAX_INCLUSION_FEE}. */
  maxInclusionFee?: number | undefined;
}

/**
 * The network's base fee is not enough for a contract call on mainnet: when recent calls bid
 * more (seen on 2026-12-05: median 200 stroops against a base of 100), a transaction at the
 * base fee is accepted by the RPC and never included, and it expires. Writes bid what the
 * network is asking, inside these bounds: 0.0001 XLM at least, 0.01 XLM at most.
 */
export const MIN_INCLUSION_FEE = 1_000;
export const MAX_INCLUSION_FEE = 100_000;

export interface AgentRecord {
  agentId: number;
  /** Address that owns the agent's token in the identity registry. */
  owner: string;
  /** The wallet the owner declared for the agent, when there is one. */
  wallet: string | undefined;
  /** Where the agent's public profile lives, when the owner set one. */
  uri: string | undefined;
}

export interface ReputationSummary {
  /** Feedback records counted (revoked ones are not). */
  count: number;
  /** Average value as an integer; divide by 10^decimals. A string, because it is an i128. */
  value: string;
  decimals: number;
  /** Feedback authors the summary was computed over. */
  reviewers: string[];
}

export interface FeedbackRecord {
  agentId: number;
  author: string;
  index: number;
  value: string;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  revoked: boolean;
}

export interface FeedbackInput {
  agentId: number;
  /** Integer value; with `valueDecimals` 0, 100 reads as "100 out of 100". */
  value: bigint | number;
  valueDecimals?: number;
  tag1?: string;
  tag2?: string;
  /** The endpoint the feedback is about (for a store: its own URL). */
  endpoint?: string;
  /** Where the evidence can be fetched. */
  feedbackUri?: string;
  /** 32-byte hash of the evidence, lowercase hex. */
  feedbackHash: string;
}

/** A `give_feedback` call as it was sent, read back from a transaction. */
export interface FeedbackCall {
  registry: string;
  author: string;
  agentId: number;
  value: string;
  valueDecimals: number;
  tag1: string;
  tag2: string;
  endpoint: string;
  feedbackUri: string;
  /** Lowercase hex. */
  feedbackHash: string;
}

export interface TransactionLookup {
  found: boolean;
  successful: boolean;
  /** The first `give_feedback` call to this network's reputation registry, if any. */
  feedback: FeedbackCall | undefined;
  ledger?: number;
  closedAt?: string;
  source: "rpc" | "horizon" | "none";
}

const u32 = (value: number): xdr.ScVal => nativeToScVal(value, { type: "u32" });
const u64 = (value: number | bigint): xdr.ScVal => nativeToScVal(value, { type: "u64" });
const i128 = (value: number | bigint): xdr.ScVal => nativeToScVal(value, { type: "i128" });
const str = (value: string): xdr.ScVal => nativeToScVal(value, { type: "string" });
const addr = (value: string): xdr.ScVal => new Address(value).toScVal();

function assertAgentId(agentId: number): void {
  if (!Number.isInteger(agentId) || agentId < 0 || agentId > 0xffffffff) {
    throw new Stellar8004Error(
      "INVALID_INPUT",
      `'${String(agentId)}' is not an agent id`,
      "Agent ids are non-negative integers assigned by the identity registry.",
    );
  }
}

function assertAddress(value: string, what: string): void {
  try {
    new Address(value);
  } catch {
    throw new Stellar8004Error(
      "INVALID_INPUT",
      `${what} '${value}' is not a Stellar address`,
      "Use a G... account or a C... contract address.",
    );
  }
}

function assertTag(value: string, what: string): void {
  if (value.length > MAX_TAG_LENGTH) {
    throw new Stellar8004Error(
      "INVALID_INPUT",
      `${what} is ${value.length} characters long`,
      `The registry accepts at most ${MAX_TAG_LENGTH}.`,
    );
  }
}

function contractCodeOf(text: string): number | undefined {
  const match = /Error\(Contract, #(\d+)\)/.exec(text);
  return match ? Number(match[1]) : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Reads the first `give_feedback` call to `registry` out of a transaction envelope. */
export function decodeFeedbackCall(
  envelope: xdr.TransactionEnvelope | string,
  registry: string,
): FeedbackCall | undefined {
  const env =
    typeof envelope === "string" ? xdr.TransactionEnvelope.fromXDR(envelope, "base64") : envelope;
  let operations: xdr.Operation[];
  switch (env.switch().name) {
    case "envelopeTypeTx":
      operations = env.v1().tx().operations();
      break;
    case "envelopeTypeTxFeeBump":
      operations = env.feeBump().tx().innerTx().v1().tx().operations();
      break;
    default:
      return undefined;
  }
  for (const operation of operations) {
    const body = operation.body();
    if (body.switch().name !== "invokeHostFunction") continue;
    const fn = body.invokeHostFunctionOp().hostFunction();
    if (fn.switch().name !== "hostFunctionTypeInvokeContract") continue;
    const call = fn.invokeContract();
    if (Address.fromScAddress(call.contractAddress()).toString() !== registry) continue;
    if (call.functionName().toString() !== "give_feedback") continue;
    const args = call.args();
    if (args.length !== 9) continue;
    const native = args.map((arg) => scValToNative(arg) as unknown);
    return {
      registry,
      author: String(native[0]),
      agentId: Number(native[1]),
      value: String(native[2]),
      valueDecimals: Number(native[3]),
      tag1: String(native[4]),
      tag2: String(native[5]),
      endpoint: String(native[6]),
      feedbackUri: String(native[7]),
      feedbackHash: Buffer.from(native[8] as Uint8Array).toString("hex"),
    };
  }
  return undefined;
}

export class Stellar8004 {
  readonly profile: NetworkProfile;
  readonly registries: Registries;
  private readonly server: rpc.Server;
  private readonly allowMainnet: boolean;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly pollAttempts: number;
  private readonly pollIntervalMs: number;
  private readonly fixedInclusionFee: number | undefined;
  private readonly maxInclusionFee: number;

  constructor(options: Stellar8004Options) {
    this.profile = networkProfile(options.network);
    this.registries = { ...this.profile.registries, ...options.registries };
    this.allowMainnet = options.allowMainnet === true;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.pollAttempts = options.pollAttempts ?? 60;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.fixedInclusionFee = options.inclusionFee;
    this.maxInclusionFee = options.maxInclusionFee ?? MAX_INCLUSION_FEE;
    if (options.server) {
      this.server = options.server;
    } else {
      const url = options.rpcUrl ?? this.profile.defaultRpcUrl;
      if (!url) {
        throw new Stellar8004Error(
          "RPC_URL_REQUIRED",
          `${this.profile.network} needs an explicit Soroban RPC URL`,
          "Pass rpcUrl with your mainnet RPC provider.",
        );
      }
      this.server = new rpc.Server(url, { allowHttp: url.startsWith("http://") });
    }
  }

  get network(): string {
    return this.profile.network;
  }

  // ---- reads: no key, anyone can repeat them --------------------------------------------

  /** The agent as the identity registry has it, or undefined when no such agent exists. */
  async getAgent(agentId: number): Promise<AgentRecord | undefined> {
    assertAgentId(agentId);
    const owner = scValToNative(await this.read("identity", "find_owner", [u32(agentId)])) as
      string | null | undefined;
    if (!owner) return undefined;
    const [uri, wallet] = await Promise.all([
      this.read("identity", "agent_uri", [u32(agentId)]).then(
        (value) => scValToNative(value) as string,
        (error: unknown) => {
          // No URI set is a normal state of a registered agent, not a failure.
          if (error instanceof Stellar8004Error && error.code === "REGISTRY_REJECTED") {
            return undefined;
          }
          throw error;
        },
      ),
      this.read("identity", "get_agent_wallet", [u32(agentId)]).then(
        (value) => (scValToNative(value) as string | null | undefined) ?? undefined,
      ),
    ]);
    return { agentId, owner, wallet, uri: uri || undefined };
  }

  /**
   * True when `address` speaks for the agent: it owns the agent's token, is approved for it,
   * or is the wallet the owner declared. This is what makes a claimed agent id believable: a
   * key can only borrow the reputation of agents it controls.
   */
  async controls(address: string, agentId: number): Promise<boolean> {
    assertAgentId(agentId);
    assertAddress(address, "Address");
    const authorized = scValToNative(
      await this.read("identity", "is_authorized_or_owner", [addr(address), u32(agentId)]),
    ) as boolean;
    if (authorized) return true;
    const wallet = scValToNative(
      await this.read("identity", "get_agent_wallet", [u32(agentId)]),
    ) as string | null | undefined;
    return wallet === address;
  }

  /** Addresses that have written feedback about the agent. */
  async reviewers(agentId: number, limit = 200): Promise<string[]> {
    assertAgentId(agentId);
    const all: string[] = [];
    for (let start = 0; all.length < limit; start += CLIENTS_PAGE) {
      const page = scValToNative(
        await this.read("reputation", "get_clients_paginated", [
          u32(agentId),
          u32(start),
          u32(CLIENTS_PAGE),
        ]),
      ) as string[];
      all.push(...page);
      if (page.length < CLIENTS_PAGE) break;
    }
    return all.slice(0, limit);
  }

  /**
   * The agent's reputation summary over the feedback written by `reviewers`. The registry
   * computes it per list of authors on purpose: whose word counts is the reader's decision.
   * Without a list, every author on record is counted, which anyone can inflate by writing
   * feedback from fresh accounts; a store that gates sales on reputation should name the
   * authors it trusts.
   */
  async summary(
    agentId: number,
    options: { reviewers?: string[]; tag1?: string; tag2?: string } = {},
  ): Promise<ReputationSummary> {
    assertAgentId(agentId);
    const reviewers =
      options.reviewers && options.reviewers.length > 0
        ? options.reviewers
        : await this.reviewers(agentId);
    for (const reviewer of reviewers) assertAddress(reviewer, "Reviewer");
    if (reviewers.length === 0) return { count: 0, value: "0", decimals: 0, reviewers };
    const result = scValToNative(
      await this.read("reputation", "get_summary", [
        u32(agentId),
        xdr.ScVal.scvVec(reviewers.map(addr)),
        str(options.tag1 ?? ""),
        str(options.tag2 ?? ""),
      ]),
    ) as { count: bigint; summary_value: bigint; summary_value_decimals: number };
    return {
      count: Number(result.count),
      value: result.summary_value.toString(),
      decimals: Number(result.summary_value_decimals),
      reviewers,
    };
  }

  /** Index of the last feedback `author` wrote about the agent; 0 when there is none. */
  async lastFeedbackIndex(agentId: number, author: string): Promise<number> {
    assertAgentId(agentId);
    assertAddress(author, "Author");
    return Number(
      scValToNative(
        await this.read("reputation", "get_last_index", [u32(agentId), addr(author)]),
      ) as bigint,
    );
  }

  async readFeedback(
    agentId: number,
    author: string,
    index: number,
  ): Promise<FeedbackRecord | undefined> {
    assertAgentId(agentId);
    assertAddress(author, "Author");
    try {
      const data = scValToNative(
        await this.read("reputation", "read_feedback", [u32(agentId), addr(author), u64(index)]),
      ) as {
        is_revoked: boolean;
        tag1: string;
        tag2: string;
        value: bigint;
        value_decimals: number;
      };
      return {
        agentId,
        author,
        index,
        value: data.value.toString(),
        valueDecimals: Number(data.value_decimals),
        tag1: data.tag1,
        tag2: data.tag2,
        revoked: data.is_revoked,
      };
    } catch (error) {
      if (error instanceof Stellar8004Error && error.code === "REGISTRY_REJECTED") return undefined;
      throw error;
    }
  }

  /**
   * Looks for the feedback `author` wrote about the agent with these tags, newest first.
   * It reads the registry's state, so it works long after RPC nodes have dropped the
   * transaction that wrote it. `maxScan` bounds the walk back.
   */
  async findFeedback(
    agentId: number,
    author: string,
    match: { tag1?: string; tag2: string },
    maxScan = 500,
  ): Promise<FeedbackRecord | undefined> {
    const last = await this.lastFeedbackIndex(agentId, author);
    for (let index = last; index >= 1 && last - index < maxScan; index -= 1) {
      const record = await this.readFeedback(agentId, author, index);
      if (!record) continue;
      if (record.tag2 !== match.tag2) continue;
      if (match.tag1 !== undefined && record.tag1 !== match.tag1) continue;
      return record;
    }
    return undefined;
  }

  /**
   * Fetches a transaction and reads the `give_feedback` call it carries, if any. Tries the
   * RPC first and falls back to Horizon, which keeps transactions for much longer.
   */
  async feedbackInTransaction(txHash: string): Promise<TransactionLookup> {
    if (!/^[0-9a-f]{64}$/.test(txHash)) {
      throw new Stellar8004Error(
        "INVALID_INPUT",
        `'${txHash}' is not a transaction hash`,
        "A transaction hash is 64 lowercase hex characters.",
      );
    }
    let rpcError: unknown;
    try {
      const tx = await this.server.getTransaction(txHash);
      if (tx.status !== rpc.Api.GetTransactionStatus.NOT_FOUND) {
        return {
          found: true,
          successful: tx.status === rpc.Api.GetTransactionStatus.SUCCESS,
          feedback: decodeFeedbackCall(tx.envelopeXdr, this.registries.reputation),
          ledger: tx.ledger,
          closedAt: new Date(Number(tx.createdAt) * 1000).toISOString(),
          source: "rpc",
        };
      }
    } catch (error) {
      rpcError = error;
    }
    try {
      const response = await this.fetchImpl(`${this.profile.horizonUrl}/transactions/${txHash}`, {
        signal: AbortSignal.timeout(10_000),
      });
      if (response.status === 404) {
        return { found: false, successful: false, feedback: undefined, source: "none" };
      }
      if (!response.ok) throw new Error(`Horizon answered ${response.status}`);
      const body = (await response.json()) as {
        successful?: boolean;
        envelope_xdr?: string;
        ledger?: number;
        created_at?: string;
      };
      return {
        found: true,
        successful: body.successful === true,
        feedback: body.envelope_xdr
          ? decodeFeedbackCall(body.envelope_xdr, this.registries.reputation)
          : undefined,
        ...(body.ledger !== undefined ? { ledger: body.ledger } : {}),
        ...(body.created_at ? { closedAt: body.created_at } : {}),
        source: "horizon",
      };
    } catch (error) {
      throw new Stellar8004Error(
        "REGISTRY_UNAVAILABLE",
        `Could not look up transaction ${txHash}: ${messageOf(rpcError ?? error)}`,
        "Neither the RPC nor Horizon answered. Try again later.",
        { cause: error },
      );
    }
  }

  // ---- writes: signed by the caller's own key -------------------------------------------

  /**
   * Registers an agent owned by the signer. `agentUri` is public and permanent: put no
   * personal data in it.
   */
  async register(
    signer: TransactionSigner,
    agentUri: string,
  ): Promise<{ agentId: number; txHash: string }> {
    if (agentUri.length === 0 || agentUri.length > MAX_URI_LENGTH) {
      throw new Stellar8004Error(
        "INVALID_INPUT",
        `The agent URI must be between 1 and ${MAX_URI_LENGTH} characters`,
        "Use an https URL, an ipfs URI or a data:application/json URI.",
      );
    }
    const sent = await this.invoke(signer, "identity", "register_with_uri", [
      addr(signer.publicKey),
      str(agentUri),
    ]);
    if (!sent.returnValue) {
      throw new Stellar8004Error(
        "TRANSACTION_FAILED",
        "The registry returned no agent id",
        `Look the transaction up: ${this.profile.explorerTx(sent.txHash)}`,
      );
    }
    return { agentId: Number(scValToNative(sent.returnValue)), txHash: sent.txHash };
  }

  /**
   * Writes feedback about an agent, authored by the signer. The registry refuses feedback
   * from the agent's own owner (`SelfFeedback`).
   *
   * `feedbackIndex` is read right after the transaction confirms. An author that writes
   * about the same agent from two processes at once could read the other's index, so keep
   * one writer per author.
   */
  async giveFeedback(
    signer: TransactionSigner,
    input: FeedbackInput,
  ): Promise<{ txHash: string; feedbackIndex: number }> {
    assertAgentId(input.agentId);
    const tag1 = input.tag1 ?? "";
    const tag2 = input.tag2 ?? "";
    assertTag(tag1, "tag1");
    assertTag(tag2, "tag2");
    if (!/^[0-9a-f]{64}$/.test(input.feedbackHash)) {
      throw new Stellar8004Error(
        "INVALID_INPUT",
        "feedbackHash must be 32 bytes in lowercase hex",
        "Pass the SHA-256 of the evidence, for example a receipt's hash.",
      );
    }
    const uri = input.feedbackUri ?? "";
    if (uri.length > MAX_URI_LENGTH) {
      throw new Stellar8004Error(
        "INVALID_INPUT",
        `The feedback URI is ${uri.length} characters long`,
        `The registry accepts at most ${MAX_URI_LENGTH}.`,
      );
    }
    const sent = await this.invoke(signer, "reputation", "give_feedback", [
      addr(signer.publicKey),
      u32(input.agentId),
      i128(input.value),
      u32(input.valueDecimals ?? 0),
      str(tag1),
      str(tag2),
      str(input.endpoint ?? ""),
      str(uri),
      xdr.ScVal.scvBytes(Buffer.from(input.feedbackHash, "hex")),
    ]);
    return {
      txHash: sent.txHash,
      feedbackIndex: await this.lastFeedbackIndex(input.agentId, signer.publicKey),
    };
  }

  // ---- plumbing ---------------------------------------------------------------------------

  private rejected(registry: RegistryName, method: string, detail: string): Stellar8004Error {
    const contractCode = contractCodeOf(detail);
    const contractError =
      contractCode === undefined ? undefined : contractErrorName(registry, contractCode);
    return new Stellar8004Error(
      "REGISTRY_REJECTED",
      `The ${registry} registry refused ${method}${contractError ? `: ${contractError}` : ""}${contractCode !== undefined ? ` (contract error ${contractCode})` : ""}`,
      contractCode === undefined
        ? detail.slice(0, 400)
        : "The call reached the registry and the contract refused it; retrying the same call will not help.",
      {
        ...(contractCode !== undefined ? { contractCode } : {}),
        ...(contractError !== undefined ? { contractError } : {}),
      },
    );
  }

  /** What a write bids to be included: what the network asks, inside the configured bounds. */
  private async inclusionFee(): Promise<string> {
    if (this.fixedInclusionFee !== undefined) return String(this.fixedInclusionFee);
    let asked = MIN_INCLUSION_FEE;
    try {
      const stats = await this.server.getFeeStats();
      asked = Math.max(asked, Number(stats.sorobanInclusionFee.p99) || 0);
    } catch {
      // An RPC without fee stats: bid the floor, which is ten times the base fee.
    }
    return String(Math.min(asked, Math.max(this.maxInclusionFee, MIN_INCLUSION_FEE)));
  }

  private async simulate(
    source: Account,
    registry: RegistryName,
    method: string,
    args: xdr.ScVal[],
    fee: string = BASE_FEE,
  ) {
    const tx = new TransactionBuilder(source, {
      fee,
      networkPassphrase: this.profile.networkPassphrase,
    })
      .addOperation(new Contract(this.registries[registry]).call(method, ...args))
      .setTimeout(60)
      .build();
    let simulation: rpc.Api.SimulateTransactionResponse;
    try {
      simulation = await this.server.simulateTransaction(tx);
    } catch (error) {
      throw new Stellar8004Error(
        "REGISTRY_UNAVAILABLE",
        `Could not reach the Soroban RPC: ${messageOf(error)}`,
        "Check the RPC URL and try again.",
        { cause: error },
      );
    }
    if (rpc.Api.isSimulationError(simulation))
      throw this.rejected(registry, method, simulation.error);
    return { tx, simulation };
  }

  private async read(
    registry: RegistryName,
    method: string,
    args: xdr.ScVal[],
  ): Promise<xdr.ScVal> {
    const { simulation } = await this.simulate(
      new Account(SIMULATION_SOURCE, "0"),
      registry,
      method,
      args,
    );
    if (!simulation.result) {
      throw new Stellar8004Error(
        "REGISTRY_UNAVAILABLE",
        `The RPC returned no result for ${method}`,
        "Try again; if it persists, the RPC may be behind the network.",
      );
    }
    return simulation.result.retval;
  }

  private async invoke(
    signer: TransactionSigner,
    registry: RegistryName,
    method: string,
    args: xdr.ScVal[],
  ): Promise<{ txHash: string; returnValue: xdr.ScVal | undefined }> {
    if (this.profile.network === "stellar:pubnet" && !this.allowMainnet) {
      throw new Stellar8004Error(
        "MAINNET_NOT_CONFIRMED",
        "Writing to the mainnet registries needs an explicit flag",
        "Pass allowMainnet: true once you mean it. Feedback and registrations are permanent.",
      );
    }
    let source: Account;
    try {
      source = await this.server.getAccount(signer.publicKey);
    } catch (error) {
      const missing = /not found/i.test(messageOf(error));
      throw new Stellar8004Error(
        missing ? "INVALID_INPUT" : "REGISTRY_UNAVAILABLE",
        missing
          ? `Account ${signer.publicKey} does not exist on ${this.profile.network}`
          : `Could not reach the Soroban RPC: ${messageOf(error)}`,
        missing
          ? "The signing account pays the network fee of the call: fund it with a little XLM first."
          : "Check the RPC URL and try again.",
        { cause: error },
      );
    }
    const { tx, simulation } = await this.simulate(
      source,
      registry,
      method,
      args,
      await this.inclusionFee(),
    );
    const prepared = rpc.assembleTransaction(tx, simulation).build();
    const signedXdr = await signer.signTransaction(
      prepared.toXDR(),
      this.profile.networkPassphrase,
    );
    const signed = TransactionBuilder.fromXDR(signedXdr, this.profile.networkPassphrase);
    const txHash = signed.hash().toString("hex");

    let sent: rpc.Api.SendTransactionResponse;
    try {
      sent = await this.server.sendTransaction(signed);
    } catch (error) {
      throw new Stellar8004Error(
        "TRANSACTION_UNCONFIRMED",
        `Sending ${method} failed in transit: ${messageOf(error)}`,
        `It may still have been accepted. Look up ${txHash} before sending again.`,
        { cause: error, txHash },
      );
    }
    if (sent.status === "ERROR") {
      throw new Stellar8004Error(
        "TRANSACTION_FAILED",
        `The network refused ${method}: ${sent.errorResult?.result().switch().name ?? "unknown error"}`,
        "Check the signing account's XLM balance and sequence, then try again.",
        { txHash },
      );
    }
    for (let attempt = 0; attempt < this.pollAttempts; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
      let result: rpc.Api.GetTransactionResponse;
      try {
        result = await this.server.getTransaction(txHash);
      } catch {
        continue;
      }
      if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) {
        return { txHash, returnValue: result.returnValue };
      }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) {
        throw new Stellar8004Error(
          "TRANSACTION_FAILED",
          `${method} failed on chain`,
          `Look the transaction up: ${this.profile.explorerTx(txHash)}`,
          { txHash },
        );
      }
    }
    throw new Stellar8004Error(
      "TRANSACTION_UNCONFIRMED",
      `${method} was sent but not confirmed in time`,
      `It may still land. Look up ${txHash} before sending again.`,
      { txHash },
    );
  }
}
