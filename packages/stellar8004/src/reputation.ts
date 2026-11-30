/**
 * Comparing a reputation summary against what a seller asks for. Kept apart from the client
 * so it stays a pure function: same summary, same requirement, same answer, no network.
 */
import type { ReputationSummary } from "./client.js";

export interface ReputationRequirement {
  /** Fewest feedback records the agent must have. */
  minCount?: number | undefined;
  /**
   * Lowest average value accepted, as a whole number on the scale the feedback uses. AgentPOS
   * stores write 100 for a settled order, so 80 reads as "80 out of 100".
   */
  minValue?: number | undefined;
}

export interface ReputationCheck {
  ok: boolean;
  /** Which bound failed, for the refusal an agent receives. */
  failed?: "count" | "value";
}

export function meetsReputation(
  summary: Pick<ReputationSummary, "count" | "value" | "decimals">,
  requirement: ReputationRequirement,
): ReputationCheck {
  // A value bound says nothing about an agent nobody has rated, so it implies one record.
  const minCount = Math.max(requirement.minCount ?? 0, requirement.minValue !== undefined ? 1 : 0);
  if (summary.count < minCount) return { ok: false, failed: "count" };
  if (requirement.minValue !== undefined) {
    // Integers only: the summary's value is an i128 scaled by 10^decimals.
    const scaled = BigInt(requirement.minValue) * 10n ** BigInt(summary.decimals);
    if (BigInt(summary.value) < scaled) return { ok: false, failed: "value" };
  }
  return { ok: true };
}
