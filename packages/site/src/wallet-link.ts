/**
 * Proof that the merchant controls the wallet the store pays into (guardrail 1: zero custody).
 *
 * The store only ever holds the wallet's public address. To show the address is the merchant's
 * and not a typo or someone else's, the merchant signs something only they can sign. Mobile
 * wallets do not sign arbitrary messages, but every wallet signs a payment. So the challenge is
 * a one-time code, and the proof is a transaction on the network whose SOURCE is that wallet
 * and whose text memo is the code: the network only accepts it with the wallet's signature.
 *
 * No key and no signature passes through AgentPOS: it reads the public record from Horizon.
 * The amount and the destination do not matter. The CLI suggests sending a little XLM to the
 * store's receipt key, which needs it anyway to pay for the feedback it writes.
 *
 * (`@agentpos/core` also has `verifyWalletProof`, a SEP-53 signed message, for wallets that can
 * sign one. This is the path for the ones that cannot.)
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AgentPOSError } from "@agentpos/core";

export const WALLET_LINK_FILE = "wallet-link.json";
/** A Stellar text memo holds 28 bytes: "agentpos-" plus 16 hex characters is 25. */
const MEMO_PREFIX = "agentpos-";
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const PAGE = 100;

export interface WalletLinkProof {
  txHash: string;
  ledger: number;
  /** When the network closed the transaction. */
  signedAt: string;
  verifiedAt: string;
}

export interface WalletLink {
  v: 1;
  address: string;
  /** CAIP-2 network the proof is looked for on. */
  network: string;
  memo: string;
  createdAt: string;
  expiresAt: string;
  proof?: WalletLinkProof;
}

interface HorizonTransaction {
  hash?: string;
  ledger?: number;
  created_at?: string;
  source_account?: string;
  successful?: boolean;
  memo_type?: string;
  memo?: string;
}

function file(dataDir: string): string {
  return join(dataDir, WALLET_LINK_FILE);
}

export function readWalletLink(dataDir: string): WalletLink | undefined {
  const path = file(dataDir);
  if (!existsSync(path)) return undefined;
  return JSON.parse(readFileSync(path, "utf8")) as WalletLink;
}

function save(dataDir: string, link: WalletLink): void {
  const path = file(dataDir);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(link, null, 2));
}

/**
 * Issues a new one-time code for the store's wallet. A pending code for the same wallet and
 * network is reused, so running the command twice does not invalidate what the merchant was
 * already told to send.
 */
export function createWalletLink(input: {
  dataDir: string;
  address: string;
  network: string;
  now?: Date;
  ttlMs?: number;
}): WalletLink {
  if (!/^G[A-Z2-7]{55}$/.test(input.address)) {
    throw new AgentPOSError("CONFIG_INVALID", "This proof needs a classic Stellar account (G...)", {
      hint: "A contract address (C...) cannot be the source of a transaction. Use a signed message instead.",
    });
  }
  const now = input.now ?? new Date();
  const existing = readWalletLink(input.dataDir);
  if (
    existing &&
    existing.address === input.address &&
    existing.network === input.network &&
    (existing.proof || new Date(existing.expiresAt) > now)
  ) {
    return existing;
  }
  const link: WalletLink = {
    v: 1,
    address: input.address,
    network: input.network,
    memo: `${MEMO_PREFIX}${randomBytes(8).toString("hex")}`,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + (input.ttlMs ?? DEFAULT_TTL_MS)).toISOString(),
  };
  save(input.dataDir, link);
  return link;
}

/**
 * Looks on the network for the transaction that proves the link and stores it. Returns the
 * link either way: `proof` is set once the transaction is found.
 */
export async function verifyWalletLink(input: {
  dataDir: string;
  horizonUrl: string;
  /** The store's current wallet and network: a code issued for another one proves nothing. */
  address: string;
  network: string;
  now?: Date;
  fetchImpl?: typeof globalThis.fetch;
}): Promise<WalletLink> {
  const link = readWalletLink(input.dataDir);
  if (!link || link.address !== input.address || link.network !== input.network) {
    throw new AgentPOSError("CONFIG_INVALID", "No code has been issued for this wallet", {
      hint: "Run `agentpos wallet link` first and send the transaction it describes.",
    });
  }
  if (link.proof) return link;

  const fetchImpl = input.fetchImpl ?? globalThis.fetch;
  const base = input.horizonUrl.replace(/\/+$/, "");
  const response = await fetchImpl(
    `${base}/accounts/${link.address}/transactions?order=desc&limit=${PAGE}&include_failed=false`,
    { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) },
  );
  // An account that does not exist yet has signed nothing.
  if (response.status === 404) return link;
  if (!response.ok) {
    throw new AgentPOSError("INTERNAL", `Horizon answered ${response.status}`, {
      hint: "Try again in a moment; the proof is read from the public network.",
      retryable: true,
    });
  }
  const body = (await response.json()) as { _embedded?: { records?: HorizonTransaction[] } };
  const issued = new Date(link.createdAt).getTime();
  const expires = new Date(link.expiresAt).getTime();
  const match = (body._embedded?.records ?? []).find((tx) => {
    if (tx.successful === false || !tx.hash || !tx.created_at) return false;
    // The source account is the one whose signature the network checked.
    if (tx.source_account !== link.address) return false;
    if (tx.memo_type !== "text" || tx.memo !== link.memo) return false;
    const at = new Date(tx.created_at).getTime();
    // Ledger close times lag wall clocks by a few seconds; allow a minute before issuance.
    return at >= issued - 60_000 && at <= expires;
  });
  if (!match) return link;

  const proven: WalletLink = {
    ...link,
    proof: {
      txHash: match.hash as string,
      ledger: match.ledger ?? 0,
      signedAt: match.created_at as string,
      verifiedAt: (input.now ?? new Date()).toISOString(),
    },
  };
  save(input.dataDir, proven);
  return proven;
}
