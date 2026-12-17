/**
 * Single promise-tail queue — the serialization boundary for ALL school-site
 * HTTP work (hard constraint 4; docs/decisions.md section 7).
 *
 * WHY: PHP sessions take a per-session write lock, so two in-flight requests
 * to the school site can clobber each other's session state (and bespoke
 * handlers race on read/modify/write and CSRF rotation). Every job starts
 * only after the previous one has settled. Never use Promise.all across
 * school pages.
 *
 * Rejection isolation: a failed job still rejects its own caller, but the
 * tail is restored to a fulfilled state so later jobs continue.
 *
 * QUEUE RESERVATION (PM M5 task 2026-11-24; Kimi M5 review note 3): while a
 * ticket submission is pending, NO unrelated school request may interleave
 * between prepare and submit. What the code actually does: enqueue() below
 * checks the cross-process reservation file pending-ticket.json (written by
 * prepareTicket, deleted by every terminal submit path); while it exists and
 * is unexpired, non-reservation jobs are rejected with a clear message, in any
 * process. That file check is the enforcement point and is judged sufficient.
 * (The reserveQueue/releaseQueueReservation in-process hooks are unused
 * leftovers and enforce nothing.) Ticket jobs pass { duringReservation: true }
 * so the flow itself proceeds. src/lib/lock.ts additionally excludes
 * concurrent processes outright.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "./config.js";
import { pendingTicketPath } from "./user-context.js";

export type QueueJob<T> = () => Promise<T> | T;
export interface EnqueueOptions {
  /** True only for the ticket flow's own jobs while the reservation is held. */
  duringReservation?: boolean;
}

let tail: Promise<void> = Promise.resolve();
let reserved: string | null = null;

export function reserveQueue(reason: string): void {
  reserved = reason;
}

export function releaseQueueReservation(): void {
  reserved = null;
}

function crossProcessReservation(): string | null {
  const pendingPath = pendingTicketPath();
  if (!existsSync(pendingPath)) return null;
  try {
    const pending = JSON.parse(readFileSync(pendingPath, "utf8")) as { expires_at?: string };
    if (pending.expires_at && Date.parse(pending.expires_at) > Date.now()) {
      return `a prepared ticket submission is pending (until ${pending.expires_at})`;
    }
  } catch {
    return "a pending-ticket.json exists but is unreadable";
  }
  return null;
}

/** Enqueue one unit of school-site work. Jobs run strictly one at a time. */
export function enqueue<T>(label: string, job: QueueJob<T>, opts?: EnqueueOptions): Promise<T> {
  if (!opts?.duringReservation) {
    const blocked = reserved ?? crossProcessReservation();
    if (blocked) {
      return Promise.reject(
        new Error(
          `School-account queue is reserved: ${blocked}.\n` +
            `No unrelated school request may interleave (docs/decisions.md section 7). ` +
            `Finish or cancel the ticket first (ticket-submit).`,
        ),
      );
    }
  }
  const result = tail.then(() => {
    trace(`start ${label}`);
    return job();
  });
  // Rejection isolation: whatever happens to this job, the tail becomes
  // fulfilled again so the next job still runs.
  tail = result.then(
    () => {
      trace(`end   ${label}`);
    },
    () => {
      trace(`end   ${label} (failed)`);
    },
  );
  return result;
}

/** Resolves once every job enqueued so far has settled (for tests/shutdown). */
export function drain(): Promise<void> {
  return tail;
}

function trace(message: string): void {
  // TRACE_QUEUE=1 logs start/end per request to STDERR (labels are
  // origin+path only — no query strings, no cookies; docs/test-plan.md 2.1).
  if (process.env.TRACE_QUEUE === "1") {
    console.error(`[queue] ${message}`);
  }
}
