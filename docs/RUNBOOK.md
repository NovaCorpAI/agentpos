# Runbook del sidecar AgentPOS

Alertas llegan como líneas JSON `{"event":"alert","code":...}` en stderr del sidecar y, si está
configurado `AGENTPOS_ALERT_WEBHOOK`, como POST JSON `{ source: "agentpos", code, severity,
message, details, at }`. Cada alerta tiene un procedimiento.

## PAYMENT_MISMATCH (crítica)

Qué pasó: el facilitador liquidó un pago cuyos términos (destino, asset, monto o red) no
coinciden con la cotización. La orden queda `paid` con `hold.reason = PAYMENT_MISMATCH`, el
pago está registrado con su hash, y NO se creó la orden en la plataforma.

1. `agentpos status`: identificar la orden y el `txHash`; abrir el hash en stellar.expert.
2. Comparar `hold.details.mismatch` con la cotización. Casos típicos: monto liquidado menor
   (pago parcial) o destino distinto (el pago no llegó a la wallet de la tienda).
3. Si el dinero llegó a la wallet correcta y solo difiere el monto: decidir con el comprador
   (reembolsar la diferencia o completar). Si el destino es otro: no despachar; escalar.
4. Nunca crear la orden a mano sin resolver la discrepancia. Documentar la decisión.

## ORDER_NOT_CREATED (crítica)

Qué pasó: el pago está liquidado on-chain pero la plataforma (WooCommerce/Shopify/hook) no
aceptó la creación de la orden tras los intentos inmediatos. La cola de reintentos sigue con
backoff (30 s, 1 m, 2 m, ... hasta 30 m).

1. Revisar `agentpos status` (muestra intentos y último error) y `/agentpos/health`
   (`orders.stuck`).
2. Causas frecuentes: credenciales REST rotadas o sin permiso de escritura (401/403, no se
   reintenta), tienda caída (5xx, se reintenta), producto borrado en la plataforma.
3. Corregir la causa y forzar: `agentpos status --retry`.
4. Si no se puede crear en la plataforma, crear la orden a mano con los datos de
   `/agentpos/orders/<id>` (comprador, envío, hash) y anotar `externalOrderId` en el registro.

## PAYMENT_WITHOUT_ORDER (crítica)

Qué pasó: la billetera del comercio recibió una transferencia que la tienda no registró como
pago de ninguna orden, y siguió así más de 2 minutos. La tienda revisa cada 5 minutos lo que
llegó, en Stellar (desde Horizon) y en las redes extra con vigilante de pagos (Arc).
Caso típico: el facilitador liquidó y el sidecar cayó antes de guardar el hash.

1. Abrir `details.txHash` en el explorador de la red (`details.network`).
2. Revisar `details.candidateOrders` (órdenes `pending_payment` con el mismo total). Si una
   calza, despacharla a mano y anotar el hash.
3. Si no calza con ninguna: ingreso ajeno a la tienda, o un pago a reembolsar al comprador.
4. Se avisa una vez por transacción; tras un reinicio del sidecar puede repetirse una vez.

El mismo aviso llega, en cualquier red, cuando un pago se liquidó y la tienda no pudo
registrarlo (por ejemplo, la base de datos rechazó la escritura). En ese caso `details` trae
`cartId`, `txHash` y `reason`, y la orden queda `pending_payment` con
`hold.reason = SETTLEMENT_UNRECORDED`. El barrido de órdenes no la marca como expirada.

1. Abrir `details.txHash` en el explorador y confirmar que el dinero llegó.
2. Corregir la causa (`reason`: disco lleno, base bloqueada).
3. Despachar la orden a mano con los datos de `/agentpos/orders/<id>` y anotar el hash, o
   reembolsar al comprador.

## DUPLICATE_PAYMENT (crítica)

Qué pasó: se liquidó un segundo pago para una orden que ya estaba pagada. La tienda rechaza un
carro ya pagado antes de cobrar (`CART_ALREADY_PAID`), así que esto solo ocurre si dos pagos
llegaron a liquidarse casi al mismo tiempo. La orden no cambia: vale el primer pago, no se crea
otra orden en la plataforma, y queda un comprobante `order.held` con el segundo hash.

1. Abrir `details.secondTxHash` en el explorador y confirmar el monto y quién pagó
   (`details.payer`).
2. Reembolsar ese segundo pago al comprador.
3. El hash queda registrado: no puede pagar ningún otro carro.

## BACKGROUND_JOB_FAILING (advertencia)

Qué pasó: un trabajo en segundo plano falló tres veces seguidas. `details.job` dice cuál:
`retry.loop` (reintento de órdenes pagadas sin orden en la plataforma), `order.sweep` (estado de
las órdenes), `approval.sweep` (vencimiento de aprobaciones) o `reconcile.loop` (conciliación de
redes extra). Se avisa una vez por racha; cuando el trabajo vuelve a funcionar, la cuenta parte
de cero.

1. Leer `details.error`. Casi siempre es la base (bloqueada, disco lleno) o la plataforma del
   comercio que no responde.
2. Corregir la causa. No hay que reiniciar: el trabajo sigue corriendo en su intervalo.
3. Si era `retry.loop`, revisar `agentpos status`: las órdenes pagadas sin orden en la
   plataforma se reintentan solas.

## FEEDBACK_NOT_WRITTEN (advertencia)

Qué pasó: la tienda no pudo escribir en Stellar 8004 el feedback de una orden liquidada. La
orden está completa; lo que falta es el registro de reputación del agente. Llega al tercer
intento fallido, y otra vez si se abandona (`details.status = failed`).

1. Leer `details.error` y `details.hint`. Lo más común: la llave de comprobantes
   (`details.author`) no tiene XLM para la comisión. Enviarle un poco.
2. `agentpos feedback` muestra la cola; `agentpos feedback run` escribe lo pendiente.
3. Si el registro lo rechazó (`REGISTRY_REJECTED`), no se reintenta: el agente ya no existe, o
   la llave de la tienda es la dueña de ese agente.

## Se perdió la llave de comprobantes

Qué pasó: falta `<dataDir>/receipt-signer.json` (por ejemplo, se restauró solo la base en otra
máquina) y el sidecar creó una llave nueva al emitir el siguiente comprobante.

Cómo se nota: `agentpos receipts verify` reporta `CHAIN_SIGNER_CHANGED`, y si la tienda escribe
feedback en Stellar 8004, `agentpos feedback` muestra registros pendientes porque la llave nueva
no tiene XLM.

1. Si existe un respaldo de la llave (`agentpos backup` la copia junto a la base como
   `receipt-signer-<fecha>.json`): detener el sidecar, copiarla sobre
   `<dataDir>/receipt-signer.json` y volver a iniciar. Los comprobantes firmados con la llave
   nueva en el intermedio quedan como un tramo aparte de la cadena.
2. Si no existe: los comprobantes anteriores siguen siendo verificables uno por uno, pero la
   cadena empieza de nuevo con la llave nueva. Anotar la fecha del cambio. Enviar un poco de
   XLM a la llave nueva si la tienda escribe feedback.

## La base de datos no abre

Qué pasó: el sidecar no inicia o falla al leer `<dataDir>/agentpos.sqlite`.

1. Detener el sidecar. Guardar el archivo dañado con otro nombre: no borrarlo.
2. Revisarlo: `sqlite3 agentpos.sqlite "pragma integrity_check;"`. Si responde `ok`, el
   problema es otro (permisos, disco lleno).
3. Restaurar el último respaldo (`agentpos-<fecha>.sqlite`) sobre `agentpos.sqlite`, junto con
   la llave de comprobantes de ese mismo respaldo.
4. Lo que se pagó después del respaldo no está en la base restaurada. Revisar los pagos
   recibidos en la billetera desde la hora del respaldo, compararlos con las órdenes de la
   plataforma (cada una lleva el hash en `transaction_id`) y despachar a mano lo que falte.
5. Iniciar el sidecar y revisar `/agentpos/health`.

## El RPC de Stellar no responde

Qué pasó: `AGENTPOS_RPC_URL` (o el RPC público de testnet) no responde. No afecta el cobro, que
pasa por el facilitador. Afecta a lo que lee la red directamente:

- Con `stellar8004` activado y una regla que exige agente registrado, los agentes reciben
  `AGENT_REGISTRY_UNAVAILABLE` (503) y no se cobra nada. Sin esa regla, la venta sigue.
- El feedback queda pendiente y se reintenta solo (`agentpos feedback`).

1. Confirmar con `curl` que el RPC no responde.
2. Cambiar `AGENTPOS_RPC_URL` a otro proveedor y reiniciar el sidecar.
3. `agentpos feedback run` escribe lo que quedó pendiente.

## PAYMENT_DECLINED (advertencia)

Qué pasó: el facilitador de una red rechazó un pago firmado sin razón documentada. En Circle es
como se ve un screening de cumplimiento fallido (del comprador o del comercio). Nadie fue cobrado,
no hay orden. Se avisa a lo más una vez por hora por red.

1. Mirar `details.network` y `details.reason` (lo que respondió el facilitador, a veces un 403).
2. Si pasa con un comprador puntual: nada que hacer, el agente ya recibió el código y no reintenta.
3. Si se repite con compradores distintos en la misma red: sospechar de la dirección del comercio.
   Sacar esa red de `x402Networks`, reiniciar, y escribir al soporte del facilitador (Circle)
   con la dirección de cobro.

## RETRY_LOOP_STALLED (crítica)

Una orden pagada lleva más de una hora sin orden en plataforma. Mismo procedimiento que
ORDER_NOT_CREATED, con prioridad: el comprador ya pagó.

## SETTLEMENT_FAILED (advertencia)

El facilitador verificó el pago pero falló al liquidar (timeout o rechazo). Nadie fue cobrado; la
orden queda `pending_payment` y el cart sigue vigente hasta su TTL. Si se repite en varios carts:
revisar `/agentpos/health.facilitator`, la API key (401) y el estado del facilitador
(channels.openzeppelin.com). Escalar a OpenZeppelin/SDF si persiste.

## /health devuelve 503

- `facilitator.ok = false`: key inválida (status 401), red no soportada o facilitador caído.
  Sin facilitador no hay ventas nuevas; las órdenes ya pagadas no se ven afectadas.
- `orders.stuck > 0`: ver ORDER_NOT_CREATED.

## Facilitador propio (`apps/facilitator`)

Está en el camino del pago: si se cae, no hay ventas en las tiendas que apuntan a él.

**`/health` responde 503 con `funded: false`.** La cuenta de fees bajó del mínimo. Enviar XLM
a la dirección que muestra `signer`. Solo XLM. Las liquidaciones fallan cuando llega a cero,
no antes, así que el 503 es el aviso previo.

**`/health` muestra `warning` y `foreignBalances`.** Alguien envió a la cuenta de fees un
activo que no es XLM. Esa cuenta no debe recibir nada: moverlo fuera y averiguar quién lo
mandó (probablemente una tienda configuró su `payTo` con nuestra dirección; el facilitador
rechaza esos pagos con `SPEC_MISMATCH`, pero un envío manual no pasa por ahí).

**`verify` responde `unexpected_verify_error` en serie.** Casi siempre es el RPC. Revisar el
log (`facilitator.verify_failed` con el mensaje), y si el RPC primario no responde, cambiar
`AGENTPOS_FACILITATOR_RPC_URL` a un RPC secundario y reiniciar.
Nada se cobra mientras tanto: sin `verify` no hay `settle`.

**`verify` pasa pero `settle` queda PENDING y nunca se incluye (o falla al tiro).** Vivido el
2026-09-04: el cliente x402 arma la tx con 100 stroops de fee de inclusion, fijos y firmados por
el comprador; cuando el minimo de la red sube de 100 (ese dia: 200), nada se incluye y parece
caida del RPC. El facilitador ya envuelve cada envio en un fee-bump (ver
`apps/facilitator/src/feebump.ts`); si reaparece, comparar `getFeeStats` contra la puja
(`facilitator.fee_bump` en el log) y subirla.

**`settle` responde `success: false`.** Leer `errorReason`. Si es un error de secuencia, dos
instancias están firmando con la misma cuenta; debe correr una sola por cuenta de fees.

**Rotar la llave de fees.** Generar una nueva con `pnpm --filter @agentpos/facilitator keygen
--network mainnet --force` en la máquina de destino, fondearla, reiniciar con el archivo nuevo,
y vaciar la vieja hacia la tesorería. El servicio imprime al arrancar qué dirección está usando.

## Operación rutinaria

- Backup: `agentpos backup ./backups` (SQLite `VACUUM INTO`, consistente en caliente). Restaurar
  = copiar el archivo a `.agentpos/agentpos.sqlite` con el sidecar detenido.
- Actualizar: detener el sidecar, `npm i -g @agentpos/site@latest`, arrancar. El esquema de la
  base es aditivo; las versiones anteriores de la base se abren sin migración.
- Rotación de credenciales REST: editar `.env`, reiniciar el sidecar, `agentpos status --retry`.
- Logs: `AGENTPOS_LOG_FORMAT=json` (default en `serve`) para agregadores; `pretty` para consola.
  Buscar por `traceId` para seguir una compra completa.
