/**
 * Pilot helpers: single-use invite codes + traffic counters.
 *
 * Invite codes (non-shareable): the operator sets INVITE_CODES=a,b,c. The
 * first student to sign in SUCCESSFULLY with a code binds it to their school
 * email — anyone else presenting the same code is refused. Only a sha256
 * hash of the code is stored. Retrying with the same email is allowed (a
 * failed first attempt never burns the code).
 *
 * Traffic: plain counters (visit | signin | message) in one table. No page
 * URLs, no IPs, no personal data — just "how many users / how much use",
 * which is what the pilot needs to report.
 */
import { createHash } from "node:crypto";
import { openDataDb } from "./data.js";

function hash(code: string): string {
  return createHash("sha256").update(code.trim().toLowerCase()).digest("hex");
}

export function gateActive(): boolean {
  return (process.env.INVITE_CODES ?? "").trim().length > 0;
}

/** List of valid codes from the environment (comparison only; never logged). */
function validCodes(): string[] {
  return (process.env.INVITE_CODES ?? "")
    .split(",")
    .map((c) => c.trim())
    .filter(Boolean);
}

export type InviteCheck = "ok" | "unknown" | "taken";

/**
 * Check a code for a given school email:
 *  - "unknown": not in INVITE_CODES at all
 *  - "taken":   already bound to a DIFFERENT student's email (shared/reused)
 *  - "ok":      fresh, or already bound to THIS email (retries work)
 */
export function checkInvite(code: string, email: string): InviteCheck {
  const c = (code ?? "").trim();
  if (!validCodes().includes(c)) return "unknown";
  const row = openDataDb()
    .prepare("SELECT email FROM invite_codes WHERE code_hash = ?")
    .get(hash(c)) as { email: string } | undefined;
  if (!row) return "ok";
  return row.email === email.trim().toLowerCase() ? "ok" : "taken";
}

/** Bind a code to a student's email (call only after a successful sign-in). */
export function bindInvite(code: string, email: string): void {
  openDataDb()
    .prepare(
      `INSERT INTO invite_codes (code_hash, email, used_at) VALUES (?, ?, ?)
       ON CONFLICT (code_hash) DO NOTHING`,
    )
    .run(hash(code), email.trim().toLowerCase(), new Date().toISOString());
}

/** Log one traffic event (kind: visit | signin | message). */
export function track(kind: "visit" | "signin" | "message", userId = ""): void {
  try {
    openDataDb()
      .prepare("INSERT INTO traffic (at, user_id, kind) VALUES (?, ?, ?)")
      .run(new Date().toISOString(), userId, kind);
  } catch {
    // traffic must never break the app
  }
}

/** Plain-text pilot dashboard: totals + today. No personal data. */
export function trafficReport(): string {
  const db = openDataDb();
  const today = new Date().toISOString().slice(0, 10);
  const total = (kind: string): number =>
    (db.prepare("SELECT COUNT(*) AS n FROM traffic WHERE kind = ?").get(kind) as { n: number }).n;
  const todayCount = (kind: string): number =>
    (
      db.prepare("SELECT COUNT(*) AS n FROM traffic WHERE kind = ? AND at LIKE ?").get(kind, `${today}%`) as {
        n: number;
      }
    ).n;
  const users = (db.prepare("SELECT COUNT(*) AS n FROM app_users").get() as { n: number }).n;
  const codesUsed = (db.prepare("SELECT COUNT(*) AS n FROM invite_codes").get() as { n: number }).n;
  return [
    "SPECIFY. - pilot traffic",
    `students (accounts): ${users}`,
    `invite codes used:    ${codesUsed}${gateActive() ? ` of ${validCodes().length}` : " (gate off)"}`,
    "",
    `visits:   ${total("visit")} total / ${todayCount("visit")} today`,
    `sign-ins: ${total("signin")} total / ${todayCount("signin")} today`,
    `messages: ${total("message")} total / ${todayCount("message")} today`,
  ].join("\n");
}