# A store on Impulsa

For a store that lives on [Impulsa](https://impulsaapp.cl), a store platform for small Chilean
merchants. AgentPOS reads the store's catalog from the platform, charges USDC on Stellar, and
records the paid sale in the store's own panel. Impulsa never touches the money: it goes from the
buyer to the merchant's wallet in one transaction.

In Spanish: [impulsa.es.md](impulsa.es.md) · WooCommerce: [quickstart-merchant.en.md](quickstart-merchant.en.md)

## What is different from a WooCommerce store

| | WooCommerce | Impulsa |
| --- | --- | --- |
| Where AgentPOS runs | Next to the store, on the merchant's server | On its own host, one process per store |
| Catalog source | WooCommerce REST API | Impulsa's public agent API (`/api/agentic/{slug}/catalogo`) |
| Order | A WooCommerce order | A paid sale in the store's panel |
| Secret on the AgentPOS side | The store's REST key | One bridge secret, issued by the platform |
| The human storefront | Same domain | Stays on Impulsa, untouched |

The agent-facing store needs a host of its own (`https://<slug>.agentes.impulsaapp.cl`), not a
path inside the platform's domain: agents sign their requests over the host and the path, and
discovery files (`/openapi.json`, `/llms.txt`, `/.well-known/ucp`) live at the root.

## 1. Configuration

`agentpos.config.json`:

```json
{
  "siteUrl": "https://my-store.agentes.impulsaapp.cl",
  "displayName": "My Store",
  "payTo": "G...",
  "platform": "impulsa",
  "impulsa": { "slug": "my-store" },
  "locale": "es",
  "fiatCurrency": "CLP"
}
```

`.env`:

```
AGENTPOS_NETWORK=testnet
AGENTPOS_FACILITATOR_API_KEY=<your facilitator key>
AGENTPOS_IMPULSA_BRIDGE_SECRET=<the secret the platform gave this deployment>
```

The bridge secret is what lets this process record a sale on Impulsa. The platform enables it
store by store: a store that did not agree to this channel answers 403. Reading the catalog needs
no secret, so `scan` and `confirm` work before you have one.

## 2. Catalog: only what the merchant approved

```bash
npx @agentpos/site scan --no-llm
```

`scan` reads every active product of the store and publishes nothing. The price in USDC is
always a person's decision. For a store whose prices are in pesos there is no suggested price, so
the merchant hands over a price list and only those items are confirmed:

```json
{ "<product id or SKU>": "5", "<another>": "12.5" }
```

```bash
npx @agentpos/site confirm --prices prices.json
npx @agentpos/site publish
npx @agentpos/site serve
```

A key in the list that matches no product, or more than one, is reported and skipped: nothing is
guessed. Products with variants are left out of the catalog for now, and so are delivery methods:
sell digital goods and services through this channel until they are supported.

## 3. Proof that the wallet is the merchant's

AgentPOS only ever holds the wallet's public address. To show the address is the merchant's, the
merchant signs something only they can sign. Mobile wallets do not sign arbitrary messages, but
every wallet signs a payment:

```bash
npx @agentpos/site wallet link
```

It prints a one-time code. The merchant sends any payment from that wallet with the code as the
text memo. The amount and the destination do not matter; the command suggests the store's receipt
key, which needs a little XLM anyway (see below). Then:

```bash
npx @agentpos/site wallet verify
```

It finds that transaction on the network and stores its hash. The network only accepts a
transaction with the signature of its source account, so the transaction is the proof. No key and
no signature passes through AgentPOS.

## 4. Mainnet

Everything in the mainnet section of [quickstart-merchant.en.md](quickstart-merchant.en.md)
applies: `AGENTPOS_ALLOW_MAINNET=true`, a mainnet facilitator key and an explicit
`AGENTPOS_RPC_URL`. Two things we learned running three stores on mainnet on 2026-12-05:

- **Feedback on Stellar 8004 can cost far more than on testnet.** The reputation contract renews
  its own storage rent when someone writes, and that writer pays it. That day the first write
  cost 23 XLM; the ones after it cost 0.14 XLM. A store's receipt key normally needs 1 or 2 XLM;
  if a feedback record fails with `txInsufficientBalance`, the rent is due. `agentpos feedback`
  shows the record and its error.
- **A buyer has to be registered before it buys.** An order from an agent that did not identify
  itself settles and is recorded like any other, and leaves no feedback.

## When something looks wrong

| Symptom | Usual cause | Fix |
| --- | --- | --- |
| `403 tienda_sin_canal` when an order is recorded | The platform has not enabled this store | Ask the platform to enable the store's slug |
| `401` when an order is recorded | Wrong bridge secret | Check `AGENTPOS_IMPULSA_BRIDGE_SECRET` |
| The sale is refused with `limite_tienda` | The store reached the monthly cap of its plan | The payment settled; fix the cap, then `agentpos status --retry` |
| An item is missing from the catalog | It has variants, or no fixed price | Not supported yet through this channel |

A sale is recorded once per transaction hash: a retry after a lost answer returns the same sale.
