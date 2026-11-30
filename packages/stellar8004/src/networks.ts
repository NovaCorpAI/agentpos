/**
 * Where the Stellar 8004 registries live. The contract ids are the ones Trion Labs publishes
 * in `@trionlabs/stellar8004` (checked against version 0.0.13 on 2026-11-30); they are data
 * here, so this package carries no dependency on that SDK.
 */
import { Networks } from "@stellar/stellar-sdk";
import { Stellar8004Error } from "./errors.js";

export const STELLAR8004_NETWORKS = ["stellar:testnet", "stellar:pubnet"] as const;
export type Stellar8004Network = (typeof STELLAR8004_NETWORKS)[number];

export interface Registries {
  /** ERC-8004 identity registry: one token per agent. */
  identity: string;
  /** ERC-8004 reputation registry: feedback about an agent, written by its clients. */
  reputation: string;
  validation: string;
}

export interface NetworkProfile {
  network: Stellar8004Network;
  networkPassphrase: string;
  registries: Registries;
  /** Public Soroban RPC, when the network has one that needs no key. */
  defaultRpcUrl: string | undefined;
  horizonUrl: string;
  explorerTx: (hash: string) => string;
}

const PROFILES: Record<Stellar8004Network, NetworkProfile> = {
  "stellar:testnet": {
    network: "stellar:testnet",
    networkPassphrase: Networks.TESTNET,
    registries: {
      identity: "CDE3K4COIAGWNNJQQLL26SYI3KBJF5FUDHXG5FA6GYDJCG7T5V7FIWZH",
      reputation: "CBZEAGIEI3HXMDRLF44KLQJQQOH6LCYWWSGJVSYQYQO2HQ6DDGZ7HT55",
      validation: "CC5USZRO26MOIAVNYTTJDS63C2OBBLREOAOET4CPF2EZWO3YFKLMO3SL",
    },
    defaultRpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
    explorerTx: (hash) => `https://stellar.expert/explorer/testnet/tx/${hash}`,
  },
  "stellar:pubnet": {
    network: "stellar:pubnet",
    networkPassphrase: Networks.PUBLIC,
    registries: {
      identity: "CBGPDCJIHQ32G42BE7F2CIT3YW6XRN5ED6GQJHCRZSNAYH6TGMCL6X35",
      reputation: "CBOIAIMMWAXI57OATLX6BWVDQLCC4YU55HV6MZXFRP6CBSGAMXSTEPPA",
      validation: "CBT6WWEVEPT2UFGFGVJJ7ELYGLQAGRYSVGDTGMCJTRWXOH27MWUO7UJG",
    },
    // Mainnet has no keyless public RPC we would vouch for: the caller names its provider.
    defaultRpcUrl: undefined,
    horizonUrl: "https://horizon.stellar.org",
    explorerTx: (hash) => `https://stellar.expert/explorer/public/tx/${hash}`,
  },
};

export function isStellar8004Network(value: string): value is Stellar8004Network {
  return (STELLAR8004_NETWORKS as readonly string[]).includes(value);
}

export function networkProfile(network: string): NetworkProfile {
  if (!isStellar8004Network(network)) {
    throw new Stellar8004Error(
      "NETWORK_UNSUPPORTED",
      `Stellar 8004 has no registries on '${network}'`,
      `Use one of: ${STELLAR8004_NETWORKS.join(", ")}.`,
    );
  }
  return PROFILES[network];
}
