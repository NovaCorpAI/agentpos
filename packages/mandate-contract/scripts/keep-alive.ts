/**
 * Keeps the testnet deployment alive: pays the rent of the three contracts (instance and code)
 * so the network does not archive them.
 *
 * Nothing in the contracts extends their own lifetime, and a contract is born with the
 * network's minimum (about 7 days on testnet). Once archived, the account cannot pay until
 * someone restores it. Run this before that happens; it is safe to run at any time.
 *
 *   pnpm --filter @agentpos/mandate-contract keep-alive
 *   KEEP_ALIVE_DAYS=90 pnpm --filter @agentpos/mandate-contract keep-alive
 */
import { Contract, Keypair, xdr } from "@stellar/stellar-sdk";
import { payRent, type MandateChain } from "../src/index.js";
import { chainFor, explorerTx, loadConfig, readState } from "./testnet.js";

const LEDGERS_PER_DAY = 17_280;
const days = Number(process.env.KEEP_ALIVE_DAYS ?? 60);

async function lifetimes(
  chain: MandateChain,
  contracts: Record<string, string>,
): Promise<{ keys: xdr.LedgerKey[]; report: string[] }> {
  const latest = (await chain.server.getLatestLedger()).sequence;
  const left = (liveUntil: number | undefined): string =>
    liveUntil === undefined
      ? "unknown"
      : `${(((liveUntil - latest) * 5) / 86_400).toFixed(1)} days`;
  const keys: xdr.LedgerKey[] = [];
  const report: string[] = [];
  const seenCode = new Set<string>();
  for (const [name, id] of Object.entries(contracts)) {
    const instanceKey = new Contract(id).getFootprint();
    const instance = (await chain.server.getLedgerEntries(instanceKey)).entries[0];
    if (!instance) {
      report.push(`${name}: instance not found (archived already? it needs a restore, not rent)`);
      continue;
    }
    keys.push(instanceKey);
    const hash = instance.val.contractData().val().instance().executable().wasmHash();
    const codeKey = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));
    const code = (await chain.server.getLedgerEntries(codeKey)).entries[0];
    if (code && !seenCode.has(hash.toString("hex"))) {
      seenCode.add(hash.toString("hex"));
      keys.push(codeKey);
    }
    report.push(
      `${name.padEnd(8)} ${id}: instance ${left(instance.liveUntilLedgerSeq)}, code ${left(code?.liveUntilLedgerSeq)}`,
    );
  }
  return { keys, report };
}

async function main(): Promise<void> {
  if (!Number.isFinite(days) || days < 1 || days > 170) {
    throw new Error("KEEP_ALIVE_DAYS must be between 1 and 170");
  }
  const core = loadConfig();
  const state = readState();
  const chain = chainFor(core, Keypair.fromSecret(state.payerSecret));
  const contracts = { account: state.account, policy: state.policy, verifier: state.verifier };

  const before = await lifetimes(chain, contracts);
  console.log("before:");
  for (const line of before.report) console.log(`  ${line}`);

  const paid = await payRent(chain, before.keys, days * LEDGERS_PER_DAY);
  if (!paid) throw new Error("the rent transaction was not confirmed");
  console.log(`rent paid for ${days} days in ${explorerTx(paid.hash)}`);

  const after = await lifetimes(chain, contracts);
  console.log("after:");
  for (const line of after.report) console.log(`  ${line}`);
}

main().catch((error: unknown) => {
  console.error("KEEP-ALIVE FAILED", error);
  process.exit(1);
});
