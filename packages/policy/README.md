# @agentpos/policy

Merchant policy engine (M1): the rules a merchant sets over agentic sales, evaluated **before
quoting** a cart and **again at checkout**, because the merchant's state can change in between.

```ts
import { evaluatePolicy, merchantPolicySchema } from "@agentpos/policy";

const policy = merchantPolicySchema.parse({
  maxOrderUsdc: "200",
  maxPeriodUsdc: "1000",
  period: "daily",
  maxQuantityPerItem: 5,
  excludedItems: ["limited-edition-print"],
  allowedShippingCountries: ["CL", "AR"],
  approvalThresholdUsdc: "100",
});

const decision = evaluatePolicy(policy, {
  lines: [{ itemId: "mug", quantity: 2, lineTotalUsdc: 198_000_000n }],
  totalUsdc: 198_000_000n,
  periodSpentUsdc: 0n,
  requiresShipping: true,
  shippingCountry: "CL",
});
// { decision: "allowed" } | { decision: "requires_approval", ... } | { decision: "denied", code, message, hint, details }
```

Rules, in evaluation order: `status` (suspended denies everything), the buying agent's registry
entry, excluded items, quantity per item, quantity per order, order amount, period volume,
shipping country, approval threshold.
**A denial always wins over an approval**: an order over the hard limit is never queued for a human.

The period accumulator counts settled orders **plus orders awaiting approval**. Otherwise a burst
of unapproved orders could collectively pass the limit while each looks fine alone.

Every decision carries a machine-readable `code` an agent can branch on:
`POLICY_SUSPENDED`, `POLICY_ITEM_EXCLUDED`, `POLICY_ITEM_QUANTITY`, `POLICY_ORDER_QUANTITY`,
`POLICY_ORDER_LIMIT`, `POLICY_PERIOD_LIMIT`, `POLICY_SHIPPING_COUNTRY`, `POLICY_APPROVAL_REQUIRED`,
`POLICY_AGENT_NOT_REGISTERED`, `POLICY_AGENT_REPUTATION`.

## Who is buying (Stellar 8004)

```ts
const policy = merchantPolicySchema.parse({
  agentRegistry: {
    requireRegistered: true, // only agents in the identity registry
    minFeedbackCount: 3, // with at least three feedback records
    minReputation: 80, // averaging 80 or more (stores write 100 per settled order)
    trustedReviewers: ["GSTORE..."], // whose feedback counts
  },
});

evaluatePolicy(policy, {
  ...cart,
  agent: { registered: true, agentId: 230, reputation: { count: 4, value: "100", decimals: 0 } },
});
```

The engine does not read the network. The store reads the registry (with
`@agentpos/stellar8004`), confirms that the key signing the request controls the agent, and
hands the facts in as `agent`. No facts means not registered. A reputation bound implies
registration, and a value bound implies at least one record. With `trustedReviewers` empty the
summary counts every author on record, which anyone can inflate from fresh accounts.

The engine is pure: the caller supplies the accumulated period volume, so the same function serves
the sidecar, the tests and a future dashboard preview.
