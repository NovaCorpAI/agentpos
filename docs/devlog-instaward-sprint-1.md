# Devlog: Four weeks, one loop: a limit the network enforces, an agent a store can check, and three stores paid on mainnet

SCF Instaward, Stellar Chile chapter, November 2026. Sprint 1 of AgentPOS on Stellar.

AgentPOS turns an online store that already sells to people into one that AI agents can buy from.
It publishes the catalog in the formats agents read, charges USDC on Stellar over x402, and creates
the order in the system the merchant already uses. The merchant is paid straight into their own
wallet. We never hold funds or keys, and we take no percentage.

Before this Instaward the payment worked, on mainnet, in our own demo store. Three things were
missing: a spending limit that does not depend on our software behaving, a way for a store to know
which agent is buying, and stores other than our demo. This sprint was four weeks, one deliverable
each. This is what happened, including what did not go as planned.

## Week 1: the mandate, as a contract

A person gives an agent a budget: so much per payment, so much per period, only these sellers.
Until now that mandate lived in our software, next to an ordinary key. If the key leaked, the limit
protected nothing.

We wrote the mandate as a policy on an OpenZeppelin smart account on Soroban. The agent holds a
session key that can do exactly one thing: transfer the token, to an allowed seller, inside the
caps, until the session expires or the owner revokes it. Almost all the code that is ours is 375
lines. The rest is OpenZeppelin's account. Fifty-two tests go through the real host, and a mutation
run changed the contract 67 times: every change that compiled was caught.

## Week 2: paying x402 from a contract account

The plan said "an x402 purchase paid from that contract account". It took two findings to get
there. The official x402 client for Stellar always builds the signature of a classic account, so
it cannot sign for a smart account with its own signature format. We wrote a client scheme that
builds the same payment and lets the account sign, and reported the gap upstream. And the
facilitator rejects any contract event that is not the token transfer, while our policy emitted
one when it authorized. Now authorizing a payment emits nothing.

Then it worked: an agent bought in a WooCommerce store, paid from the mandate account, and a
purchase over the cap was rejected in simulation, before anything was sent. One correction to our
own application: we wrote that this would be the first x402 payment from a contract account. It
was not. Someone had reported the event problem before us.

## Week 3: an agent with a public identity

Stellar 8004, by Trion Labs, is a public registry of agents: an identity registry and a
reputation registry. We registered our buying agent and taught the store two things. Before it
quotes, it asks the network whether the key that signed the request controls the agent it claims
to be. An unregistered agent, or a key claiming someone else's agent, is refused with a code the
agent can act on. After the payment settles, the store writes a feedback record signed with the
same key that signed the receipt, carrying the receipt's hash and the payment's hash.

One command, `agentpos receipt verify`, then checks the whole chain: the receipt's signature, the
payment on the network, and the feedback that carries that receipt's hash. It ships as an open
package any x402 seller on Stellar can use.

That week also taught us about rent. A payment from the mandate account was being refused for its
fee, and almost all of the fee was storage rent: whoever read an entry first paid to extend it,
and that was the agent's first payment. Now the owner pays it when the session is issued.

## Week 4: mainnet, and what we did not deliver

The fourth deliverable was three Chilean stores on mainnet, each with its own wallet, one agent
order each, and a feedback record per order on the mainnet registry.

What exists: three stores on Impulsa, our store platform for small Chilean merchants, each with
its own address for agents. AgentPOS reads each store's catalog from the platform and publishes
only what a person approved, at the price they set. Each store proved its wallet with a
transaction signed from it, carrying a one-time code in the memo, because mobile wallets do not
sign arbitrary messages but all of them sign a payment. An agent registered on mainnet (agent 178)
bought from the three. Each payment went straight to the store's wallet, the sale showed up as
paid in the store's panel, and each store wrote its feedback. Anyone can verify the three sales
from a terminal, with the published package and no funds.

What does not exist, said plainly: these are pilot stores operated by our own team, and the
buying agent is ours too. We committed merchant addresses we do not control, and that is not met.
The sales prove the mechanism end to end on mainnet. They do not prove that a merchant we do not
know wants it. And the stores are not in the Rail402 Bazaar: it lists a store only when the
payment settles through its own facilitator, and its mainnet endpoint did not answer when we tried.

Mainnet also corrected three things testnet had hidden. A registry write at the network's base fee
was accepted and never included, so our agent's registration expired. Writing the first feedback
of the day cost 23 XLM instead of 0.16, because the reputation contract renews its own rent on a
write and that writer pays; the next two cost 0.14. And our own demo command asked for its quote
without identifying the agent, so two real orders settled with no feedback. All three are fixed,
and the two orders were repeated.

## What we learned

- **Testnet lies about cost.** Fees, rent and inclusion all behaved differently on mainnet. From
  now on a deliverable is not done until one real transaction has gone through.
- **Compose, then report.** Most of this sprint is other people's work put together: OpenZeppelin's
  account, the x402 SDK, Trion Labs' registries. Every time something did not fit, the useful
  thing was a precise report upstream, with the cause in the code.
- **Say what is not true yet.** We made two claims in our application that we had not verified,
  and one commitment we did not meet. Writing each one down cost less than leaving it.

## Next

The next sprint moves the weakest part of the design: the owner of the mandate still signs with a
key in a file. A passkey will own the account, so a person can seal, change and revoke a mandate
from a phone, and stores will accept a second Stellar payment protocol, MPP Charge, so that they
keep selling when a facilitator fails. Before that, the open item from this sprint: merchants who
are not us.

Code: https://github.com/NovaCorpAI/agentpos (Apache-2.0). Reviewer guide:
https://github.com/NovaCorpAI/agentpos/blob/main/docs/reviewer-guide.en.md
