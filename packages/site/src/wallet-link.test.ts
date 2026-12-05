import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { AgentPOSError } from "@agentpos/core";
import { createWalletLink, readWalletLink, verifyWalletLink } from "./wallet-link.js";

const NETWORK = "stellar:testnet";
const HORIZON = "https://horizon.test";
const merchant = Keypair.random().publicKey();
const stranger = Keypair.random().publicKey();
const issuedAt = new Date("2026-12-05T12:00:00Z");

let dataDir: string;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "agentpos-wallet-"));
});
afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

function horizon(records: unknown[], status = 200) {
  return vi.fn(
    async () => new Response(JSON.stringify({ _embedded: { records } }), { status }),
  ) as unknown as typeof globalThis.fetch;
}

function tx(over: Record<string, unknown> = {}) {
  return {
    hash: "f".repeat(64),
    ledger: 123,
    created_at: "2026-12-05T12:05:00Z",
    source_account: merchant,
    successful: true,
    memo_type: "text",
    memo: "",
    ...over,
  };
}

const issue = () => createWalletLink({ dataDir, address: merchant, network: NETWORK, now: issuedAt });
const verify = (fetchImpl: typeof globalThis.fetch, address = merchant, network = NETWORK) =>
  verifyWalletLink({ dataDir, horizonUrl: HORIZON, address, network, fetchImpl });

describe("wallet link by a signed transaction", () => {
  it("issues a code that fits a text memo and keeps it while it is pending", () => {
    const link = issue();
    expect(link.memo).toMatch(/^agentpos-[0-9a-f]{16}$/);
    expect(Buffer.byteLength(link.memo)).toBeLessThanOrEqual(28);
    expect(issue().memo).toBe(link.memo);
    expect(readWalletLink(dataDir)?.address).toBe(merchant);
  });

  it("issues a new code once the old one expired, or the wallet changed", () => {
    const first = issue();
    const later = createWalletLink({
      dataDir,
      address: merchant,
      network: NETWORK,
      now: new Date("2026-12-07T12:00:00Z"),
    });
    expect(later.memo).not.toBe(first.memo);
    const other = createWalletLink({
      dataDir,
      address: stranger,
      network: NETWORK,
      now: new Date("2026-12-07T12:00:00Z"),
    });
    expect(other.memo).not.toBe(later.memo);
  });

  it("refuses a contract address", () => {
    expect(() =>
      createWalletLink({ dataDir, address: `C${"A".repeat(55)}`, network: NETWORK }),
    ).toThrowError(AgentPOSError);
  });

  it("accepts a transaction from the wallet that carries the code", async () => {
    const link = issue();
    const proven = await verify(horizon([tx({ memo: "something else" }), tx({ memo: link.memo })]));
    expect(proven.proof).toMatchObject({ txHash: "f".repeat(64), ledger: 123 });
    // The proof is stored: the next check does not ask the network again.
    const fetchImpl = horizon([]);
    expect((await verify(fetchImpl)).proof?.txHash).toBe("f".repeat(64));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not accept the code from another source, a failed transaction or another memo type", async () => {
    const link = issue();
    const refused = [
      tx({ memo: link.memo, source_account: stranger }),
      tx({ memo: link.memo, successful: false }),
      tx({ memo: link.memo, memo_type: "id" }),
      tx({ memo: link.memo, created_at: "2026-12-05T11:00:00Z" }),
      tx({ memo: link.memo, created_at: "2026-12-07T12:00:00Z" }),
    ];
    for (const record of refused) {
      expect((await verify(horizon([record]))).proof).toBeUndefined();
    }
    expect(readWalletLink(dataDir)?.proof).toBeUndefined();
  });

  it("treats a wallet that does not exist yet as not proven, and a Horizon error as an error", async () => {
    issue();
    expect((await verify(horizon([], 404))).proof).toBeUndefined();
    await expect(verify(horizon([], 503))).rejects.toMatchObject({ retryable: true });
  });

  it("does not let a code issued for one wallet prove another", async () => {
    const link = issue();
    await expect(verify(horizon([tx({ memo: link.memo })]), stranger)).rejects.toThrowError(
      AgentPOSError,
    );
    await expect(
      verify(horizon([tx({ memo: link.memo })]), merchant, "stellar:pubnet"),
    ).rejects.toThrowError(AgentPOSError);
  });
});
