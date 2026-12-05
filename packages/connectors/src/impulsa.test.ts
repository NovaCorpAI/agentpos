import { describe, expect, it, vi } from "vitest";
import { AgentPOSError, usdc } from "@agentpos/core";
import type { PaidOrderInput } from "@agentpos/core";
import { ImpulsaConnector } from "./impulsa.js";

const PRODUCT_ID = "0b0e7a52-5d0e-4f0a-9d53-6d1c5f2f9a11";
const TX = "a".repeat(64);
const SECRET = "s".repeat(32);

const mug = {
  id: PRODUCT_ID,
  nombre: "Taza de greda",
  descripcion: "Taza hecha a mano, 300 ml",
  sku: "TZ-01",
  marca: "Taller Sur",
  tipo: "fisico",
  categoria: { nombre: "Tazas", slug: "tazas" },
  url: "https://impulsaapp.cl/tienda/publica/taller-sur/tazas/taza-de-greda",
  imagen: "https://cdn.impulsaapp.cl/taza.jpg",
  moneda: "CLP",
  precio: 9900,
  precio_a_cotizar: false,
  disponibilidad: "disponible",
  unidades_disponibles: 4,
  variantes: [],
};

function mockFetch(
  routes: Record<string, (init?: RequestInit) => { status?: number; body: unknown }>,
) {
  return vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const key = Object.keys(routes).find((k) => url.includes(k));
    if (!key) return new Response("{}", { status: 404 });
    const { status = 200, body } = routes[key]!(init);
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  });
}

function connector(fetchImpl: typeof globalThis.fetch, bridgeSecret: string = SECRET) {
  return new ImpulsaConnector({
    baseUrl: "https://impulsaapp.cl",
    slug: "taller-sur",
    bridgeSecret,
    fetchImpl,
  });
}

const paid: PaidOrderInput = {
  orderId: "ord_1",
  lines: [
    {
      itemId: "taza-de-greda",
      quantity: 2,
      title: "Taza de greda",
      externalId: PRODUCT_ID,
      unitPriceUsdc: usdc("10.5"),
      lineTotalUsdc: usdc("21"),
      physical: true,
    },
  ],
  totalUsdc: usdc("21"),
  payment: {
    txHash: TX,
    network: "stellar:pubnet",
    asset: "USDC",
    amountMinor: usdc("21"),
    payer: "GBUYER",
    ts: "2026-12-05T00:00:00Z",
  },
  createdAt: "2026-12-05T00:00:00Z",
};

describe("ImpulsaConnector", () => {
  it("refuses plain http, a bad url and a bad slug", () => {
    const fetchImpl = mockFetch({});
    const build = (baseUrl: string, slug: string) => () =>
      new ImpulsaConnector({ baseUrl, slug, fetchImpl });
    expect(build("http://impulsaapp.cl", "a")).toThrowError(AgentPOSError);
    expect(build("nope", "a")).toThrowError(AgentPOSError);
    expect(build("https://impulsaapp.cl", "A/b")).toThrowError(AgentPOSError);
    expect(build("http://localhost:3000", "a")).not.toThrow();
  });

  it("lists products with id, CLP price and stock, and leaves out products with variants", async () => {
    const fetchImpl = mockFetch({
      "/catalogo": () => ({
        body: {
          total: 3,
          productos: [
            mug,
            { ...mug, id: "v", nombre: "Polera", variantes: [{ clave: "x" }] },
            {
              ...mug,
              id: "s",
              nombre: "Asesoria",
              tipo: "servicio",
              precio: 0,
              precio_a_cotizar: true,
              unidades_disponibles: null,
            },
          ],
        },
      }),
    });
    const products = await connector(fetchImpl).listProducts();
    expect(products.map((p) => p.title)).toEqual(["Taza de greda", "Asesoria"]);
    expect(products[0]).toMatchObject({
      externalId: PRODUCT_ID,
      price: { amount: "9900", currency: "CLP" },
      stock: { managed: true, quantity: 4, inStock: true },
      physical: true,
      sku: "TZ-01",
    });
    expect(products[1]!.price).toBeUndefined();
    expect(products[1]!.physical).toBe(false);
    expect(products[1]!.stock.managed).toBe(false);
  });

  it("reads every page of a large catalog", async () => {
    const page = (n: number) => Array.from({ length: n }, (_, i) => ({ ...mug, id: `p${i}` }));
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      const first = String(input).includes("?pagina=1&");
      return new Response(
        JSON.stringify({ total: 130, productos: first ? page(100) : page(30) }),
        { status: 200 },
      );
    });
    expect(await connector(fetchImpl).listProducts()).toHaveLength(130);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("answers availability from the live catalog", async () => {
    const fetchImpl = mockFetch({ "/catalogo": () => ({ body: { total: 1, productos: [mug] } }) });
    const result = await connector(fetchImpl).getAvailability([
      { itemId: "a", externalId: PRODUCT_ID, quantity: 4 },
      { itemId: "b", externalId: PRODUCT_ID, quantity: 5 },
      { itemId: "c", externalId: "gone", quantity: 1 },
      { itemId: "d", quantity: 1 },
    ]);
    expect(result.map((r) => r.available)).toEqual([true, false, false, false]);
    expect(result[0]).toMatchObject({ quantity: 4, price: { amount: "9900", currency: "CLP" } });
  });

  it("records the paid sale with the transaction hash and the bridge secret", async () => {
    let headers: Record<string, string> = {};
    let body: Record<string, unknown> = {};
    const fetchImpl = mockFetch({
      "/pagos-externos": (init) => {
        headers = init?.headers as Record<string, string>;
        body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return { status: 201, body: { pedido: { id: "venta-1", numero: 42 } } };
      },
    });
    const result = await connector(fetchImpl).createOrder(paid);
    expect(result.externalOrderId).toBe("venta-1");
    expect(headers.authorization).toBe(`Bearer ${SECRET}`);
    expect(body).toMatchObject({
      tx_hash: TX,
      red: "stellar:pubnet",
      activo: "USDC",
      pagador: "GBUYER",
      orden_id: "ord_1",
      items: [{ producto_id: PRODUCT_ID, cantidad: 2 }],
    });
    expect(Number(body.monto)).toBe(21);
  });

  it("does not call Impulsa without the secret or without a product id", async () => {
    const fetchImpl = mockFetch({});
    await expect(connector(fetchImpl, "").createOrder(paid)).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
    const { externalId: _omit, ...line } = paid.lines[0]!;
    await expect(connector(fetchImpl).createOrder({ ...paid, lines: [line] })).rejects.toMatchObject(
      { retryable: false },
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("retries a race and a server error, and stops on a refusal a person must fix", async () => {
    const answer = (status: number, body: unknown) =>
      connector(mockFetch({ "/pagos-externos": () => ({ status, body }) })).createOrder(paid);
    await expect(answer(409, { error: "pago_en_proceso" })).rejects.toMatchObject({ retryable: true });
    await expect(answer(503, {})).rejects.toMatchObject({ retryable: true });
    await expect(answer(409, { error: "limite_tienda" })).rejects.toMatchObject({ retryable: false });
    await expect(answer(423, { error: "tienda_pausada" })).rejects.toMatchObject({ retryable: false });
    await expect(answer(401, { error: "no_autorizado" })).rejects.toMatchObject({
      code: "CONFIG_INVALID",
    });
  });

  it("treats an answer without a sale id as a failure to retry", async () => {
    const fetchImpl = mockFetch({ "/pagos-externos": () => ({ status: 200, body: {} }) });
    await expect(connector(fetchImpl).createOrder(paid)).rejects.toMatchObject({ retryable: true });
  });
});
