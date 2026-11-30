# @agentpos/stellar8004

[English](./README.md)

Identidad y reputación de agentes para quien vende por x402 en Stellar.

[Stellar 8004](https://stellar8004.com) (de Trion Labs) es ERC-8004 en Soroban: un registro
público de identidad, donde cada agente es un token con dueño y perfil, y un registro de
reputación, donde los clientes del agente escriben feedback sobre él. Este paquete es lo que
un vendedor necesita de esos registros, y nada más:

1. **Antes de cotizar:** ¿el agente está registrado, y la llave que firmó esta solicitud lo
   controla?
2. **Después de cobrar:** escribir feedback sobre el agente, atado al comprobante firmado.
3. **Más tarde, cualquiera:** comprobar que un comprobante y el feedback en la red coinciden.

Habla con los contratos de los registros directamente, por Soroban RPC, con
`@stellar/stellar-sdk`. Todo lo que recibe y entrega son datos simples (direcciones, números,
cadenas hexadecimales), así que no le importa qué versión del SDK usa el resto de tu
aplicación.

Estado: usado en testnet. No está auditado, y los registros tampoco. Apache-2.0.

## Instalación

```bash
npm install @agentpos/stellar8004
```

Node 22.5 o posterior.

## Leer el registro (sin llave)

```ts
import { Stellar8004 } from "@agentpos/stellar8004";

const registry = new Stellar8004({ network: "stellar:testnet" });

const agent = await registry.getAgent(230);
// { agentId: 230, owner: "G...", wallet: undefined, uri: "data:application/json;base64,..." }
// undefined cuando ese agente no existe

// La comprobación que hace creíble un id de agente declarado:
const esElMismo = await registry.controls(llaveQueFirmoLaSolicitud, 230);

const summary = await registry.summary(230, { reviewers: [tiendaEnLaQueConfias] });
// { count: 2, value: "100", decimals: 0, reviewers: ["G..."] }
```

`controls` responde verdadero cuando la dirección es dueña del token del agente, está aprobada
para él, o es la wallet que el dueño declaró. Una llave solo puede usar la reputación de un
agente que controla.

El registro calcula el resumen **por lista de autores de feedback**, a propósito: decidir la
palabra de quién cuenta le toca a quien lee. Sin `reviewers` se cuentan todos los autores
registrados, y cualquiera puede inflar eso desde cuentas nuevas. Si rechazas ventas por
reputación, nombra a los autores en los que confías.

En mainnet pasa tu propio RPC: `new Stellar8004({ network: "stellar:pubnet", rpcUrl })`.

## Escribir feedback (con tu llave)

```ts
import { ORDER_FEEDBACK_TAG, SETTLED_ORDER_VALUE, keypairSigner } from "@agentpos/stellar8004";

const signer = keypairSigner(process.env.STORE_FEEDBACK_SECRET);

const { txHash, feedbackIndex } = await registry.giveFeedback(signer, {
  agentId: 230,
  value: SETTLED_ORDER_VALUE, // 100, sin decimales
  tag1: ORDER_FEEDBACK_TAG, // "agentpos.order"
  tag2: paymentTxHash, // el pago liquidado, 64 caracteres hexadecimales
  endpoint: "https://shop.example",
  feedbackUri: `https://shop.example/agentpos/receipts/${receiptHash}`,
  feedbackHash: receiptHash, // SHA-256 del comprobante firmado
});
```

El firmante es tuyo: un `TransactionSigner` es cualquier cosa con una `publicKey` y un
`signTransaction(xdr, networkPassphrase)`, así que una wallet o un HSM sirven.
`keypairSigner` envuelve una semilla secreta local. La cuenta que firma paga la comisión de
red de cada llamada, así que necesita un poco de XLM y nada más.

Lo que nos costó en testnet el 2026-11-30, según lo que cobró la red:

| Llamada                                                                      | Comisión  |
| ---------------------------------------------------------------------------- | --------- |
| `register`                                                                   | 0,175 XLM |
| `give_feedback`, el primer registro que un autor escribe sobre un agente     | 0,161 XLM |
| `give_feedback`, un registro posterior del mismo autor sobre el mismo agente | 0,065 XLM |

Las comisiones de mainnet las fija mainnet: mide antes de presupuestar.

El registro rechaza el feedback del propio dueño del agente (`SelfFeedback`).

Escribir en mainnet exige `allowMainnet: true` en el constructor. El feedback y los registros
son permanentes.

### Escribirlo una sola vez

Una transacción puede entrar después de que dejaste de esperarla. Antes de reintentar,
pregúntale al registro:

```ts
const already = await registry.findFeedback(agentId, signer.publicKey, {
  tag1: ORDER_FEEDBACK_TAG,
  tag2: paymentTxHash,
});
if (!already) await registry.giveFeedback(signer, input);
```

Una transacción es válida por 60 segundos. Si esperas más que eso entre intentos, el anterior
ya entró (y `findFeedback` lo ve) o ya no puede entrar, así que el mismo pago nunca queda con
dos registros. `@agentpos/site` hace exactamente esto, con una cola que sobrevive a los
reinicios.

## Registrar un agente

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

El perfil es público, y como data URI queda en la red para siempre. `buildAgentProfile` no
tiene ningún campo para el nombre, el correo o la dirección de una persona: describe al
agente como software y los límites con los que trabaja. La lista de vendedores permitidos no
se publica, solo si existe una.

## Verificar un comprobante contra la red

```ts
import { verifyReceiptFeedback } from "@agentpos/stellar8004";

const result = await verifyReceiptFeedback(registry, {
  receiptHash, // SHA-256 del comprobante que tienes
  storeSigner, // la llave que firmó el comprobante
  agentId,
  paymentTxHash, // el pago que el comprobante registra
  feedbackTxHash, // la transacción que escribió el feedback
});
// result.level: "receipt-hash" | "payment" | "none"
```

| Nivel          | Qué confirmó la red                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `receipt-hash` | Hay feedback sobre este agente, escrito por quien firmó el comprobante, que nombra este pago y lleva el hash de este comprobante. La prueba completa.        |
| `payment`      | Existe el feedback del firmante sobre este pago y no está revocado. El hash del comprobante no se comparó, porque no se entregó la transacción del feedback. |
| `none`         | Algo no coincide. `result.issues` dice qué, con un código.                                                                                                   |

Son dos lecturas, porque el registro guarda los dos hechos en dos lugares. Su estado guarda
cada registro con sus etiquetas, así que el registro se encuentra por `tag2` y esa lectura no
caduca. El hash es un argumento de `give_feedback` que el registro no guarda en su estado
(igual que en ERC-8004), así que se lee de la transacción que escribió el feedback: desde el
RPC mientras todavía la tenga, y desde Horizon después.

## La convención

Tres acuerdos pequeños hacen que un comprador, una tienda y un verificador escritos por
personas distintas se encuentren. Son todo el protocolo que este paquete agrega sobre los
registros.

| Qué                                                       | Valor                                                                                                                                                                              |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Encabezado en el que un comprador declara su id de agente | `x-agent-registry-id: <id>`. Solo cuenta en una solicitud firmada por una llave para la que `controls(llave, id)` es verdadero.                                                    |
| Feedback de una orden liquidada                           | `value` 100, `value_decimals` 0, `tag1` `agentpos.order`, `tag2` el hash de la transacción del pago.                                                                               |
| Evidencia                                                 | `feedback_hash` es el SHA-256 del comprobante firmado por la tienda, `feedback_uri` es donde la tienda lo sirve, y el feedback lo escribe la misma llave que firmó el comprobante. |

## Errores

Toda falla es un `Stellar8004Error` con `code`, `hint` y `retryable`.

| Código                    | Significado                                                                                                                       |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `REGISTRY_UNAVAILABLE`    | No se pudo alcanzar el RPC. Reintenta más tarde.                                                                                  |
| `REGISTRY_REJECTED`       | El contrato rechazó la llamada. `contractCode` y `contractError` dicen por qué (por ejemplo `SelfFeedback`). Reintentar no ayuda. |
| `TRANSACTION_UNCONFIRMED` | Se envió y no se confirmó a tiempo. `txHash` viene incluido: búscala antes de enviar de nuevo.                                    |
| `TRANSACTION_FAILED`      | La red rechazó la transacción, o falló al ejecutarse.                                                                             |
| `INVALID_INPUT`           | La llamada se rechazó antes de llegar a la red.                                                                                   |
| `MAINNET_NOT_CONFIRMED`   | Una escritura en mainnet sin `allowMainnet: true`.                                                                                |
| `RPC_URL_REQUIRED`        | Mainnet necesita una URL de RPC explícita.                                                                                        |
| `NETWORK_UNSUPPORTED`     | Los registros existen solo en `stellar:testnet` y `stellar:pubnet`.                                                               |

## Por qué no el SDK del proveedor

`@trionlabs/stellar8004` es el SDK propio de los registros. En noviembre de 2026 iba en la
versión 0.0.13, construido sobre `@stellar/stellar-sdk` 17 y con una wallet de navegador como
dependencia, mientras que `@x402/stellar` 2.30 (el camino de pago de un vendedor x402) estaba
en el SDK 16. Cargar dos versiones del SDK y pasar objetos entre ellas es el tipo de
desajuste que falla en ejecución, en el camino de pago. Las llamadas que un vendedor necesita
son llamadas de contrato comunes, así que este paquete las hace directamente e intercambia
solo datos simples. Los ids de los contratos son los que publica el proveedor. Nuestra
primera prueba de los registros, con el SDK del proveedor, está en
[`spikes/stellar8004`](../../spikes/stellar8004).

## Pruébalo

```bash
pnpm --filter @agentpos/stellar8004 probe:testnet
```

Financia dos llaves desechables de testnet, registra un agente, escribe feedback desde la
otra llave, lee todo de vuelta y comprueba que el registro rechaza el feedback del dueño del
agente.
