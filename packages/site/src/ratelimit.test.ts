/**
 * Who a request is counted as, for the per-IP limits: never something the caller can pick.
 */
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { TokenBucketLimiter, clientIpBehind, rateLimit } from "./ratelimit.js";

function appWith(proxyHops: number, perMinute = 2) {
  const seen: string[] = [];
  const keyOf = clientIpBehind(proxyHops);
  const app = new Hono();
  app.get(
    "/x",
    rateLimit(
      new TokenBucketLimiter({ perMinute }),
      (c) => {
        const key = keyOf(c);
        seen.push(key);
        return key;
      },
      "test",
    ),
    (c) => c.text("ok"),
  );
  const call = (headers: Record<string, string> = {}, socket?: string) =>
    app.fetch(
      new Request("http://shop.test/x", { headers }),
      socket ? { incoming: { socket: { remoteAddress: socket } } } : undefined,
    );
  return { call, seen };
}

describe("the caller's address", () => {
  it("is the entry the proxy wrote, not the one the caller sent", async () => {
    const { call, seen } = appWith(1);
    // What the caller forged comes first; the proxy appends the address it saw.
    await call({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" });
    await call({ "x-forwarded-for": "2.2.2.2, 203.0.113.7" });
    expect(seen).toEqual(["203.0.113.7", "203.0.113.7"]);
  });

  it("cannot be rotated to get a fresh limit", async () => {
    const { call } = appWith(1, 2);
    const statuses: number[] = [];
    for (let n = 0; n < 4; n += 1) {
      const response = await call({ "x-forwarded-for": `10.0.0.${n}, 203.0.113.7` });
      statuses.push(response.status);
    }
    expect(statuses).toEqual([200, 200, 429, 429]);
  });

  it("counts from the right by the number of proxies in front", async () => {
    const { call, seen } = appWith(2);
    // caller, then the CDN's view of the caller... the CDN appends the caller, the proxy the CDN.
    await call({ "x-forwarded-for": "9.9.9.9, 198.51.100.4, 203.0.113.7" });
    expect(seen).toEqual(["198.51.100.4"]);
  });

  it("uses the connection's address when the sidecar is reached directly", async () => {
    const { call, seen } = appWith(0);
    await call({ "x-forwarded-for": "1.1.1.1" }, "192.0.2.10");
    expect(seen).toEqual(["192.0.2.10"]);
  });

  it("does not put every caller without a header in one bucket", async () => {
    const { call, seen } = appWith(1, 1);
    expect((await call({}, "192.0.2.10")).status).toBe(200);
    expect((await call({}, "192.0.2.11")).status).toBe(200);
    expect((await call({}, "192.0.2.10")).status).toBe(429);
    expect(seen).toEqual(["192.0.2.10", "192.0.2.11", "192.0.2.10"]);
  });

  it("takes the only entry when the list is shorter than the proxies configured", async () => {
    const { call, seen } = appWith(3);
    await call({ "x-forwarded-for": "203.0.113.7" });
    expect(seen).toEqual(["203.0.113.7"]);
  });
});
