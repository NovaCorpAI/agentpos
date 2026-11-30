# @agentpos/mandate-contract

[Español](./README.es.md)

Client for the AgentPOS mandate contracts on Soroban: deploy them, issue and revoke an
agent's session, set its mandate, read what it has spent, and sign a payment the way the
account expects. The contracts themselves, and what they enforce, are in
[`contracts/`](../../contracts/README.md).

**Status: testnet only, not audited.** Not published to npm yet.

## What it does

| Function                                               | What it is                                                                      |
| ------------------------------------------------------ | ------------------------------------------------------------------------------- |
| `deployContract`, `deployMandateAccount`, `uploadWasm` | Put the contracts on the network                                                |
| `issueSession`                                         | Owner operation: a session for the agent's key, with its mandate and its expiry |
| `setMandate`                                           | Owner operation: change the caps and the sellers of a session                   |
| `revokeSession`                                        | Owner operation: remove the session; the next payment finds no rule             |
| `getMandate`                                           | Read a session's caps, sellers and what it spent in the current period          |
| `signMandateAuthEntry`                                 | Sign an authorization entry of the account, as the owner or as the agent        |

Every key is a local `Keypair` the caller holds. Nothing here stores a key or sends one
anywhere. The fee payer of a transaction only pays network fees; it has no power over the
account.

## Paying with x402 from the account

The account signs with its own format, so the stock x402 client cannot sign for it. The
core's adapter has a client scheme that builds the same payment and lets the account sign:

```ts
import { createContractAccountScheme } from "@agentpos/core";
import { signMandateAuthEntry } from "@agentpos/core";

const scheme = createContractAccountScheme({
  address: account, // the mandate account, C...
  authorize: (entry, validUntilLedger, networkPassphrase) =>
    signMandateAuthEntry(
      entry,
      { account, contextRuleId: session, verifier, keys: [agentKey] },
      validUntilLedger,
      networkPassphrase,
    ),
});
```

Verify and settle stay the facilitator's. A payment the mandate refuses never gets signed
into a payable transaction: the scheme throws `PAYMENT_REJECTED`, and
`details.contractCode` carries the contract's reason (4105 over the cap per payment, 3221
over the cap per period, 4106 seller not allowed, 3002 session expired, 3000 session revoked).

## Run it on testnet

Requirements: the contracts built to WASM (`stellar contract build` in `contracts/`), and
in the environment `AGENTPOS_FACILITATOR_API_KEY` and, to fund the account,
`SMOKE_USDC_SOURCE_SECRET` (an account that holds testnet USDC, see
<https://faucet.circle.com>).

```bash
pnpm --filter @agentpos/mandate-contract deploy:testnet   # contracts, account, one session
pnpm --filter @agentpos/mandate-contract gate:x402        # pay within the cap, then over it
```

`deploy:testnet` generates throwaway testnet keys, keeps them in `.agentpos/` (git-ignored)
and writes the contract ids to `contracts/deployments/testnet.json`. `gate:x402` pays
0.5 USDC from the account through the facilitator and prints the settled transaction, then
tries 1.5 USDC against a cap of 1 and prints the refusal.

## The purchase, end to end

```bash
pnpm demo:up          # the WooCommerce demo store
pnpm e2e:mandate      # needs a deployment (deploy:testnet)
```

An agent buys in a real AgentPOS store and pays from the mandate account: the store answers
402, the agent signs with its session key, the facilitator settles, the order is created in
WooCommerce with the transaction hash, and the store's signed receipt is verified offline.
Then the agent tries two items against a session capped at the price of one. The buyer's own
mandate is set loose on purpose in this run, as if the agent's software were wrong or
compromised, so the refusal shown is the network's: the account answers 4105, the balance does
not move and the period shows one payment.

The run returns the price from its throwaway seller to the account, so it can be repeated.
With `AGENTPOS_CHECKOUT_ASSET=XLM` the session is scoped to the native asset and friendbot
funds everything; that is how CI runs it (job `e2e-mandate-account`), with a deployment of
its own that `AGENTPOS_MANDATE_STATE_FILE` keeps apart from the reference one.

`scripts/probe-no-policy.ts` is the probe that isolated the one thing a facilitator does not
accept from a smart account: a contract event emitted while authorizing. It is kept as a
record of that finding.

## Identity and reputation, end to end

```bash
pnpm build
pnpm e2e:reputation
```

The same store and the same mandate account, with the agent's public record on
[Stellar 8004](https://stellar8004.com):

1. The agent's key registers the agent in the identity registry. Its public profile carries
   the limits of the mandate account and no personal data.
2. The store only sells to registered agents. An unregistered agent is refused with
   `POLICY_AGENT_NOT_REGISTERED`, and a key that claims the registered agent's id is refused
   with `AGENT_REGISTRY_MISMATCH`.
3. The registered agent buys, paying from the mandate account. The order is created in
   WooCommerce.
4. The store writes feedback to the reputation registry, signed with its receipt key, with
   the receipt's hash and the payment's transaction hash. Processing the order again writes
   nothing.
5. `agentpos receipt verify` checks the receipt's signature, the payment on the ledger and
   the feedback on the registry.

The registry side is [`@agentpos/stellar8004`](../stellar8004), which any x402 seller on
Stellar can use without the rest of AgentPOS.

## Reported upstream

Building this surfaced two gaps between x402 on Stellar and smart accounts. Both are public,
with reproductions and settled testnet transactions as evidence.

| What                                                                                     | Where                                                                  | Our part                                                                                                                                                                                                                                           |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The x402 client scheme cannot sign for a contract account with its own signature value   | [x402 issue 4453](https://github.com/x402-foundation/x402/issues/4453) | Reported by us, with the cause in the code, a fix and an offer to send the PR. `createContractAccountScheme` in the core is that fix, in use                                                                                                       |
| The facilitator refuses a payment whose account emits a contract event while authorizing | [x402 issue 3764](https://github.com/x402-foundation/x402/issues/3764) | Reported before us by someone else. We [confirmed it independently](https://github.com/x402-foundation/x402/issues/3764#issuecomment-7198315698), showed that an account that emits nothing settles, and measured what these payments cost in fees |

Until the second one changes, a policy that wants to be payable through x402 stays silent on
the payment path, which is why `mandate-policy` copies one function of OpenZeppelin's library.
If the first one is fixed, the scheme in the core goes away and the stock client is used.

## Known limits

- **Rent.** Almost all of the network fee of a payment from the account was storage rent. An
  entry is born with the network's minimum lifetime (about 7 days on testnet) and the account
  contracts extend what they read to 30 days, so whoever reads first pays. For a session that
  was the agent's first payment: between 3 and 6 extensions of about 0.02 XLM each. Measured on
  testnet on 2026-11-30, that put a payment's fee between 0.08 and 0.115 XLM, and the
  facilitator refused the ones above about 0.1 XLM with
  `invalid_exact_stellar_payload_fee_exceeds_maximum`. `issueSession` now pays that rent from
  the fee payer right after it issues the session (`payRent`): between 0.065 and 0.133 XLM per
  session, and a payment's fee drops to 0.010 XLM. An account left idle for more than 29 days
  pays the extension again on its next payment. Who should pay rent, and for how long, is a
  question for the audit.
- **Lifetime.** Nothing in the contracts extends their own lifetime, and a contract is born
  with the network's minimum (about 7 days on testnet). Once archived, the account cannot pay
  until it is restored. `pnpm --filter @agentpos/mandate-contract keep-alive` pays the rent of
  the three contracts, 60 days by default. The reference deployment was 2.8 days from being
  archived when this was written (2026-11-30).
- Signers are Ed25519 keys behind the verifier contract. Passkeys and delegated signers are
  not supported yet.
- One context rule per signature: a transaction that needs the account to authorize two
  different contexts is not supported.
- Testnet only. The scripts exit on any other network.
