/**
 * Impulsa connector: a store on Impulsa (impulsaapp.cl, a store platform for small Chilean
 * merchants) sold through AgentPOS.
 *
 * Impulsa already publishes each store's catalog for agents (`/api/agentic/{slug}/catalogo`,
 * public, read-only, prices in CLP). This connector reads it, and after a payment settles it
 * records the paid sale in the store's own panel (`/api/agentic/{slug}/pagos-externos`).
 * Impulsa never touches the money: the USDC went to the merchant's wallet.
 *
 * The recording endpoint is idempotent by transaction hash, so a retry after a lost response
 * returns the same sale instead of creating a second one.
 *
 * Not supported yet: products with variants (they are left out of the catalog rather than
 * sold without the variant), delivery methods and coupons.
 */
import { AgentPOSError, formatUsdc } from "@agentpos/core";
import type {
  AvailabilityResult,
  ConnectorOrderResult,
  ConnectorProduct,
  OrderConnector,
  PaidOrderInput,
} from "@agentpos/core";
import { connectorHttpError } from "./errors.js";

const DEFAULT_TIMEOUT_MS = 20_000;
const PAGE_SIZE = 100;
/** A store with more pages than this is not one this connector was written for. */
const MAX_PAGES = 20;

export interface ImpulsaConnectorOptions {
  /** The platform's origin, e.g. `https://impulsaapp.cl`. */
  baseUrl: string;
  /** The store's slug on Impulsa. */
  slug: string;
  /**
   * Shared secret of the recording endpoint (`AGENTPOS_BRIDGE_SECRET` on Impulsa). Needed to
   * create orders; reading the catalog works without it.
   */
  bridgeSecret?: string | undefined;
  /** Sent as `X-Agent-Name` so the store's panel shows where the sale came from. */
  agentName?: string | undefined;
  fetchImpl?: typeof globalThis.fetch;
  timeoutMs?: number;
}

interface ImpulsaProduct {
  id: string;
  nombre: string;
  descripcion?: string | null;
  sku?: string | null;
  marca?: string | null;
  tipo?: string | null;
  categoria?: { nombre?: string; slug?: string } | null;
  url?: string | null;
  imagen?: string | null;
  moneda?: string;
  precio?: number;
  precio_a_cotizar?: boolean;
  disponibilidad?: "disponible" | "por_encargo" | "agotado" | string;
  unidades_disponibles?: number | null;
  variantes?: unknown[];
}

export class ImpulsaConnector implements OrderConnector {
  readonly platform = "generic" as const;
  private readonly api: string;
  private readonly storeUrl: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ImpulsaConnectorOptions) {
    let base: URL;
    try {
      base = new URL(options.baseUrl);
    } catch {
      throw new AgentPOSError("CONFIG_INVALID", "Impulsa baseUrl is not a URL", {
        hint: "Use the platform's origin, for example https://impulsaapp.cl.",
      });
    }
    const local = base.hostname === "localhost" || base.hostname === "127.0.0.1";
    if (base.protocol !== "https:" && !local) {
      throw new AgentPOSError("CONFIG_INVALID", "Impulsa baseUrl must use https", {
        hint: "The recording endpoint carries a shared secret; it never goes over plain http.",
      });
    }
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(options.slug)) {
      throw new AgentPOSError("CONFIG_INVALID", "Impulsa slug is not valid", {
        hint: "Use the store's slug as it appears in its public URL (lowercase, digits, dashes).",
      });
    }
    this.api = `${base.origin}/api/agentic/${options.slug}`;
    this.storeUrl = `${base.origin}/tienda/publica/${options.slug}`;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async request(path: string, init?: RequestInit): Promise<unknown> {
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.api}${path}`, {
        ...init,
        headers: {
          accept: "application/json",
          "user-agent": "agentpos-connector-impulsa",
          ...(this.options.agentName ? { "x-agent-name": this.options.agentName } : {}),
          ...init?.headers,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (cause) {
      throw connectorHttpError("Impulsa", 0, String(cause));
    }
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      // Not JSON (an error page): keep the text for the error details.
    }
    if (!res.ok) throw this.failure(res.status, body);
    return body;
  }

  /** Maps Impulsa's answers to errors the retry loop can act on. */
  private failure(status: number, body: unknown): AgentPOSError {
    const code = (body as { error?: string } | null)?.error;
    if (status === 409 && code === "pago_en_proceso") {
      // Two calls for the same payment raced; the next one finds the sale.
      return new AgentPOSError("INTERNAL", "Impulsa is still recording this payment", {
        hint: "Nothing to do: the next attempt finds the sale already recorded.",
        retryable: true,
        details: { status, body },
      });
    }
    if (status === 409 || status === 423 || status === 404) {
      // The store refuses this sale as it stands (item gone, store paused, monthly cap, store
      // not available). Retrying on a timer does not fix it: a person has to.
      return new AgentPOSError("INTERNAL", `Impulsa refused the sale (${code ?? status})`, {
        hint: "The payment settled but the store cannot record the sale. Check the store's panel, fix the cause and run `agentpos status --retry`.",
        retryable: false,
        details: { status, body },
      });
    }
    return connectorHttpError(
      "Impulsa",
      status,
      body,
      status === 401 || status === 403
        ? "Check the bridge secret, and that this store's slug is enabled for AgentPOS on Impulsa."
        : undefined,
    );
  }

  private async catalog(): Promise<ImpulsaProduct[]> {
    const all: ImpulsaProduct[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const body = (await this.request(`/catalogo?pagina=${page}&por_pagina=${PAGE_SIZE}`)) as {
        productos?: ImpulsaProduct[];
        total?: number;
      };
      const batch = body.productos ?? [];
      all.push(...batch);
      if (batch.length < PAGE_SIZE || all.length >= (body.total ?? 0)) break;
    }
    return all;
  }

  private static inStock(p: ImpulsaProduct): boolean {
    return p.disponibilidad === "disponible";
  }

  async listProducts(): Promise<ConnectorProduct[]> {
    const products: ConnectorProduct[] = [];
    for (const p of await this.catalog()) {
      // A variant changes the price and the stock; selling the bare product would be wrong.
      if (Array.isArray(p.variantes) && p.variantes.length > 0) continue;
      const priced = !p.precio_a_cotizar && typeof p.precio === "number" && p.precio > 0;
      const quantity = typeof p.unidades_disponibles === "number" ? p.unidades_disponibles : null;
      const attributes: Record<string, string> = {};
      if (p.marca) attributes.brand = p.marca;
      if (p.categoria?.nombre) attributes.category = p.categoria.nombre;
      if (p.sku) attributes.sku = p.sku;
      if (p.tipo) attributes.kind = p.tipo;
      products.push({
        externalId: p.id,
        title: p.nombre,
        description: p.descripcion ?? "",
        url: p.url ?? this.storeUrl,
        ...(p.imagen ? { imageUrl: p.imagen } : {}),
        ...(p.sku ? { sku: p.sku } : {}),
        ...(priced ? { price: { amount: String(p.precio), currency: p.moneda ?? "CLP" } } : {}),
        stock: {
          managed: quantity !== null,
          ...(quantity !== null ? { quantity } : {}),
          inStock: ImpulsaConnector.inStock(p),
        },
        physical: (p.tipo ?? "fisico") === "fisico",
        attributes,
      });
    }
    return products;
  }

  async getAvailability(
    items: Array<{ itemId: string; externalId?: string; quantity: number }>,
  ): Promise<AvailabilityResult[]> {
    const byId = new Map((await this.catalog()).map((p) => [p.id, p]));
    return items.map((item) => {
      const p = item.externalId ? byId.get(item.externalId) : undefined;
      if (!p) return { itemId: item.itemId, available: false };
      const quantity = typeof p.unidades_disponibles === "number" ? p.unidades_disponibles : null;
      const enough = quantity === null || quantity >= item.quantity;
      return {
        itemId: item.itemId,
        externalId: p.id,
        available: ImpulsaConnector.inStock(p) && enough,
        ...(quantity !== null ? { quantity } : {}),
        ...(typeof p.precio === "number" && p.precio > 0
          ? { price: { amount: String(p.precio), currency: p.moneda ?? "CLP" } }
          : {}),
      };
    });
  }

  async createOrder(input: PaidOrderInput): Promise<ConnectorOrderResult> {
    if (!this.options.bridgeSecret) {
      throw new AgentPOSError("CONFIG_INVALID", "Impulsa bridge secret is not set", {
        hint: "Set AGENTPOS_IMPULSA_BRIDGE_SECRET to the value Impulsa has in AGENTPOS_BRIDGE_SECRET.",
      });
    }
    const missing = input.lines.find((l) => !l.externalId);
    if (missing) {
      throw new AgentPOSError("INTERNAL", `Item ${missing.itemId} has no Impulsa product id`, {
        hint: "Seed the catalog from Impulsa again: every item must carry its product id.",
        retryable: false,
      });
    }
    const body = (await this.request("/pagos-externos", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.options.bridgeSecret}`,
      },
      body: JSON.stringify({
        tx_hash: input.payment.txHash,
        red: input.payment.network,
        activo: input.payment.asset,
        monto: formatUsdc(input.payment.amountMinor),
        pagador: input.payment.payer ?? null,
        orden_id: input.orderId,
        items: input.lines.map((l) => ({ producto_id: l.externalId, cantidad: l.quantity })),
        cliente: {
          nombre: input.buyer?.name ?? null,
          email: input.buyer?.email ?? null,
        },
      }),
    })) as { pedido?: { id?: string; numero?: number | string } };
    const id = body.pedido?.id;
    if (!id) {
      throw new AgentPOSError("INTERNAL", "Impulsa answered without a sale id", {
        hint: "Retried automatically. The endpoint is idempotent by transaction hash.",
        retryable: true,
        details: { body },
      });
    }
    return { externalOrderId: String(id), adminUrl: `${new URL(this.api).origin}/ventas` };
  }

  async getOrderStatus(externalOrderId: string): Promise<{ status: string; raw?: unknown }> {
    const body = (await this.request(`/pedidos/${encodeURIComponent(externalOrderId)}`)) as {
      pedido?: { estado_pago?: string };
    };
    return { status: body.pedido?.estado_pago ?? "unknown", raw: body };
  }
}
