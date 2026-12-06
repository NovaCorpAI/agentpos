# Una tienda en Impulsa

Para una tienda que vive en [Impulsa](https://impulsaapp.cl), una plataforma de tiendas para
comercios chilenos pequeños. AgentPOS lee el catálogo de la tienda desde la plataforma, cobra
USDC sobre Stellar y registra la venta pagada en el panel de la tienda. Impulsa nunca toca el
dinero: va del comprador a la wallet del comercio en una sola transacción.

En inglés: [impulsa.en.md](impulsa.en.md) · WooCommerce: [quickstart-merchant.es.md](quickstart-merchant.es.md)

## Qué cambia respecto de una tienda WooCommerce

| | WooCommerce | Impulsa |
| --- | --- | --- |
| Dónde corre AgentPOS | Junto a la tienda, en el servidor del comercio | En un host propio, un proceso por tienda |
| De dónde sale el catálogo | API REST de WooCommerce | API pública para agentes de Impulsa (`/api/agentic/{slug}/catalogo`) |
| Orden | Una orden de WooCommerce | Una venta pagada en el panel de la tienda |
| Secreto del lado de AgentPOS | La llave REST de la tienda | Un secreto de puente, que entrega la plataforma |
| La tienda para personas | El mismo dominio | Se queda en Impulsa, sin cambios |

La tienda para agentes necesita un host propio (`https://<slug>.agentes.impulsaapp.cl`), no una
ruta dentro del dominio de la plataforma: los agentes firman sus pedidos sobre el host y la ruta,
y los archivos de descubrimiento (`/openapi.json`, `/llms.txt`, `/.well-known/ucp`) viven en la
raíz.

## 1. Configuración

`agentpos.config.json`:

```json
{
  "siteUrl": "https://mi-tienda.agentes.impulsaapp.cl",
  "displayName": "Mi Tienda",
  "payTo": "G...",
  "platform": "impulsa",
  "impulsa": { "slug": "mi-tienda" },
  "locale": "es",
  "fiatCurrency": "CLP"
}
```

`.env`:

```
AGENTPOS_NETWORK=testnet
AGENTPOS_FACILITATOR_API_KEY=<tu llave del facilitador>
AGENTPOS_IMPULSA_BRIDGE_SECRET=<el secreto que la plataforma le dio a este despliegue>
```

El secreto de puente es lo que deja a este proceso registrar una venta en Impulsa. La plataforma
lo habilita tienda por tienda: una tienda que no aceptó este canal responde 403. Leer el catálogo
no necesita secreto, así que `scan` y `confirm` funcionan antes de tenerlo.

## 2. Catálogo: solo lo que aprobó el comercio

```bash
npx @agentpos/site scan --no-llm
```

`scan` lee todos los productos activos de la tienda y no publica nada. El precio en USDC lo
decide siempre una persona. En una tienda con precios en pesos no hay precio sugerido, así que el
comercio entrega una lista de precios y solo esos artículos se confirman:

```json
{ "<id del producto o SKU>": "5", "<otro>": "12.5" }
```

```bash
npx @agentpos/site confirm --prices precios.json
npx @agentpos/site publish
npx @agentpos/site serve
```

Una clave de la lista que no calza con ningún producto, o que calza con más de uno, se informa y
se salta: nada se adivina. Los productos con variantes quedan fuera del catálogo por ahora, igual
que los métodos de entrega: vende bienes digitales y servicios por este canal hasta que estén
soportados.

## 3. Prueba de que la wallet es del comercio

AgentPOS solo guarda la dirección pública de la wallet. Para mostrar que esa dirección es del
comercio, el comercio firma algo que solo él puede firmar. Las wallets de teléfono no firman
mensajes sueltos, pero todas firman un pago:

```bash
npx @agentpos/site wallet link
```

Imprime un código de un solo uso. El comercio envía desde esa wallet cualquier pago con el código
como memo de texto. El monto y el destino dan lo mismo; el comando sugiere la llave de
comprobantes de la tienda, que igual necesita un poco de XLM (ver más abajo). Después:

```bash
npx @agentpos/site wallet verify
```

Encuentra esa transacción en la red y guarda su hash. La red solo acepta una transacción con la
firma de su cuenta de origen, así que la transacción es la prueba. Por AgentPOS no pasa ninguna
llave ni ninguna firma.

## 4. Mainnet

Vale todo lo de la sección de mainnet de [quickstart-merchant.es.md](quickstart-merchant.es.md):
`AGENTPOS_ALLOW_MAINNET=true`, una llave de facilitador de mainnet y un `AGENTPOS_RPC_URL`
explícito. Dos cosas que aprendimos corriendo tres tiendas en mainnet el 2026-12-05:

- **El feedback en Stellar 8004 puede costar mucho más que en testnet.** El contrato de
  reputación renueva su propio arriendo de almacenamiento cuando alguien escribe, y lo paga quien
  escribe. Ese día la primera escritura costó 23 XLM; las siguientes, 0,14 XLM. La llave de
  comprobantes de una tienda necesita normalmente 1 o 2 XLM; si un registro de feedback falla con
  `txInsufficientBalance`, es que toca pagar el arriendo. `agentpos feedback` muestra el registro
  y su error.
- **Un comprador tiene que estar registrado antes de comprar.** Una orden de un agente que no se
  identificó se liquida y se registra como cualquier otra, y no deja feedback.

## Cuando algo se ve mal

| Síntoma | Causa habitual | Solución |
| --- | --- | --- |
| `403 tienda_sin_canal` al registrar una orden | La plataforma no ha habilitado esta tienda | Pide a la plataforma que habilite el slug de la tienda |
| `401` al registrar una orden | Secreto de puente equivocado | Revisa `AGENTPOS_IMPULSA_BRIDGE_SECRET` |
| La venta se rechaza con `limite_tienda` | La tienda llegó al tope mensual de su plan | El pago se liquidó; corrige el tope y corre `agentpos status --retry` |
| Falta un artículo en el catálogo | Tiene variantes, o no tiene precio fijo | Todavía no soportado por este canal |

Una venta se registra una sola vez por hash de transacción: un reintento después de una respuesta
perdida devuelve la misma venta.
