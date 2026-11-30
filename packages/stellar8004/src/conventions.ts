/**
 * The small conventions AgentPOS adds on top of the registries, so a buyer, a store and a
 * verifier written by three different people still meet.
 */

/**
 * Request header in which a buying agent names its id in the identity registry. It only
 * counts on a request signed by a key that controls that agent; the store checks it on the
 * network. The network is the store's own.
 */
export const AGENT_REGISTRY_ID_HEADER = "x-agent-registry-id";

/** Value an AgentPOS store writes for an order that settled: 100, with no decimals. */
export const SETTLED_ORDER_VALUE = 100;

/** Parses the header's value. Returns undefined when it is not an agent id. */
export function parseAgentRegistryId(value: string | null | undefined): number | undefined {
  if (value === null || value === undefined) return undefined;
  const text = value.trim();
  if (!/^\d{1,10}$/.test(text)) return undefined;
  const id = Number(text);
  return id <= 0xffffffff ? id : undefined;
}
