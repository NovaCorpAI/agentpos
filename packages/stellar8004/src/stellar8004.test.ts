import { createHash } from "node:crypto";
import {
  Account,
  Address,
  Keypair,
  SorobanDataBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
  type FeeBumpTransaction,
  type Transaction,
  type rpc,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  ORDER_FEEDBACK_TAG,
  MAX_INCLUSION_FEE,
  MIN_INCLUSION_FEE,
  Stellar8004,
  Stellar8004Error,
  buildAgentProfile,
  keypairSigner,
  meetsReputation,
  networkProfile,
  profileFromDataUri,
  profileToDataUri,
  verifyReceiptFeedback,
} from "./index.js";

const TESTNET = networkProfile("stellar:testnet");
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

interface StoredFeedback {
  value: bigint;
  decimals: number;
  tag1: string;
  tag2: string;
  revoked: boolean;
}

/**
 * The two registries, in memory, behind the three RPC calls the client makes. It applies the
 * same rules the deployed contracts do for the paths under test: unknown agents, feedback
 * from the agent's own owner, per-author indexes that start at 1.
 */
class FakeRpc {
  readonly agents = new Map<number, { owner: string; uri: string; wallet?: string }>();
  readonly feedback = new Map<string, StoredFeedback[]>();
  readonly transactions = new Map<
    string,
    { envelope: xdr.TransactionEnvelope; returnValue: xdr.ScVal }
  >();
  private nextAgentId = 1;
  sends = 0;
  /** When set, the next send is accepted but never confirmed. */
  dropNext = false;

  private call(tx: Transaction | FeeBumpTransaction) {
    const operation = (tx as Transaction).operations[0];
    if (!operation || operation.type !== "invokeHostFunction") throw new Error("not an invoke");
    const invoke = operation.func.invokeContract();
    return {
      contract: Address.fromScAddress(invoke.contractAddress()).toString(),
      method: invoke.functionName().toString(),
      args: invoke.args().map((arg) => scValToNative(arg) as unknown),
    };
  }

  private execute(tx: Transaction | FeeBumpTransaction, commit: boolean): xdr.ScVal {
    const { contract, method, args } = this.call(tx);
    const fail = (code: number): never => {
      throw new Error(`HostError: Error(Contract, #${code})`);
    };
    if (contract === TESTNET.registries.identity) {
      const agent = this.agents.get(
        Number(method === "is_authorized_or_owner" ? args[1] : args[0]),
      );
      switch (method) {
        case "find_owner":
          return agent ? new Address(agent.owner).toScVal() : xdr.ScVal.scvVoid();
        case "agent_uri":
          if (!agent) fail(3);
          return nativeToScVal((agent as { uri: string }).uri, { type: "string" });
        case "get_agent_wallet":
          return agent?.wallet ? new Address(agent.wallet).toScVal() : xdr.ScVal.scvVoid();
        case "is_authorized_or_owner":
          return xdr.ScVal.scvBool(agent?.owner === args[0]);
        case "register_with_uri": {
          const id = this.nextAgentId;
          if (commit) {
            this.agents.set(id, { owner: String(args[0]), uri: String(args[1]) });
            this.nextAgentId += 1;
          }
          return nativeToScVal(id, { type: "u32" });
        }
      }
    }
    if (contract === TESTNET.registries.reputation) {
      switch (method) {
        case "give_feedback": {
          const [author, agentId, value, decimals, tag1, tag2] = args as [
            string,
            number,
            bigint,
            number,
            string,
            string,
          ];
          const agent = this.agents.get(agentId);
          if (!agent) fail(6);
          if (agent?.owner === author) fail(1);
          if (commit) {
            const key = `${agentId}:${author}`;
            const list = this.feedback.get(key) ?? [];
            list.push({ value, decimals, tag1, tag2, revoked: false });
            this.feedback.set(key, list);
          }
          return xdr.ScVal.scvVoid();
        }
        case "get_last_index":
          return nativeToScVal(this.feedback.get(`${args[0]}:${args[1]}`)?.length ?? 0, {
            type: "u64",
          });
        case "read_feedback": {
          const record = this.feedback.get(`${args[0]}:${args[1]}`)?.[Number(args[2]) - 1];
          if (!record) fail(2);
          const found = record as StoredFeedback;
          return xdr.ScVal.scvMap(
            [
              ["is_revoked", xdr.ScVal.scvBool(found.revoked)],
              ["tag1", nativeToScVal(found.tag1, { type: "string" })],
              ["tag2", nativeToScVal(found.tag2, { type: "string" })],
              ["value", nativeToScVal(found.value, { type: "i128" })],
              ["value_decimals", nativeToScVal(found.decimals, { type: "u32" })],
            ].map(
              ([key, val]) =>
                new xdr.ScMapEntry({
                  key: xdr.ScVal.scvSymbol(key as string),
                  val: val as xdr.ScVal,
                }),
            ),
          );
        }
        case "get_clients_paginated": {
          const prefix = `${args[0]}:`;
          const authors = [...this.feedback.keys()]
            .filter((key) => key.startsWith(prefix))
            .map((key) => key.slice(prefix.length));
          return xdr.ScVal.scvVec(
            authors
              .slice(Number(args[1]), Number(args[1]) + Number(args[2]))
              .map((author) => new Address(author).toScVal()),
          );
        }
        case "get_summary": {
          const authors = args[1] as string[];
          if (authors.length === 0) fail(9);
          const records = authors
            .flatMap((author) => this.feedback.get(`${args[0]}:${author}`) ?? [])
            .filter((record) => !record.revoked);
          const total = records.reduce((sum, record) => sum + record.value, 0n);
          const average = records.length === 0 ? 0n : total / BigInt(records.length);
          return xdr.ScVal.scvMap(
            [
              ["count", nativeToScVal(records.length, { type: "u64" })],
              ["summary_value", nativeToScVal(average, { type: "i128" })],
              ["summary_value_decimals", nativeToScVal(0, { type: "u32" })],
            ].map(
              ([key, val]) =>
                new xdr.ScMapEntry({
                  key: xdr.ScVal.scvSymbol(key as string),
                  val: val as xdr.ScVal,
                }),
            ),
          );
        }
      }
    }
    throw new Error(`unexpected call ${method}`);
  }

  getAccount = (publicKey: string) => Promise.resolve(new Account(publicKey, "1"));

  simulateTransaction = (tx: Transaction | FeeBumpTransaction) => {
    try {
      const retval = this.execute(tx, false);
      return Promise.resolve({
        _parsed: true,
        id: "1",
        latestLedger: 1,
        events: [],
        minResourceFee: "100",
        transactionData: new SorobanDataBuilder(),
        result: { auth: [], retval },
      } as unknown as rpc.Api.SimulateTransactionResponse);
    } catch (error) {
      return Promise.resolve({
        _parsed: true,
        id: "1",
        latestLedger: 1,
        events: [],
        error: (error as Error).message,
      } as unknown as rpc.Api.SimulateTransactionResponse);
    }
  };

  /** What the network is asking for inclusion; undefined makes the RPC fail the call. */
  feeP99: string | undefined = "100";
  lastInclusionFee = 0;

  getFeeStats = () =>
    this.feeP99 === undefined
      ? Promise.reject(new Error("method not found"))
      : Promise.resolve({
          sorobanInclusionFee: { p99: this.feeP99 },
        } as unknown as rpc.Api.GetFeeStatsResponse);

  sendTransaction = (tx: Transaction | FeeBumpTransaction) => {
    this.sends += 1;
    // The fake's simulation carries no resource fee, so the whole fee is the inclusion bid.
    this.lastInclusionFee = Number((tx as Transaction).fee);
    const hash = tx.hash().toString("hex");
    if (this.dropNext) {
      this.dropNext = false;
    } else {
      this.transactions.set(hash, {
        envelope: tx.toEnvelope(),
        returnValue: this.execute(tx, true),
      });
    }
    return Promise.resolve({ status: "PENDING", hash } as rpc.Api.SendTransactionResponse);
  };

  getTransaction = (hash: string) => {
    const tx = this.transactions.get(hash);
    return Promise.resolve(
      (tx
        ? {
            status: "SUCCESS",
            envelopeXdr: tx.envelope,
            returnValue: tx.returnValue,
            ledger: 7,
            createdAt: 1_800_000_000,
          }
        : { status: "NOT_FOUND" }) as unknown as rpc.Api.GetTransactionResponse,
    );
  };
}

function setup() {
  const fake = new FakeRpc();
  const registry = new Stellar8004({
    network: "stellar:testnet",
    server: fake as unknown as rpc.Server,
    pollIntervalMs: 1,
    pollAttempts: 3,
    fetchImpl: () => Promise.resolve(new Response("{}", { status: 404 })),
  });
  const owner = Keypair.random();
  const store = Keypair.random();
  return { fake, registry, owner, store };
}

describe("identity registry", () => {
  it("registers an agent owned by the signer and reads it back", async () => {
    const { registry, owner, store } = setup();
    const uri = profileToDataUri(buildAgentProfile({ name: "Test buyer" }));
    const { agentId, txHash } = await registry.register(keypairSigner(owner.secret()), uri);
    expect(txHash).toMatch(/^[0-9a-f]{64}$/);
    expect(await registry.getAgent(agentId)).toEqual({
      agentId,
      owner: owner.publicKey(),
      wallet: undefined,
      uri,
    });
    expect(await registry.controls(owner.publicKey(), agentId)).toBe(true);
    expect(await registry.controls(store.publicKey(), agentId)).toBe(false);
  });

  it("bids what the network asks to be included, inside a floor and a ceiling", async () => {
    const { fake, registry, owner } = setup();
    const uri = profileToDataUri(buildAgentProfile({ name: "Test buyer" }));
    const register = () => registry.register(keypairSigner(owner.secret()), uri);
    // A quiet network: never the bare base fee, which mainnet accepts and then never includes.
    await register();
    expect(fake.lastInclusionFee).toBe(MIN_INCLUSION_FEE);
    fake.feeP99 = "4321";
    await register();
    expect(fake.lastInclusionFee).toBe(4321);
    // A spike does not empty the account that pays.
    fake.feeP99 = "5000000";
    await register();
    expect(fake.lastInclusionFee).toBe(MAX_INCLUSION_FEE);
    // An RPC without fee stats still gets a write through.
    fake.feeP99 = undefined;
    await register();
    expect(fake.lastInclusionFee).toBe(MIN_INCLUSION_FEE);
  });

  it("answers undefined for an agent that is not registered", async () => {
    const { registry } = setup();
    expect(await registry.getAgent(42)).toBeUndefined();
  });

  it("refuses an id that is not a u32 before any network call", async () => {
    const { registry } = setup();
    await expect(registry.getAgent(-1)).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(registry.getAgent(1.5)).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("reputation registry", () => {
  it("writes feedback, finds it by payment hash and reads it from its transaction", async () => {
    const { registry, owner, store } = setup();
    const { agentId } = await registry.register(keypairSigner(owner.secret()), "https://a.example");
    const payment = sha("payment");
    const receipt = sha("receipt");
    const sent = await registry.giveFeedback(keypairSigner(store.secret()), {
      agentId,
      value: 100,
      tag1: ORDER_FEEDBACK_TAG,
      tag2: payment,
      endpoint: "https://store.example",
      feedbackUri: `https://store.example/agentpos/receipts/${receipt}`,
      feedbackHash: receipt,
    });
    expect(sent.feedbackIndex).toBe(1);

    expect(
      await registry.findFeedback(agentId, store.publicKey(), { tag2: payment }),
    ).toMatchObject({
      index: 1,
      value: "100",
      tag1: ORDER_FEEDBACK_TAG,
      revoked: false,
    });
    expect(
      await registry.findFeedback(agentId, store.publicKey(), { tag2: sha("another payment") }),
    ).toBeUndefined();

    const lookup = await registry.feedbackInTransaction(sent.txHash);
    expect(lookup).toMatchObject({ found: true, successful: true, source: "rpc" });
    expect(lookup.feedback).toMatchObject({
      author: store.publicKey(),
      agentId,
      tag2: payment,
      feedbackHash: receipt,
    });

    expect(await registry.summary(agentId, { reviewers: [store.publicKey()] })).toMatchObject({
      count: 1,
      value: "100",
    });
    expect((await registry.summary(agentId)).reviewers).toEqual([store.publicKey()]);
  });

  it("summarises an agent nobody has rated as zero records, without asking the registry", async () => {
    const { registry, owner } = setup();
    const { agentId } = await registry.register(keypairSigner(owner.secret()), "https://a.example");
    expect(await registry.summary(agentId)).toEqual({
      count: 0,
      value: "0",
      decimals: 0,
      reviewers: [],
    });
  });

  it("reports the contract's refusal with its code and name", async () => {
    const { registry, owner } = setup();
    const { agentId } = await registry.register(keypairSigner(owner.secret()), "https://a.example");
    const attempt = registry.giveFeedback(keypairSigner(owner.secret()), {
      agentId,
      value: 100,
      feedbackHash: sha("receipt"),
    });
    await expect(attempt).rejects.toBeInstanceOf(Stellar8004Error);
    await expect(attempt).rejects.toMatchObject({
      code: "REGISTRY_REJECTED",
      contractCode: 1,
      contractError: "SelfFeedback",
      retryable: false,
    });
  });

  it("says so when a sent transaction is not confirmed, and names its hash", async () => {
    const { fake, registry, owner, store } = setup();
    const { agentId } = await registry.register(keypairSigner(owner.secret()), "https://a.example");
    fake.dropNext = true;
    const attempt = registry.giveFeedback(keypairSigner(store.secret()), {
      agentId,
      value: 100,
      feedbackHash: sha("receipt"),
    });
    await expect(attempt).rejects.toMatchObject({
      code: "TRANSACTION_UNCONFIRMED",
      retryable: true,
    });
  });

  it("rejects a tag longer than the registry allows and a hash that is not 32 bytes", async () => {
    const { registry, store } = setup();
    const signer = keypairSigner(store.secret());
    await expect(
      registry.giveFeedback(signer, {
        agentId: 1,
        value: 1,
        tag2: "x".repeat(65),
        feedbackHash: sha("r"),
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      registry.giveFeedback(signer, { agentId: 1, value: 1, feedbackHash: "abc" }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });
});

describe("mainnet", () => {
  it("needs an RPC URL, and an explicit flag before it writes", async () => {
    expect(() => new Stellar8004({ network: "stellar:pubnet" })).toThrowError(
      expect.objectContaining({ code: "RPC_URL_REQUIRED" }),
    );
    const registry = new Stellar8004({
      network: "stellar:pubnet",
      server: new FakeRpc() as unknown as rpc.Server,
    });
    await expect(
      registry.register(keypairSigner(Keypair.random().secret()), "https://a.example"),
    ).rejects.toMatchObject({ code: "MAINNET_NOT_CONFIRMED" });
  });

  it("refuses a network with no registries", () => {
    expect(() => new Stellar8004({ network: "eip155:8453" })).toThrowError(
      expect.objectContaining({ code: "NETWORK_UNSUPPORTED" }),
    );
  });
});

describe("receipt and feedback", () => {
  async function settled() {
    const ctx = setup();
    const { agentId } = await ctx.registry.register(
      keypairSigner(ctx.owner.secret()),
      "https://a.example",
    );
    const paymentTxHash = sha("payment");
    const receiptHash = sha("receipt");
    const sent = await ctx.registry.giveFeedback(keypairSigner(ctx.store.secret()), {
      agentId,
      value: 100,
      tag1: ORDER_FEEDBACK_TAG,
      tag2: paymentTxHash,
      feedbackHash: receiptHash,
    });
    return {
      ...ctx,
      link: {
        receiptHash,
        storeSigner: ctx.store.publicKey(),
        agentId,
        paymentTxHash,
        feedbackTxHash: sent.txHash,
      },
    };
  }

  it("confirms the full link when the feedback carries the receipt's hash", async () => {
    const { registry, link } = await settled();
    const result = await verifyReceiptFeedback(registry, link);
    expect(result.level).toBe("receipt-hash");
    expect(result.issues).toEqual([]);
  });

  it("reads the record straight from a correct index, and walks when the index is wrong", async () => {
    const { registry, link } = await settled();
    const direct = await verifyReceiptFeedback(registry, { ...link, feedbackIndex: 1 });
    expect(direct.level).toBe("receipt-hash");
    expect(direct.record?.index).toBe(1);
    const wrongHint = await verifyReceiptFeedback(registry, { ...link, feedbackIndex: 7 });
    expect(wrongHint.level).toBe("receipt-hash");
    expect(wrongHint.record?.index).toBe(1);
  });

  it("confirms only the payment when the feedback transaction is not given", async () => {
    const { registry, link } = await settled();
    const result = await verifyReceiptFeedback(registry, { ...link, feedbackTxHash: undefined });
    expect(result.level).toBe("payment");
  });

  it("fails when the receipt was changed after the feedback was written", async () => {
    const { registry, link } = await settled();
    const result = await verifyReceiptFeedback(registry, { ...link, receiptHash: sha("forged") });
    expect(result.level).toBe("none");
    expect(result.issues.map((issue) => issue.code)).toEqual(["FEEDBACK_HASH_MISMATCH"]);
  });

  it("fails when the feedback was written by a key other than the receipt's signer", async () => {
    const { registry, link } = await settled();
    const result = await verifyReceiptFeedback(registry, {
      ...link,
      storeSigner: Keypair.random().publicKey(),
    });
    expect(result.level).toBe("none");
    expect(result.issues.map((issue) => issue.code)).toEqual([
      "FEEDBACK_NOT_FOUND",
      "FEEDBACK_AUTHOR_MISMATCH",
    ]);
  });

  it("fails when the author revoked the feedback", async () => {
    const { fake, registry, link } = await settled();
    const records = fake.feedback.get(`${link.agentId}:${link.storeSigner}`) as StoredFeedback[];
    (records[0] as StoredFeedback).revoked = true;
    const result = await verifyReceiptFeedback(registry, link);
    expect(result.issues.map((issue) => issue.code)).toContain("FEEDBACK_REVOKED");
  });

  it("fails when the transaction named is not on the network", async () => {
    const { registry, link } = await settled();
    const result = await verifyReceiptFeedback(registry, { ...link, feedbackTxHash: sha("nope") });
    expect(result.issues.map((issue) => issue.code)).toEqual(["FEEDBACK_TX_NOT_FOUND"]);
  });
});

describe("agent profile", () => {
  it("round-trips through a data URI and carries the mandate summary", () => {
    const profile = buildAgentProfile({
      name: "AgentPOS buyer agent",
      description: "Buys under a spending mandate.",
      mandate: {
        enforcedBy: "soroban-smart-account",
        network: "stellar:testnet",
        account: "CANDFUS6PH3UMU2U5UMBUAACGWZJZ7XZ2OOJZ2PVEWPQQYULY2XT3TRI",
        asset: "USDC",
        maxPerPayment: "3",
        sellers: "allowlist",
      },
    });
    expect(profileFromDataUri(profileToDataUri(profile))).toEqual(profile);
    expect(profile.agentpos?.mandate?.maxPerPayment).toBe("3");
  });

  it("has nowhere to put a person's contact details", () => {
    const profile = buildAgentProfile({
      name: "Buyer",
      ...({ email: "someone@example.com", buyer: { name: "Someone" } } as object),
    });
    expect(JSON.stringify(profile)).not.toContain("someone@example.com");
    expect(JSON.stringify(profile)).not.toContain("Someone");
  });

  it("refuses a profile too large for the registry", () => {
    const profile = buildAgentProfile({ name: "Buyer", description: "x".repeat(9000) });
    expect(() => profileToDataUri(profile)).toThrowError(
      expect.objectContaining({ code: "INVALID_INPUT" }),
    );
  });

  it("reads nothing from a URI that is not a JSON data URI", () => {
    expect(profileFromDataUri("https://example.com/agent.json")).toBeUndefined();
    expect(profileFromDataUri("data:application/json;base64,bm90IGpzb24=")).toBeUndefined();
  });
});

describe("reputation requirement", () => {
  const summary = (count: number, value: string, decimals = 0) => ({ count, value, decimals });

  it("passes when there is no requirement", () => {
    expect(meetsReputation(summary(0, "0"), {})).toEqual({ ok: true });
  });

  it("checks the number of records", () => {
    expect(meetsReputation(summary(2, "100"), { minCount: 3 })).toEqual({
      ok: false,
      failed: "count",
    });
    expect(meetsReputation(summary(3, "100"), { minCount: 3 })).toEqual({ ok: true });
  });

  it("treats a value bound as needing at least one record", () => {
    expect(meetsReputation(summary(0, "0"), { minValue: 0 })).toEqual({
      ok: false,
      failed: "count",
    });
  });

  it("compares the value at the summary's own scale, with integers", () => {
    expect(meetsReputation(summary(1, "79"), { minValue: 80 })).toEqual({
      ok: false,
      failed: "value",
    });
    expect(meetsReputation(summary(1, "80"), { minValue: 80 })).toEqual({ ok: true });
    expect(meetsReputation(summary(1, "79999999", 6), { minValue: 80 })).toEqual({
      ok: false,
      failed: "value",
    });
    expect(meetsReputation(summary(1, "80000000", 6), { minValue: 80 })).toEqual({ ok: true });
  });
});
