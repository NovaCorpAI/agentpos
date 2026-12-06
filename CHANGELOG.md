# Changelog

All public packages share one version. Dates are the day the tag was pushed.

## 0.1.11 (2026-12-06)

- Connectors: `ImpulsaConnector`, for a store on Impulsa (impulsaapp.cl). It reads the store's
  catalog from the platform's public agent API and records the paid sale in the store's panel,
  once per transaction hash. Products with variants are left out for now.
- Store: `platform: "impulsa"` in `agentpos.config.json`, with `impulsa.slug`, builds that
  connector from configuration (`AGENTPOS_IMPULSA_BRIDGE_SECRET` in the environment), so the CLI
  and the sidecar image serve the store with no custom script. See `docs/impulsa.en.md`.
- Store: `agentpos confirm --prices <file>` confirms exactly the items in a price list the
  merchant approved, by item id, product id or SKU. A key that matches no draft, or more than
  one, is reported and skipped.
- Store: `agentpos wallet link | verify | show`. The merchant proves the wallet the store is
  paid into is theirs with a transaction signed from it, carrying a one-time code in its memo.
  AgentPOS reads the public record from Horizon: no key and no signature passes through it.
- Stellar 8004, fix: a registry write bids the inclusion fee the network asks (the 99th
  percentile of recent Soroban inclusion fees, between 1,000 and 100,000 stroops). At the base
  fee, mainnet accepted the transaction and never included it, and it expired unconfirmed.
- Buyer, fix: a mainnet profile takes its RPC from `AGENTPOS_RPC_URL`. Without it the buyer
  could not start on mainnet from the CLI.
- Buyer, fix: a paying `agentpos-buyer demo` asks for its quote as the registered agent. It
  created its cart anonymously, so a profile registered in Stellar 8004 bought without its
  identity and the store wrote no feedback.
- Docs: `docs/reviewer-guide.en.md` and `.es.md`, three mainnet sales checked from receipt to
  network with one command, then the whole purchase on testnet.

## 0.1.10 (2026-11-30)

- Mandate account, testnet only: `keep-alive` pays the rent of the three contracts so the
  network does not archive them.
- Buyer, fix: the period limit holds when the store misbehaves. The amount is written to the
  spending log before the payment leaves and resolved afterwards. A signed payment the store
  never confirmed stays counted, shown as `UNRESOLVED`, until the human runs
  `agentpos-buyer log void <id>`. Before, a store that took the payment and answered with an
  error left nothing in the log, and the agent could keep buying past the limit.
- Buyer, fix: two purchases at the same moment cannot both pass the period limit. The check
  and the reservation happen under a lock file, across processes too.
- Buyer, fix: the MCP server is bound to the profile it was started with. A tool call could
  name any profile on the machine, and with it another mandate and another key. A mandate
  edited on disk now applies to the next purchase without a restart.
- Buyer, fix: a human approval counts only for the site and the total the person saw. Profile
  names and cart ids are validated before they reach a file name.
- Buyer: the cart read and the paid checkout have time limits (20 and 120 seconds).
- WooCommerce, fix: one payment, one order. Before creating an order the connector looks for
  the one an earlier attempt may have created (by transaction id, or by the AgentPOS order id
  in its meta), so a create that timed out or whose answer was lost is not repeated. Requests
  to the store now have a 20 second limit (`timeoutMs`).
- Store, fix: one push per order at a time, and one retry pass at a time. A slow platform got
  the same order posted by the settlement, the retry worker and a manual retry.
- Store, fix: a cart is paid once. A request to pay a cart that is already paid gets
  `CART_ALREADY_PAID` with the existing order instead of a new 402, and a second signed payment
  that arrives while the first is being settled gets `PAYMENT_IN_PROGRESS`. Before, a retry
  after a lost response was charged again, silently.
- Store, fix: if a second payment settles for a paid order anyway, the order is left as it
  was and `DUPLICATE_PAYMENT` (critical) asks the merchant to refund it. It used to overwrite
  the first payment.
- Store, fix: a payment and its paid order are written in one transaction, and an order left
  with a recorded payment and no paid status is finished on the next callback.
- Store, fix: a payment that settled and could not be recorded raises `PAYMENT_WITHOUT_ORDER`
  with the transaction hash and is never swept as an expired quote. It was only a log line.
- Store, fix: the retry loop finds orders waiting for the platform oldest first, in SQL. With
  more than 500 newer paid orders, an older stuck one dropped out of the retries and of
  `/health`.
- Store: a background job that fails three times in a row raises `BACKGROUND_JOB_FAILING`, and
  feedback that cannot be written raises `FEEDBACK_NOT_WRITTEN`. They were log lines only.
  `/health` reports the feedback queue.
- Store, fix: the alert webhook is tried three times, and an answer that is not 2xx counts as a
  failure. One lost request used to lose the alert.
- Release: the workflow publishes only a commit of `main` whose CI run is green, and waits for
  it. 0.1.8 and 0.1.9 were tagged seconds after merging, before the testnet jobs had reported.
- Release: `release:check --registry` refuses to start when a public package is not on npm yet,
  instead of stopping half way with some packages already published.
- CI: a merge to `main` no longer cancels the run of the merge before it, and the testnet jobs
  fail on `main` when the facilitator key is missing instead of ending green untested.
- Store: `agentpos backup` copies the receipt signing key next to the database.
- CI: every GitHub Action is pinned to a commit, and the gitleaks image to a digest.
- Store: a payment that settled on Stellar while the store died before recording it is now
  noticed. The store reads from Horizon what the wallet in `payTo` received and raises
  `PAYMENT_WITHOUT_ORDER` for money with no order behind it, as extra networks already did.
  Where it stopped reading, and what is still unmatched, survive a restart.
  `"reconcile": { "ownNetwork": false }` turns it off.
- Store, fix: the per-IP limits can no longer be dodged by changing `X-Forwarded-For`. The
  caller's address is the entry the proxy wrote, counted from the right by `rateLimit.proxyHops`
  (1 by default; 2 behind a CDN and your own proxy; 0 when reached directly). Callers with no
  address no longer share one bucket.

## 0.1.9 (2026-11-30)

- No code changes. `@agentpos/stellar8004` is now published by the release workflow like every
  other package, so this version carries its provenance attestation. Its first version, 0.1.8,
  was published by hand because npm does not accept trusted publishing for a package that does
  not exist yet.

## 0.1.8 (2026-11-30)

- New package `@agentpos/stellar8004`: agent identity and reputation on Stellar 8004 for any
  x402 seller on Stellar. Reads the identity and reputation registries, writes feedback tied to
  a signed receipt, and verifies that link from the network. It calls the registry contracts
  directly and exchanges plain data, so it does not depend on the vendor SDK or on its version
  of `@stellar/stellar-sdk`.
- Store: `"stellar8004": { "enabled": true }` reads the registry before quoting. An agent names
  its id in `x-agent-registry-id` on a signed request, and the store believes it only when the
  signing key controls that agent on the network. New policy rules under `policy.agentRegistry`:
  `requireRegistered`, `minFeedbackCount`, `minReputation`, `trustedReviewers`. New refusals:
  `POLICY_AGENT_NOT_REGISTERED`, `POLICY_AGENT_REPUTATION`, `AGENT_REGISTRY_MISMATCH`,
  `AGENT_REGISTRY_UNAVAILABLE`.
- Store: after each settled order from a registered agent, one feedback record on the
  reputation registry, signed with the store's receipt key, carrying the receipt's hash and the
  payment's transaction hash. One record per payment, with retries; it never delays an order.
  The receipt key now needs a little XLM for network fees. `agentpos feedback` shows the queue.
- `agentpos receipt verify <file or URL>`: a third party checks a receipt's signature, its
  chain, the payment on the ledger and the feedback on Stellar 8004.
- Buyer: `agentpos-buyer agent register | show | forget`. A registered profile signs its cart
  requests (RFC 9421) and sends its agent id. The public profile it registers carries the
  mandate's limits and no personal data.
- Buyer, fix: a store's refusal about policy or identity (`POLICY_*`, `AGENT_*`) now reaches the
  agent with its own code instead of `SITE_UNREACHABLE`.
- Receipts, fix: `verifyPaymentOnChain` confirms a payment in native XLM (Horizon reports it
  with an asset type and no code).
- Mandate account, testnet only: `issueSession` now pays the storage rent of the session it
  issues. That rent used to fall on the agent's first payment and put its network fee at or
  above what the facilitator accepts (0.08 to 0.115 XLM against a ceiling near 0.1). A payment
  now costs 0.010 XLM in fees.

## 0.1.7 (2026-11-26)

- Core, fix: an encrypted key file could not be written or opened on Node 24.14 ("memory limit
  exceeded"), which broke `agentpos-buyer init` and unlocking the buyer's wallet. `scrypt` with
  our parameters needs exactly Node's default memory limit; the limit is raised. The parameters
  do not change, so key files already written still open.
- Dependency advisories: `hono` 4.13.16, `@hono/node-server` 2.1.6, `fast-xml-parser` 5.12.0 and
  `follow-redirects` 1.16.2 or later (via the Stellar SDK's axios).
- Buyer, testnet only: a profile can pay from a mandate account, a Soroban smart account that
  holds the funds and enforces the mandate on the network: `agentpos-buyer account link`,
  `unlink` and `show`, and the MCP tool `get_mandate_account`. The contracts are not audited: a
  linked profile on mainnet refuses to pay.
- Core, testnet only: an x402 client scheme for a Stellar payer that is a contract account with
  its own signature format (`createContractAccountScheme`), and the signing for an OpenZeppelin
  smart account (`signMandateAuthEntry`, `readMandateSession`). Verify and settle stay the
  facilitator's.

## 0.1.6 (2026-11-09)

- Ready for Bell, Protocol 30 (mainnet vote on 23 November 2026): `@stellar/stellar-sdk` moves
  to 16.4.1, which decodes Protocol 30 ledgers, and every `@x402/*` package moves to 2.30.0.
  Verified on testnet, already on Protocol 30: the smoke payment and the full agent purchase
  (scan, publish, mandate, x402 settle, paid WooCommerce order) pass. Muxed contract addresses
  (`W...`, CAP-84) are not accepted yet; they wait for SDK 17 support in `@x402/stellar`.

## 0.1.5 (2026-10-29)

- Site: a signed payment the facilitator refuses comes back as a typed error with the network
  instead of a bare 402 (risk F3): `PAYMENT_DECLINED` (new code: refused without a documented
  reason, how a failed compliance screen shows up on Circle's facilitator), `INSUFFICIENT_FUNDS`,
  `PAYMENT_REJECTED`, `PAYMENT_PENDING` or `FACILITATOR_UNAVAILABLE`. A decline raises a
  `PAYMENT_DECLINED` warning alert at most once an hour per network.
- Buyer: `buy` keeps the store's error code. After a decline it pays that cart again only once the
  human approves it, and never on the network that declined.

## 0.1.4 (2026-10-27)

- Site: the store's own network degrades like the extra ones (risk F5). While its facilitator
  cannot settle, the 402 offers the extra networks alone; when no network can settle, checkout
  answers `FACILITATOR_UNAVAILABLE` (retryable, `Retry-After: 60`) instead of a 500.
- Dependency advisory: qs moved to 6.16.1 (GHSA-6pq8-jhm2-2vcw, via the MCP SDK's express).

## 0.1.3 (2026-10-27)

- Site: payments are keyed by network plus transaction hash (risk D2), so a payment on one
  network never stands in for one on another; EVM hashes are compared case-insensitively. Stores
  created before this release migrate their payments table once at startup, in a transaction,
  each row keeping its own network; take a backup first (`npx @agentpos/site backup`).
  `SiteStorage.getPayment` now takes the network first.
- Buyer: the mandate gains `allowedNetworks` (CAIP-2). Absent, the agent pays only on the
  profile's own network; listed, `BuyerService` uses the extra networks a rail brings
  (`networks`). The period limit adds up spending on every network (M2, M3). New error code
  `NETWORK_NOT_ALLOWED`; `createBuyerFetch` accepts network extensions.

## 0.1.2 (2026-10-27)

- Site: an extra network whose facilitator is down (Arc, for example) is left out of the 402
  until it is back, so the store stays payable on its own network. The sidecar no longer exits
  when a facilitator is unreachable at startup: it syncs with the facilitators itself and syncs
  again when a network recovers. `/agentpos/health` reports extra networks under `networks`.
- Site: reconciliation of extra networks. A rail can bring a `PaymentWatcher`; the sidecar
  compares what the merchant's wallet received with the payments it recorded and raises
  `PAYMENT_WITHOUT_ORDER` for money with no order. `createAgentPOS` accepts `x402Networks`.

## 0.1.1 (2026-10-27)

- Published through npm trusted publishing (OIDC) instead of a token, with provenance
  attestations on every package.
- Dependency advisories: zod, body-parser, undici and fast-uri moved to patched versions inside
  the monorepo. `@x402/core` still declares zod 3, which has no patch for GHSA-mrhx-c7xc-m3w5;
  the `@agentpos/core` README shows the one-line override for projects that install from npm.

## 0.1.0 (2026-10-26)

First publication on npm of the open base: `@agentpos/core`, `@agentpos/site`,
`@agentpos/scanner`, `@agentpos/connectors`, `@agentpos/policy`, `@agentpos/approvals`,
`@agentpos/identity`, `@agentpos/receipts`, `@agentpos/mcp-buyer`, `@agentpos/measure`, plus
the unscoped command wrappers `agentpos` and `agentpos-buyer`.

Everything the packages do is described in their READMEs and in `docs/`; the loop they
implement (discover, quote, pay with x402 on Stellar, order created only after settlement,
signed receipt) is proven on mainnet in `docs/EVIDENCE.md`.
