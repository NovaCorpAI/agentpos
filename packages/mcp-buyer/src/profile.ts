/**
 * Buyer profiles (SPEC 07): ~/.agentpos/profiles/<name>.json holds wallet reference, mandate,
 * network, optional shipping/contact and known sites. Secrets never live here: the keypair is
 * an encrypted file under ~/.agentpos/keys, unlocked with AGENTPOS_BUYER_PASSPHRASE.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { AgentPOSError, addressSchema, buyerContactSchema } from "@agentpos/core";
import { mandateSchema, migrateMandateJson } from "./mandate.js";
import type { MandateWarning } from "./mandate.js";

export function agentposHome(): string {
  return process.env.AGENTPOS_HOME ?? join(homedir(), ".agentpos");
}

export function profilesDir(): string {
  return join(agentposHome(), "profiles");
}

const CONTRACT_ADDRESS = /^C[A-Z2-7]{55}$/;

/**
 * A mandate account the profile pays from: a Soroban smart account that enforces the mandate
 * on chain. The profile's own key is the session key the account's owner issued the session
 * for; it can pay within that session and can do nothing else on the account.
 */
export const mandateAccountSchema = z.object({
  /** The mandate account (`C...`). It holds the funds. */
  account: z.string().regex(CONTRACT_ADDRESS),
  /** The Ed25519 verifier contract the session key is registered with. */
  verifier: z.string().regex(CONTRACT_ADDRESS),
  /**
   * Context rule of the agent's session. Rule 0 is the owner's and is refused here: an agent
   * never holds the key that can change its own mandate.
   */
  sessionRule: z.number().int().min(1),
});
export type MandateAccountLink = z.output<typeof mandateAccountSchema>;

/**
 * The agent's entry in the Stellar 8004 identity registry. The profile's own key owns it, so
 * signing a request with that key is what proves the claim to a store.
 */
export const agentRegistrySchema = z.object({
  /** CAIP-2 network of the registry. */
  network: z.string().min(1),
  agentId: z.number().int().nonnegative(),
  /** Transaction that registered the agent. */
  txHash: z.string().optional(),
  registeredAt: z.string().optional(),
});
export type AgentRegistryLink = z.output<typeof agentRegistrySchema>;

export const profileSchema = z.object({
  name: z.string().regex(/^[a-z0-9-]+$/),
  network: z.enum(["testnet", "mainnet"]).default("testnet"),
  /** Name of the encrypted key file under ~/.agentpos/keys (without .json). */
  keyFile: z.string().min(1),
  /** Public address, kept for display; the truth is the key file. */
  address: z.string().regex(/^G[A-Z2-7]{55}$/),
  mandate: mandateSchema,
  /** When set, payments come from this account instead of the profile's own wallet. */
  mandateAccount: mandateAccountSchema.optional(),
  /** When set, the agent identifies itself to stores by this registry entry. */
  agentRegistry: agentRegistrySchema.optional(),
  buyer: buyerContactSchema.optional(),
  shipping: addressSchema.optional(),
  /** Store URLs the agent may search by default. */
  sites: z.array(z.url()).default([]),
  createdAt: z.string(),
});

export type ProfileJson = z.input<typeof profileSchema>;
export type Profile = z.output<typeof profileSchema>;

/** Profile names and cart ids end up in file names. They are never allowed to be paths. */
const PROFILE_NAME = /^[a-z0-9-]{1,64}$/;
const CART_ID = /^[A-Za-z0-9_-]{1,96}$/;

export function assertProfileName(name: string): void {
  if (!PROFILE_NAME.test(name)) {
    throw new AgentPOSError("CONFIG_INVALID", "That is not a profile name", {
      hint: "Profile names use lowercase letters, digits and hyphens.",
    });
  }
}

export function assertCartId(cartId: string): void {
  if (!CART_ID.test(cartId)) {
    throw new AgentPOSError("CART_NOT_FOUND", "That is not a cart id", {
      hint: "Use the cartId returned by create_cart.",
    });
  }
}

export function profilePath(name: string): string {
  assertProfileName(name);
  return join(profilesDir(), `${name}.json`);
}

/** A profile as stored, plus everything that had to be reinterpreted to load it. */
export interface LoadedProfile {
  profile: Profile;
  warnings: MandateWarning[];
}

/**
 * Loads a profile, migrating retired fields instead of refusing the file. Warnings are returned,
 * never printed: the CLI shows them to the human and the MCP server logs them, but nothing here
 * decides for them. The profile on disk is left untouched, so the human's file stays the human's.
 */
export function loadProfileWithWarnings(name: string): LoadedProfile {
  const file = profilePath(name);
  if (!existsSync(file)) {
    throw new AgentPOSError("CONFIG_INVALID", `Profile '${name}' not found`, {
      hint: "Run `agentpos-buyer init --profile <name>` to create it.",
      details: { file },
    });
  }
  const raw = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  const migrated = migrateMandateJson(raw.mandate);
  const parsed = profileSchema.safeParse({ ...raw, mandate: migrated.mandate });
  if (!parsed.success) {
    throw new AgentPOSError("CONFIG_INVALID", `Profile '${name}' is invalid`, {
      hint: "Fix the fields listed in details or recreate the profile.",
      details: { issues: parsed.error.issues },
    });
  }
  return {
    profile: parsed.data,
    warnings: migrated.warnings.map((w) => ({ ...w, details: { ...w.details, file } })),
  };
}

export function loadProfile(name: string): Profile {
  return loadProfileWithWarnings(name).profile;
}

export function saveProfile(profile: Profile): string {
  mkdirSync(profilesDir(), { recursive: true });
  const file = profilePath(profile.name);
  writeFileSync(file, `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });
  return file;
}

export function listProfiles(): Profile[] {
  if (!existsSync(profilesDir())) return [];
  return readdirSync(profilesDir())
    .filter((f) => f.endsWith(".json") && !f.endsWith(".spending.json"))
    .map((f) => loadProfile(f.replace(/\.json$/, "")));
}

// --- out-of-band human approvals -------------------------------------------

function approvalsDir(profile: string): string {
  assertProfileName(profile);
  return join(profilesDir(), `${profile}.approvals`);
}

function approvalFile(profile: string, cartId: string): string {
  assertCartId(cartId);
  return join(approvalsDir(profile), `${cartId}.json`);
}

/**
 * True when the approval on file is for exactly these terms. A person approves a cart at a
 * site for an amount; the same cart id at another site, or at another total, is a different
 * purchase and needs its own approval.
 */
export function approvalCovers(
  approval: PendingApproval | undefined,
  terms: { site: string; amount: string },
): boolean {
  return Boolean(
    approval?.approvedAt && approval.site === terms.site && approval.amount === terms.amount,
  );
}

export interface PendingApproval {
  cartId: string;
  site: string;
  amount: string;
  summary: string;
  requestedAt: string;
  approvedAt?: string;
  /**
   * Networks whose facilitator declined this cart (PAYMENT_DECLINED). The buyer pays it again
   * only after the human approves, and never on these networks.
   */
  declinedOn?: string[];
}

export function requestApproval(profile: string, pending: PendingApproval): void {
  mkdirSync(approvalsDir(profile), { recursive: true });
  const file = approvalFile(profile, pending.cartId);
  const current = getApproval(profile, pending.cartId);
  // Same terms as what is already waiting (or already approved): leave it alone. Different
  // terms: what the person sees and approves must be what will be paid, so the request is
  // written again and any approval of the old terms is gone.
  if (current && current.site === pending.site && current.amount === pending.amount) return;
  const declinedOn = current?.declinedOn;
  writeFileSync(
    file,
    `${JSON.stringify({ ...pending, ...(declinedOn ? { declinedOn } : {}) }, null, 2)}\n`,
  );
}

/**
 * Records that a facilitator declined this cart on `network`. Any earlier approval is withdrawn:
 * paying the same cart elsewhere is a new decision for the human (F3).
 */
export function recordDecline(profile: string, pending: PendingApproval, network: string): void {
  mkdirSync(approvalsDir(profile), { recursive: true });
  const current = getApproval(profile, pending.cartId) ?? pending;
  const declinedOn = [...new Set([...(current.declinedOn ?? []), network])];
  const { approvedAt: _withdrawn, ...rest } = current;
  writeFileSync(
    approvalFile(profile, pending.cartId),
    `${JSON.stringify({ ...rest, declinedOn }, null, 2)}
`,
  );
}

export function getApproval(profile: string, cartId: string): PendingApproval | undefined {
  const file = approvalFile(profile, cartId);
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as PendingApproval) : undefined;
}

export function approve(profile: string, cartId: string): PendingApproval {
  const pending = getApproval(profile, cartId);
  if (!pending) {
    throw new AgentPOSError("CART_NOT_FOUND", `No pending approval for cart '${cartId}'`, {
      hint: "The agent must call buy first; it records the request when confirmation is required.",
    });
  }
  const approved = { ...pending, approvedAt: new Date().toISOString() };
  writeFileSync(approvalFile(profile, cartId), `${JSON.stringify(approved, null, 2)}\n`);
  return approved;
}

export function listPending(profile: string): PendingApproval[] {
  const dir = approvalsDir(profile);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")) as PendingApproval)
    .filter((p) => !p.approvedAt);
}

export function clearApproval(profile: string, cartId: string): void {
  const file = approvalFile(profile, cartId);
  if (existsSync(file)) unlinkSync(file);
}
