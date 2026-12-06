# Reviewer guide: check the whole flow in fifteen minutes

For someone who wants to check AgentPOS without taking our word for it. Part 1 checks three
mainnet sales from your terminal and spends nothing. Part 2 runs the whole purchase on Stellar
testnet, on your machine.

In Spanish: [reviewer-guide.es.md](reviewer-guide.es.md)

You need Node.js 22.5 or later. Part 2 also needs Docker and pnpm.

## Part 1 (3 minutes): three mainnet sales, checked against the network

Three pilot stores on Impulsa (a store platform for small Chilean merchants, operated by the
AgentPOS team) each sold one item to an AI agent on Stellar mainnet. Every sale left a signed
receipt, a USDC payment to the store's own wallet, and a reputation record about the agent in the
Stellar 8004 registry. One command checks all three links.

You need a mainnet Soroban RPC URL. Any provider works; a public one is enough for this.

```bash
export RPC=https://mainnet.sorobanrpc.com

npx @agentpos/site receipt verify \
  https://tecnova.agentes.impulsaapp.cl/agentpos/orders/ord_y_6-WAiWFMrj/receipt \
  --require-feedback --rpc-url $RPC

npx @agentpos/site receipt verify \
  https://dulcenova.agentes.impulsaapp.cl/agentpos/orders/ord__erIGjQheOJv/receipt \
  --require-feedback --rpc-url $RPC

npx @agentpos/site receipt verify \
  https://opticorp.agentes.impulsaapp.cl/agentpos/orders/ord_tkPe-GfdyG_N/receipt \
  --require-feedback --rpc-url $RPC
```

Each one should end in `RECEIPT VERIFIED`, after four lines:

| Line | What it proves |
| --- | --- |
| `signature` | The receipt hashes to the hash it states, and the key it names signed it. |
| `chain` | The receipts given belong to one chain and one signer. |
| `payment` | The network shows the payment the receipt records: amount, asset and destination. |
| `feedback` | The reputation registry holds a record about the agent, written by the key that signed the receipt, naming that payment and carrying that receipt's hash. |

What you can check by hand, with no tool of ours:

| Store | Payment (5 USDC) | Feedback about agent 178 | Proof the wallet is the store's |
| --- | --- | --- | --- |
| TecNova | [`68f0bcce…27f0`](https://stellar.expert/explorer/public/tx/68f0bcce8e5f6d7753f1ffb888d5f46a4cfee0bee049ff10116f8b36c67327f0) | [`c65e3111…a485`](https://stellar.expert/explorer/public/tx/c65e3111b3bd33f5ff92eb092fbf7389c3c9580a0fb8651fb7bee18e2557a485) | [`f56dde28…40ba`](https://stellar.expert/explorer/public/tx/f56dde28a928ad48354fe4093995b6b2ae04d411e09f519376c03a1a34b140ba) |
| DulceNova | [`c6cebf19…3ba5`](https://stellar.expert/explorer/public/tx/c6cebf195eb85f0514d732fe80790161bc4d1e7958fb8604be6a7fbe7d253ba5) | [`cd539077…6241`](https://stellar.expert/explorer/public/tx/cd539077acf6e1e02ab4b07ba5b203dc0a3b1ad134e956acd9d3f490766f6241) | [`28bed0c2…9b82`](https://stellar.expert/explorer/public/tx/28bed0c2bf8a40c7ff3adceb365c15f1a468c5cd4c52796eeddeb0d708279b82) |
| Opticorp | [`111f995d…594b`](https://stellar.expert/explorer/public/tx/111f995d9c02863a3898cc79ade888aace50d4500cf396f154c18570b3f5594b) | [`5bfc0fe3…0276`](https://stellar.expert/explorer/public/tx/5bfc0fe3564c3826cf717ecc3f9d573d44ef30adb159d51469edf42c75cc0276) | [`3e1dac06…60c0`](https://stellar.expert/explorer/public/tx/3e1dac068d27598575ce35d5a159608b53c1a2b2fee5300984de1db2274460c0) |

The last column is a transaction signed from the store's wallet with a one-time code in its
memo: it is how a store shows the address it is paid into is its own
(`agentpos wallet link`, see [impulsa.en.md](impulsa.en.md)).

And you can walk a live store the way an agent does, stopping before the payment:

```bash
npx @agentpos/mcp-buyer demo https://tecnova.agentes.impulsaapp.cl --dry-run
```

What these three sales are not: the stores and the buying agent are ours. They prove the
mechanism end to end on mainnet, not third-party demand.

## Part 2 (12 minutes): the whole purchase on testnet, on your machine

```bash
git clone https://github.com/NovaCorpAI/agentpos && cd agentpos
pnpm install && pnpm build
```

Get a testnet facilitator key (no account needed) at
<https://channels.openzeppelin.com/testnet/gen> and put it in `.env`:

```bash
cp .env.example .env
# AGENTPOS_FACILITATOR_API_KEY_TESTNET=<the key>
```

Start the demo store, a WooCommerce in Docker with seed products:

```bash
pnpm demo:up
```

Run the purchase. It scans the store, publishes its catalog, and an agent buys under a mandate:

```bash
pnpm e2e:testnet
```

It ends with `E2E OK` and prints, in order:

1. The mandate refusing a cart over its cap, before the wallet is touched.
2. `PAID tx=...` with a link to the transaction on Stellar testnet.
3. The WooCommerce order number, its status and its `transaction_id`, which is that hash.

Open <http://localhost:8080/wp-admin> (user `admin`, password `admin`: it is a local demo) and you
will find the order, paid, with the hash.

Two more runs, each a few minutes, for the Soroban side. They need the Stellar CLI and Rust:

```bash
pnpm e2e:mandate      # the agent pays from a contract account; a purchase over the cap is rejected by the network
pnpm e2e:reputation   # a registered agent buys; the store refuses an unregistered one and writes feedback
```

## If something does not match

Every AgentPOS error carries a code, a message and a hint. If a check above fails, the output
says which link broke. Open an issue with it:
<https://github.com/NovaCorpAI/agentpos/issues>.

What is on mainnet and what is not: the payment flow and the store are in production. The
mandate contracts are on testnet only and have not been audited.
