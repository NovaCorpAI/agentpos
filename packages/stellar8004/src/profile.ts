/**
 * The agent's public profile: the JSON an `agentURI` points to (ERC-8004 registration file).
 *
 * Whatever goes in here is public, and as a data URI it is on chain for good. So the builder
 * takes only what describes the agent as software: what it does, which trust model it offers,
 * and a summary of the spending mandate it works under. It has no field for a person's name,
 * email or address, on purpose.
 */
import { Stellar8004Error } from "./errors.js";
import { MAX_URI_LENGTH } from "./client.js";

export const REGISTRATION_TYPE = "https://eips.ethereum.org/EIPS/eip-8004#registration-v1";
const DATA_URI_PREFIX = "data:application/json;base64,";

/** What a reader may know about the limits the agent buys under. Amounts are decimal strings. */
export interface MandateSummary {
  /** Who enforces the limits: the network (a Soroban smart account) or the agent's own software. */
  enforcedBy: "soroban-smart-account" | "software";
  /** CAIP-2 network the agent pays on. */
  network: string;
  /** The contract account that pays, when the network enforces the mandate. */
  account?: string;
  asset: string;
  maxPerPayment?: string;
  maxPerPeriod?: string;
  period?: string;
  /** Whether the agent may only pay sellers on a list. The list itself is not published. */
  sellers?: "allowlist" | "any";
}

export interface AgentService {
  name: string;
  endpoint: string;
  version?: string;
}

export interface AgentProfileInput {
  name: string;
  description?: string | undefined;
  image?: string | undefined;
  services?: AgentService[] | undefined;
  /** Trust models the agent supports. Defaults to reputation. */
  supportedTrust?: string[] | undefined;
  /** The agent pays over x402. Defaults to true. */
  x402?: boolean | undefined;
  mandate?: MandateSummary | undefined;
}

export interface AgentProfile {
  type: string;
  name: string;
  description?: string;
  image?: string;
  services?: AgentService[];
  supportedTrust?: string[];
  x402?: boolean;
  /** AgentPOS extension. Readers that do not know it ignore it. */
  agentpos?: { v: 1; role: "buyer"; mandate?: MandateSummary };
  [key: string]: unknown;
}

export function buildAgentProfile(input: AgentProfileInput): AgentProfile {
  if (input.name.trim().length === 0) {
    throw new Stellar8004Error(
      "INVALID_INPUT",
      "An agent profile needs a name",
      "Name the agent as software, not the person behind it.",
    );
  }
  return {
    type: REGISTRATION_TYPE,
    name: input.name.trim(),
    ...(input.description ? { description: input.description } : {}),
    ...(input.image ? { image: input.image } : {}),
    ...(input.services && input.services.length > 0 ? { services: input.services } : {}),
    supportedTrust: input.supportedTrust ?? ["reputation"],
    ...(input.x402 === false ? {} : { x402: true }),
    agentpos: { v: 1, role: "buyer", ...(input.mandate ? { mandate: input.mandate } : {}) },
  };
}

/** Packs a profile into a data URI, so the profile needs no server to stay available. */
export function profileToDataUri(profile: AgentProfile): string {
  const uri = `${DATA_URI_PREFIX}${Buffer.from(JSON.stringify(profile), "utf8").toString("base64")}`;
  if (uri.length > MAX_URI_LENGTH) {
    throw new Stellar8004Error(
      "INVALID_INPUT",
      `The profile is ${uri.length} characters as a data URI`,
      `The registry accepts at most ${MAX_URI_LENGTH}. Shorten the description or host the profile at an https URL.`,
    );
  }
  return uri;
}

/** Reads a profile back from a data URI. Returns undefined for any other kind of URI. */
export function profileFromDataUri(uri: string): AgentProfile | undefined {
  if (!uri.startsWith(DATA_URI_PREFIX)) return undefined;
  try {
    const parsed = JSON.parse(
      Buffer.from(uri.slice(DATA_URI_PREFIX.length), "base64").toString("utf8"),
    ) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const profile = parsed as AgentProfile;
    return typeof profile.name === "string" && typeof profile.type === "string"
      ? profile
      : undefined;
  } catch {
    return undefined;
  }
}
