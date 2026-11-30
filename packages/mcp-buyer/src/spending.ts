/**
 * Append-only spending log per profile (SPEC 02 / SPEC 06 layer D).
 *
 * The period limit of a mandate is only as good as this log, so an amount is written down
 * BEFORE the payment leaves, as a reservation, and resolved afterwards:
 *
 *   reserve  -> the amount counts against the limit from this line on
 *   settled  -> the payment went through; the entry gets its order and transaction
 *   void     -> nothing was charged; the amount stops counting
 *
 * A reservation that is never resolved keeps counting. That is the safe side: it happens when a
 * signed payment left this machine and the store did not confirm it, and only a person looking
 * at the wallet can tell whether the money moved.
 *
 * Checking the limit and writing the reservation happen under a lock file, so two purchases at
 * the same moment, in this process or in another one, cannot both pass the same limit.
 */
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { AgentPOSError, addUsdc, usdcFromMinor } from "@agentpos/core";
import type { UsdcMinor } from "@agentpos/core";
import { profilesDir } from "./profile.js";

export interface SpendingEntry {
  ts: string;
  profile: string;
  site: string;
  cartId: string;
  /** Empty while the payment is unresolved. */
  orderId: string;
  /** Empty while the payment is unresolved. */
  txHash: string;
  network: string;
  asset: string;
  /**
   * In the catalog's unit (USDC, 7 decimals) whatever network paid, so one sum covers every
   * network and the period limit cannot be dodged by spreading payments across them (M2).
   */
  amountMinor: string;
  summary: string;
  /** Set on entries written as a reservation first. */
  reservationId?: string;
  /**
   * `unresolved`: a signed payment left this machine and was never confirmed or ruled out. It
   * counts against the limit until a person resolves it. Absent means settled.
   */
  state?: "unresolved";
}

export interface Reservation {
  profile: string;
  site: string;
  cartId: string;
  amountMinor: string;
  summary: string;
}

interface ReserveLine extends Reservation {
  kind: "reserve";
  id: string;
  ts: string;
}

interface ResolveLine {
  kind: "resolve";
  id: string;
  ts: string;
  state: "settled" | "void";
  orderId?: string;
  txHash?: string;
  network?: string;
  asset?: string;
  reason?: string;
}

type Line = ReserveLine | ResolveLine | (SpendingEntry & { kind?: undefined });

const LOCK_WAIT_MS = 5_000;
/** A lock older than this was left by a process that died. */
const LOCK_STALE_MS = 30_000;

export function spendingLogPath(profile: string): string {
  return join(profilesDir(), `${profile}.spending.jsonl`);
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export class SpendingLog {
  constructor(private readonly file: string) {}

  static forProfile(profile: string): SpendingLog {
    return new SpendingLog(spendingLogPath(profile));
  }

  private write(line: Line): void {
    mkdirSync(dirname(this.file), { recursive: true });
    appendFileSync(this.file, `${JSON.stringify(line)}\n`);
  }

  private lines(): Line[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Line);
  }

  /** Runs `fn` while holding the log's lock file. Fails closed when the lock cannot be had. */
  private withLock<T>(fn: () => T): T {
    mkdirSync(dirname(this.file), { recursive: true });
    const lock = `${this.file}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lock, "wx"));
        break;
      } catch {
        try {
          if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
            unlinkSync(lock);
            continue;
          }
        } catch {
          continue; // the other holder released it between the two calls
        }
        if (Date.now() > deadline) {
          throw new AgentPOSError("MANDATE_EXCEEDED", "The spending log is busy", {
            hint: "Another purchase with this profile is being checked. Nothing was paid; try again.",
            retryable: true,
          });
        }
        sleepSync(25);
      }
    }
    try {
      return fn();
    } finally {
      try {
        unlinkSync(lock);
      } catch {
        // already gone
      }
    }
  }

  /** A payment that is already settled. Kept for callers that do not reserve first. */
  append(entry: SpendingEntry): void {
    this.write(entry);
  }

  /**
   * Checks and reserves in one step. `check` runs with the lock held and sees every amount
   * reserved so far; it throws to refuse. When it returns, the amount is written down and
   * counts against the limit. Returns the reservation id.
   */
  reserve(reservation: Reservation, check: () => void): string {
    return this.withLock(() => {
      check();
      const id = `rsv_${randomBytes(9).toString("base64url")}`;
      this.write({ kind: "reserve", id, ts: new Date().toISOString(), ...reservation });
      return id;
    });
  }

  /** The reserved payment went through. */
  settle(
    id: string,
    result: { orderId: string; txHash: string; network: string; asset: string },
  ): void {
    this.write({ kind: "resolve", id, ts: new Date().toISOString(), state: "settled", ...result });
  }

  /** Nothing was charged for this reservation: it stops counting against the limit. */
  release(id: string, reason: string): void {
    this.write({ kind: "resolve", id, ts: new Date().toISOString(), state: "void", reason });
  }

  /**
   * What counts as spent: settled payments, and reservations nobody resolved. Voided
   * reservations are left out.
   */
  entries(since?: Date): SpendingEntry[] {
    const lines = this.lines();
    const resolved = new Map<string, ResolveLine>();
    for (const line of lines) if (line.kind === "resolve") resolved.set(line.id, line);
    const out: SpendingEntry[] = [];
    for (const line of lines) {
      if (line.kind === "resolve") continue;
      if (line.kind === undefined) {
        out.push(line);
        continue;
      }
      const outcome = resolved.get(line.id);
      if (outcome?.state === "void") continue;
      out.push({
        ts: line.ts,
        profile: line.profile,
        site: line.site,
        cartId: line.cartId,
        orderId: outcome?.orderId ?? "",
        txHash: outcome?.txHash ?? "",
        network: outcome?.network ?? "",
        asset: outcome?.asset ?? "",
        amountMinor: line.amountMinor,
        summary: line.summary,
        reservationId: line.id,
        ...(outcome ? {} : { state: "unresolved" as const }),
      });
    }
    return out.filter((e) => !since || new Date(e.ts) >= since);
  }

  /** Reservations waiting for a person: a signed payment left and was never confirmed. */
  unresolved(): SpendingEntry[] {
    return this.entries().filter((e) => e.state === "unresolved");
  }

  totalSince(since: Date): UsdcMinor {
    return this.entries(since).reduce(
      (acc, e) => addUsdc(acc, usdcFromMinor(e.amountMinor)),
      usdcFromMinor(0n),
    );
  }
}
