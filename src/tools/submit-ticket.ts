/**
 * M5 submitTicket — step 2 of the two-step gated write (docs/decisions.md
 * sections 1 and 7, binding rule 8). THIS IS THE ONLY CODE IN THE PROJECT
 * THAT CAN POST TO THE SCHOOL ACCOUNT.
 *
 * Gate order (nothing is ever auto-submitted):
 *   1. the raw submission handle (printed once by prepareTicket) must be
 *      passed as an argument;
 *   2. an interactive prompt: the run proceeds ONLY if the user types the
 *      literal "yes" in lowercase. Anything else (Yes, ok, continue, empty,
 *      EOF) cancels cleanly: pending state is deleted, NOTHING is POSTed,
 *      exit is non-zero;
 *   3. revalidation: token hash matches pending state, TTL not expired,
 *      session still valid, field hash unchanged since prepare. Any failure
 *      deletes pending state and POSTs nothing;
 *   4. only then the ONE POST happens (the only POST in the project; it runs
 *      on the single queue). With the dry-run argument EVERYTHING up to here
 *      happens except the POST: the exact POST body shape is printed and the
 *      pending state is deleted;
 *   5. after a real POST the ticket list is re-GET and the new record must
 *      actually appear (matched by the subject text and creation evidence)
 *      before success is claimed. Otherwise an explicit UNCERTAIN state is
 *      printed with the list evidence — never a fake success.
 *
 * A second submitTicket after success finds no pending state and refuses.
 * SESSION_EXPIRED anywhere clears the pending state with a clear message that
 * the submission did NOT happen.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import { SessionExpiredError } from "../auth/read.js";
import { PROJECT_ROOT, originAndPath } from "../lib/config.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { pendingTicketPath } from "../lib/user-context.js";
import { apiUrl, endpoints, sisGetJson, sisPostJson } from "../lib/sis-api.js";
import { optionalKey } from "../selectors.js";

const PENDING_FILE = (): string => pendingTicketPath();

interface PendingTicket {
  tokenHash: string;
  fieldHash: string;
  body: Record<string, unknown>;
  subject: string;
  message: string;
  category: string;
  route: { method: string; url: string; authType: string };
  created_at: string;
  expires_at: string;
  ttl_seconds: number;
}

function canonicalBody(body: Record<string, unknown>): string {
  const keys = Object.keys(body).sort();
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, body[k]])));
}

/**
 * Canonical field string hashed into fieldHash (Kimi M5 review note 1).
 * SHAPE — must stay IDENTICAL to the computation in src/tools/prepare-ticket.ts
 * (both files carry this same function on purpose so the PM can see agreement):
 *
 *   "<origin and path form of route.url>" + "\n" + "<canonical JSON body>"
 *
 * where the body JSON has its keys sorted and the url is reduced to origin and
 * path (query strings are never part of the hash). The route url is included
 * so a hash prepared for one endpoint can never validate another.
 * NOTE: a pending-ticket.json written by the OLD hash (body only) fails
 * revalidation by design after this change. That is acceptable because no
 * pending state survives between runs: every terminal path (cancel, dry-run,
 * success, failure) deletes it.
 */
function canonicalFieldString(routeUrl: string, body: Record<string, unknown>): string {
  return `${originAndPath(new URL(routeUrl))}\n${canonicalBody(body)}`;
}

function deletePending(reason: string): void {
  if (existsSync(PENDING_FILE())) rmSync(PENDING_FILE());
  console.log(`Pending state deleted (${reason}). The queue reservation is released.`);
}

/** Exact literal comparison (decisions.md binding rule 8): "yes" only. */
function isExactYes(line: string): boolean {
  return line === "yes";
}

async function confirmYes(): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question('Type yes to submit (anything else cancels): ');
    return isExactYes(answer); // exact, lowercase — "Yes" does NOT count
  } catch {
    return false; // EOF cancels
  } finally {
    rl.close();
  }
}

/**
 * Confirmation resolution (PM final-build refactor): the CLI passes no
 * confirmAnswer and keeps the interactive readline prompt exactly as before;
 * the MCP server passes the submitTicket tool argument. BOTH paths use the
 * same exact-literal comparison and the same full revalidation chain before
 * the POST. Anything other than the literal yes cancels.
 */
async function resolveConfirmation(confirmAnswer?: string): Promise<boolean> {
  if (confirmAnswer !== undefined) return isExactYes(confirmAnswer);
  return await confirmYes();
}

export async function submitTicket(rawToken: string, dryRun: boolean, confirmAnswer?: string): Promise<void> {
  const release = await acquireSchoolAccountLock("ticket-submit");
  try {
    // NOTE: no process.exit() inside this try — it would skip the finally
    // release. Failures throw (outer catch exits non-zero after release);
    // success paths return normally (exit 0).
    if (!existsSync(PENDING_FILE())) {
      throw new Error(
        "No pending ticket found. Run ticket-prepare first (a second submit after success also lands here).",
      );
    }
    const pending = JSON.parse(readFileSync(PENDING_FILE(), "utf8")) as PendingTicket;

    if (!(await resolveConfirmation(confirmAnswer))) {
      deletePending("confirmation was not the literal yes");
      throw new Error("CANCELLED. Nothing was submitted.");
    }

    // ---- Revalidation: any failure deletes pending state and POSTs nothing ----
    const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
    if (tokenHash !== pending.tokenHash) {
      deletePending("submission handle did not match the stored hash");
      throw new Error("REJECTED: wrong submission handle. Nothing was submitted.");
    }
    if (Date.parse(pending.expires_at) <= Date.now()) {
      deletePending("TTL expired");
      throw new Error(`EXPIRED: the prepared ticket expired at ${pending.expires_at}. Nothing was submitted.`);
    }
    const fieldHashNow = createHash("sha256")
      .update(canonicalFieldString(pending.route.url, pending.body), "utf8")
      .digest("hex");
    if (fieldHashNow !== pending.fieldHash) {
      deletePending("field hash changed since prepare");
      throw new Error("REJECTED: the prepared fields changed since prepare. Nothing was submitted.");
    }
    try {
      // Session revalidation GET (Kimi M5 review note 2): MUST bypass the
      // 10-minute read cache so it always reflects fresh session state. This
      // is the ONLY call site that passes bypassCache; every other caller
      // keeps the cache untouched. GET only, still through the single queue.
      await sisGetJson(apiUrl(endpoints.studentGet), true, true);
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        deletePending("session expired");
        throw new Error("SESSION_EXPIRED: the submission did NOT happen. Run npm run login, then prepare again.");
      }
      throw err;
    }

    // ---- dry-run: everything except the POST ----
    if (dryRun) {
      console.log("DRY RUN accepted. Nothing is POSTed in dry-run mode.");
      console.log("");
      console.log("What would have been sent:");
      console.log(`  Method: ${pending.route.method}`);
      console.log(`  URL: ${originAndPath(new URL(pending.route.url))}`);
      console.log(`  Auth: ${pending.route.authType}`);
      console.log("  Body shape:");
      console.log(JSON.stringify(pending.body, null, 2));
      deletePending("dry-run complete");
      return; // exit 0
    }

    // ---- THE ONE POST (the only write in the project) ----
    console.log("Gate accepted. Submitting now...");
    let createdId = "unknown";
    try {
      const res = await sisPostJson(pending.route.url, pending.body);
      const payload = res.json as { data?: Record<string, unknown> } | null;
      const id = payload?.data?.id ?? payload?.data;
      createdId = id === undefined || id === null ? "unknown" : String(id);
      console.log(`POST status: ${res.status}`);
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        deletePending("session expired during POST");
        throw new Error("SESSION_EXPIRED: the submission did NOT happen.");
      }
      deletePending("POST failed");
      throw new Error(
        `SUBMISSION FAILED at the POST step: ${err instanceof Error ? err.message : String(err)}\n` +
          `Check the list yourself before retrying (npm run tickets).`,
      );
    }

    // ---- Confirmation re-GET: success is only claimed if the record appears ----
    let list: { data?: Record<string, unknown> } = {};
    try {
      list = (await sisGetJson(apiUrl(endpoints.serviceRequests), true)) as { data?: Record<string, unknown> };
    } catch (err) {
      deletePending("confirmation re-GET failed");
      throw new Error(
        `UNCERTAIN STATE: the POST returned but the list could not be re-read (${err instanceof Error ? err.message : String(err)}).\n` +
          `Verify manually with npm run tickets before assuming success.`,
      );
    }
    const envelope = (list.data ?? {}) as Record<string, unknown>;
    const items = Array.isArray(envelope[optionalKey("sis.ticketItems")])
      ? (envelope[optionalKey("sis.ticketItems")] as unknown[])
      : [];
    const kCreated = optionalKey("sis.ticketCreatedAt");
    const match = items.find((raw) => {
      const t = (raw ?? {}) as Record<string, unknown>;
      return JSON.stringify(t).includes(pending.subject);
    });
    deletePending("submission flow complete");
    if (match) {
      const t = match as Record<string, unknown>;
      console.log("SUCCESS confirmed: the new request appears in the list.");
      console.log(`  Created id from POST: ${createdId}`);
      console.log(`  List evidence: matched by subject text; list record created_at = ${String(t[kCreated] ?? "unknown")}`);
      return; // exit 0
    }
    console.log("UNCERTAIN STATE: the POST returned but no list record matched the subject text.");
    console.log(`  POST returned id: ${createdId}`);
    console.log(`  List evidence: total=${String(envelope[optionalKey("sis.ticketTotal")] ?? "unknown")}, items=${items.length}`);
    console.log("  Do NOT assume success. Inspect with npm run tickets.");
    throw new Error("Submission could not be confirmed in the list; treat as unconfirmed.");
  } finally {
    release();
  }
}

function main(): void {
  const argv = process.argv.slice(2);
  const dryRun = argv.includes("dry-run");
  const rawToken = argv.filter((a) => a !== "dry-run")[0] ?? "";
  if (!rawToken) {
    console.error("Usage: npm run ticket-submit -- <submission handle> [dry-run]");
    process.exit(1);
  }
  submitTicket(rawToken, dryRun).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main();
}
