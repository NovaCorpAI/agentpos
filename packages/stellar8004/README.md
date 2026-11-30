# @agentpos/stellar8004

[Español](./README.es.md)

Agent identity and reputation for anyone who sells over x402 on Stellar.

[Stellar 8004](https://stellar8004.com) (by Trion Labs) is ERC-8004 on Soroban: a public
identity registry where each agent is a token with an owner and a profile, and a reputation
registry where the agent's clients write feedback about it. This package is what a seller
needs from those registries, and nothing else:

1. **Before you quote:** is the agent registered, and does the key that signed this request
   control it?
2. **After you are paid:** write feedback about the agent, tied to your signed receipt.
3. **Later, anyone:** check that a receipt and the feedback on the network match.

It talks to the registry contracts directly through Soroban RPC with `@stellar/stellar-sdk`.
Everything it takes and returns is plain data (addresses, numbers, hex strings), so it does
not care which version of the SDK the rest of your application uses.

Status: used on testnet. It is not audited, and neither are the registries. Apache-2.0.

## Install

```bash
npm install @agentpos/stellar8004
```

Node 22.5 or later.

## Read the registry (no key)

```ts
import { Stellar8004 } from "@agentpos/stellar8004";

const registry = new Stellar8004({ network: "stellar:testnet" });

const agent = await registry.getAgent(230);
// { agentId: 230, owner: "G...", wallet: undefined, uri: "data:application/json;base64,..." }
// undefined when no such agent exists

// The check that makes a claimed agent id believable:
const itIsThem = await registry.controls(keyThatSignedTheRequest, 230);

const summary = await registry.summary(230, { reviewers: [storeYouTrust] });
// { count: 2, value: "100", decimals: 0, reviewers: ["G..."] }
```

`controls` is true when the address owns the agent's token, is approved for it, or is the
wallet the owner declared. A key can only borrow the reputation of an agent it controls.

The registry computes a summary **per list of feedback authors**, on purpose: whose word
counts is the reader's decision. Without `reviewers`, every author on record is counted,
and anyone can inflate that from fresh accounts. If you refuse sales on reputation, name the
authors you trust.

On mainnet pass your own RPC: `new Stellar8004({ network: "stellar:pubnet", rpcUrl })`.

## Write feedback (your key)

```ts
import { ORDER_FEEDBACK_TAG, SETTLED_ORDER_VALUE, keypairSigner } from "@agentpos/stellar8004";

const signer = keypairSigner(process.env.STORE_FEEDBACK_SECRET);

const { txHash, feedbackIndex } = await registry.giveFeedback(signer, {
  agentId: 230,
  value: SETTLED_ORDER_VALUE, // 100, with no decimals
  tag1: ORDER_FEEDBACK_TAG, // "agentpos.order"
  tag2: paymentTxHash, // the settled payment, 64 hex characters
  endpoint: "https://shop.example",
  feedbackUri: `https://shop.example/agentpos/receipts/${receiptHash}`,
  feedbackHash: receiptHash, // SHA-256 of the signed receipt
});
```

The signer is yours: a `TransactionSigner` is anything with a `publicKey` and a
`signTransaction(xdr, networkPassphrase)`, so a wallet or an HSM fits. `keypairSigner` wraps
a local secret seed. The signing account pays the network fee of each call, so it needs a
little XLM and nothing else.

What it cost us on testnet on 2026-11-30, as charged by the network:

| Call                                                                    | Fee       |
| ----------------------------------------------------------------------- | --------- |
| `register`                                                              | 0.175 XLM |
| `give_feedback`, the first record an author writes about an agent       | 0.161 XLM |
| `give_feedback`, a later record by the same author about the same agent | 0.065 XLM |

Mainnet fees are set by mainnet: measure before you budget.

The registry refuses feedback from the agent's own owner (`SelfFeedback`).

Writing to mainnet needs `allowMainnet: true` in the constructor. Feedback and registrations
are permanent.

### Writing it once

A transaction can land after you stopped waiting for it. Before you retry, ask the registry:

```ts
const already = await registry.findFeedback(agentId, signer.publicKey, {
  tag1: ORDER_FEEDBACK_TAG,
  tag2: paymentTxHash,
});
if (!already) await registry.giveFeedback(signer, input);
```

A transaction is valid for 60 seconds. If you wait longer than that between attempts, the
earlier one has either landed (and `findFeedback` sees it) or can no longer land, so the same
payment never gets two records. `@agentpos/site` does exactly this, with a queue that
survives restarts.

## Register an agent

```ts
import { buildAgentProfile, profileToDataUri } from "@agentpos/stellar8004";

const profile = buildAgentProfile({
  name: "Acme buyer agent",
  description: "Buys office supplies inside a spending mandate.",
  mandate: {
    enforcedBy: "soroban-smart-account",
    network: "stellar:testnet",
    account: "C...",
    asset: "USDC",
    maxPerPayment: "3",
    maxPerPeriod: "6",
    sellers: "allowlist",
  },
});

const { agentId, txHash } = await registry.register(agentSigner, profileToDataUri(profile));
```

The profile is public, and as a data URI it is on chain for good. `buildAgentProfile` has no
field for a person's name, email or address: it describes the agent as software and the
limits it works under. The list of allowed sellers is not published, only whether there is
one.

## Verify a receipt against the network

```ts
import { verifyReceiptFeedback } from "@agentpos/stellar8004";

const result = await verifyReceiptFeedback(registry, {
  receiptHash, // SHA-256 of the receipt you hold
  storeSigner, // the key that signed the receipt
  agentId,
  paymentTxHash, // the payment the receipt records
  feedbackTxHash, // the transaction that wrote the feedback
});
// result.level: "receipt-hash" | "payment" | "none"
```

| Level          | What the network confirmed                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `receipt-hash` | Feedback about this agent, authored by the receipt's signer, names this payment and carries this receipt's hash. The full proof.                  |
| `payment`      | The signer's feedback about this payment exists and is not revoked. The receipt hash was not compared, because no feedback transaction was given. |
| `none`         | Something does not match. `result.issues` says what, with a code.                                                                                 |

Two reads are involved, because the registry keeps the two facts in two places. Its state
holds each record with its tags, so the record is found by `tag2` and that read never
expires. The hash is an argument of `give_feedback` that the registry does not keep in its
state (as in ERC-8004), so it is read from the transaction that wrote the feedback: from the
RPC while it still has it, and from Horizon after that.

## The convention

Three small agreements make a buyer, a store and a verifier written by different people meet.
They are the whole protocol this package adds on top of the registries.

| What                                               | Value                                                                                                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request header in which a buyer names its agent id | `x-agent-registry-id: <id>`. It counts only on a request signed by a key for which `controls(key, id)` is true.                                                             |
| Feedback for a settled order                       | `value` 100, `value_decimals` 0, `tag1` `agentpos.order`, `tag2` the payment's transaction hash.                                                                            |
| Evidence                                           | `feedback_hash` is the SHA-256 of the store's signed receipt, `feedback_uri` is where the store serves it, and the feedback is authored by the key that signed the receipt. |

## Errors

Every failure is a `Stellar8004Error` with a `code`, a `hint`, and `retryable`.

| Code                      | Meaning                                                                                                                         |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `REGISTRY_UNAVAILABLE`    | The RPC could not be reached. Retry later.                                                                                      |
| `REGISTRY_REJECTED`       | The contract refused the call. `contractCode` and `contractError` say why (for example `SelfFeedback`). Retrying will not help. |
| `TRANSACTION_UNCONFIRMED` | Sent, not confirmed in time. `txHash` is set: look it up before sending again.                                                  |
| `TRANSACTION_FAILED`      | The network refused or failed the transaction.                                                                                  |
| `INVALID_INPUT`           | The call was refused before reaching the network.                                                                               |
| `MAINNET_NOT_CONFIRMED`   | A write on mainnet without `allowMainnet: true`.                                                                                |
| `RPC_URL_REQUIRED`        | Mainnet needs an explicit RPC URL.                                                                                              |
| `NETWORK_UNSUPPORTED`     | The registries exist on `stellar:testnet` and `stellar:pubnet` only.                                                            |

## Why not the vendor SDK

`@trionlabs/stellar8004` is the registries' own SDK. In November 2026 it was at 0.0.13, built
on `@stellar/stellar-sdk` 17 and with a browser wallet as a peer dependency, while
`@x402/stellar` 2.30 (the payment path of an x402 seller) was on SDK 16. Loading two SDK
versions and passing objects between them is the kind of mismatch that fails at run time, in
the payment path. The calls a seller needs are ordinary contract calls, so this package makes
them directly and exchanges only plain data. The contract ids are the ones the vendor
publishes. Our first test of the registries, with the vendor SDK, is in
[`spikes/stellar8004`](../../spikes/stellar8004).

## Try it

```bash
pnpm --filter @agentpos/stellar8004 probe:testnet
```

It funds two throwaway testnet keys, registers an agent, writes feedback from the other key,
reads everything back and checks that the registry refuses feedback from the agent's owner.
