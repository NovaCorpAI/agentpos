# Guía del revisor: comprobar todo el flujo en quince minutos

Para quien quiera comprobar AgentPOS sin creernos nada. La parte 1 revisa tres ventas de mainnet
desde tu terminal y no gasta nada. La parte 2 corre la compra completa en Stellar testnet, en tu
equipo.

En inglés: [reviewer-guide.en.md](reviewer-guide.en.md)

Necesitas Node.js 22.5 o posterior. La parte 2 necesita además Docker y pnpm.

## Parte 1 (3 minutos): tres ventas de mainnet, revisadas contra la red

Tres tiendas piloto en Impulsa (una plataforma de tiendas para comercios chilenos pequeños,
operadas por el equipo de AgentPOS) le vendieron un artículo cada una a un agente de IA en Stellar
mainnet. Cada venta dejó un comprobante firmado, un pago en USDC a la wallet de la tienda y un
registro de reputación sobre el agente en el registro de Stellar 8004. Un comando revisa los tres
eslabones.

Necesitas la URL de un RPC de Soroban de mainnet. Sirve cualquier proveedor; uno público alcanza.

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

Cada uno debe terminar en `RECEIPT VERIFIED`, después de cuatro líneas:

| Línea | Qué prueba |
| --- | --- |
| `signature` | El comprobante da el hash que declara, y lo firmó la llave que nombra. |
| `chain` | Los comprobantes entregados son de una sola cadena y de un solo firmante. |
| `payment` | La red muestra el pago que el comprobante registra: monto, activo y destino. |
| `feedback` | El registro de reputación tiene un registro sobre el agente, escrito por la llave que firmó el comprobante, que nombra ese pago y lleva el hash de ese comprobante. |

Lo que puedes revisar a mano, sin ninguna herramienta nuestra:

| Tienda | Pago (5 USDC) | Feedback sobre el agente 178 | Prueba de que la wallet es de la tienda |
| --- | --- | --- | --- |
| TecNova | [`68f0bcce…27f0`](https://stellar.expert/explorer/public/tx/68f0bcce8e5f6d7753f1ffb888d5f46a4cfee0bee049ff10116f8b36c67327f0) | [`c65e3111…a485`](https://stellar.expert/explorer/public/tx/c65e3111b3bd33f5ff92eb092fbf7389c3c9580a0fb8651fb7bee18e2557a485) | [`f56dde28…40ba`](https://stellar.expert/explorer/public/tx/f56dde28a928ad48354fe4093995b6b2ae04d411e09f519376c03a1a34b140ba) |
| DulceNova | [`c6cebf19…3ba5`](https://stellar.expert/explorer/public/tx/c6cebf195eb85f0514d732fe80790161bc4d1e7958fb8604be6a7fbe7d253ba5) | [`cd539077…6241`](https://stellar.expert/explorer/public/tx/cd539077acf6e1e02ab4b07ba5b203dc0a3b1ad134e956acd9d3f490766f6241) | [`28bed0c2…9b82`](https://stellar.expert/explorer/public/tx/28bed0c2bf8a40c7ff3adceb365c15f1a468c5cd4c52796eeddeb0d708279b82) |
| Opticorp | [`111f995d…594b`](https://stellar.expert/explorer/public/tx/111f995d9c02863a3898cc79ade888aace50d4500cf396f154c18570b3f5594b) | [`5bfc0fe3…0276`](https://stellar.expert/explorer/public/tx/5bfc0fe3564c3826cf717ecc3f9d573d44ef30adb159d51469edf42c75cc0276) | [`3e1dac06…60c0`](https://stellar.expert/explorer/public/tx/3e1dac068d27598575ce35d5a159608b53c1a2b2fee5300984de1db2274460c0) |

La última columna es una transacción firmada desde la wallet de la tienda, con un código de un
solo uso en el memo: así una tienda muestra que la dirección donde cobra es suya
(`agentpos wallet link`, ver [impulsa.es.md](impulsa.es.md)).

Y puedes recorrer una tienda en vivo como lo hace un agente, deteniéndote antes del pago:

```bash
npx @agentpos/mcp-buyer demo https://tecnova.agentes.impulsaapp.cl --dry-run
```

Lo que estas tres ventas no son: las tiendas y el agente comprador son nuestros. Prueban el
mecanismo de punta a punta en mainnet, no demanda de terceros.

## Parte 2 (12 minutos): la compra completa en testnet, en tu equipo

```bash
git clone https://github.com/NovaCorpAI/agentpos && cd agentpos
pnpm install && pnpm build
```

Pide una llave del facilitador de testnet (sin cuenta) en
<https://channels.openzeppelin.com/testnet/gen> y ponla en `.env`:

```bash
cp .env.example .env
# AGENTPOS_FACILITATOR_API_KEY_TESTNET=<la llave>
```

Levanta la tienda demo, un WooCommerce en Docker con productos de ejemplo:

```bash
pnpm demo:up
```

Corre la compra. Escanea la tienda, publica su catálogo, y un agente compra bajo un mandato:

```bash
pnpm e2e:testnet
```

Termina con `E2E OK` e imprime, en orden:

1. El mandato rechazando un carro sobre su tope, antes de tocar la wallet.
2. `PAID tx=...` con un enlace a la transacción en Stellar testnet.
3. El número de la orden de WooCommerce, su estado y su `transaction_id`, que es ese hash.

Abre <http://localhost:8080/wp-admin> (usuario `admin`, contraseña `admin`: es una demo local) y
vas a encontrar la orden, pagada, con el hash.

Dos corridas más, de unos minutos cada una, para el lado de Soroban. Necesitan la CLI de Stellar
y Rust:

```bash
pnpm e2e:mandate      # el agente paga desde una cuenta contrato; la red rechaza una compra sobre el tope
pnpm e2e:reputation   # un agente registrado compra; la tienda rechaza a uno sin registro y escribe feedback
```

## Si algo no calza

Cada error de AgentPOS trae un código, un mensaje y una sugerencia. Si una comprobación de arriba
falla, la salida dice qué eslabón se rompió. Abre un issue con ella:
<https://github.com/NovaCorpAI/agentpos/issues>.

Qué está en mainnet y qué no: el flujo de pago y la tienda están en producción. Los contratos de
mandato están solo en testnet y no han sido auditados.
