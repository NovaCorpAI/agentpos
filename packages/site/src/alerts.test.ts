/**
 * Failures that used to be only a log line now reach a person: an alert webhook that does
 * not answer is tried again, and a background job that keeps failing raises an alert.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { silentLogger } from "@agentpos/core";
import type { AlertEvent } from "./checkout.js";
import {
  BACKGROUND_FAILURES_BEFORE_ALERT,
  alertRetry,
  buildAlertSink,
  watchedJob,
} from "./index.js";

const event: AlertEvent = {
  severity: "critical",
  code: "PAYMENT_MISMATCH",
  message: "test",
  details: {},
  at: new Date().toISOString(),
};

describe("the alert webhook", () => {
  const original = alertRetry.baseMs;
  beforeEach(() => {
    alertRetry.baseMs = 1;
  });
  afterEach(() => {
    alertRetry.baseMs = original;
  });

  it("is tried again when it answers with an error, and stops once it is delivered", async () => {
    const answers = [500, 503, 200];
    let calls = 0;
    const sink = buildAlertSink(
      silentLogger,
      "https://hooks.test/alert",
      (async () =>
        new Response("", { status: answers[calls++] as number })) as typeof globalThis.fetch,
    );
    await sink(event);
    expect(calls).toBe(3);
  });

  it("is tried again when the request itself fails", async () => {
    let calls = 0;
    const sink = buildAlertSink(silentLogger, "https://hooks.test/alert", (async () => {
      calls += 1;
      if (calls === 1) throw new Error("connection reset");
      return new Response(null, { status: 204 });
    }) as typeof globalThis.fetch);
    await sink(event);
    expect(calls).toBe(2);
  });

  it("gives up after three tries without throwing", async () => {
    let calls = 0;
    const sink = buildAlertSink(silentLogger, "https://hooks.test/alert", (async () => {
      calls += 1;
      return new Response("", { status: 500 });
    }) as typeof globalThis.fetch);
    await expect(sink(event)).resolves.toBeUndefined();
    expect(calls).toBe(3);
  });
});

describe("a background job that keeps failing", () => {
  it("alerts on the third failure in a row, once, and starts over after it works", async () => {
    const alerts: AlertEvent[] = [];
    let failing = true;
    const job = watchedJob(
      "retry.loop",
      () => {
        if (failing) throw new Error("database is locked");
      },
      silentLogger,
      (alert) => {
        alerts.push(alert);
      },
    );

    for (let n = 1; n < BACKGROUND_FAILURES_BEFORE_ALERT; n += 1) await job();
    expect(alerts).toHaveLength(0);
    await job();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      severity: "warning",
      code: "BACKGROUND_JOB_FAILING",
      details: { job: "retry.loop", failuresInARow: 3, error: "database is locked" },
    });
    // Still failing: no second alert for the same streak.
    await job();
    await job();
    expect(alerts).toHaveLength(1);

    failing = false;
    await job();
    failing = true;
    for (let n = 0; n < BACKGROUND_FAILURES_BEFORE_ALERT; n += 1) await job();
    expect(alerts).toHaveLength(2);
  });

  it("does not throw into the timer that runs it", async () => {
    const job = watchedJob(
      "order.sweep",
      async () => {
        throw new Error("boom");
      },
      silentLogger,
      () => {
        throw new Error("the sink failed too");
      },
    );
    for (let n = 0; n < 4; n += 1) await expect(job()).resolves.toBeUndefined();
  });
});
