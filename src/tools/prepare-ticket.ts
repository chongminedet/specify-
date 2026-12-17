/**
 * M5 prepareTicket — step 1 of the two-step gated write (docs/decisions.md
 * sections 1 and 7, binding rule 8). THIS TOOL PERFORMS GET ONLY. It never
 * POSTs anything: the only POST in the project lives in submit-ticket.ts
 * behind the literal-"yes" gate and revalidation.
 *
 * CREATE ROUTE (established from real captured content, never guessed):
 *   POST https://sis-be.miva.university/student/letter-requests
 *   - route: services.LETTER_REQUEST in the route registry,
 *     fixtures/sis/scripts/_next_static_chunks_06g6xm6xkdikn.js.txt;
 *   - method POST: literal call site i.L.post(...LETTER_REQUEST, e) and the
 *     body construction, in the services-page chunk
 *     fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt;
 *   - auth shape: Authorization Bearer <access token from the saved session
 *     auth-storage> plus X-Origin-Portal: student (the app's own axios
 *     interceptors in the same fixtures). Token values are never logged.
 *   The sibling creates (student/transcript-requests, student/id-card-requests,
 *   student/switch-enrollment-requests) are equally established but not wired;
 *   the letter request is the benign default (digital copy to the learner).
 *
 * REQUIRED FIELDS (form validation rules literally present in
 * _next_static_chunks_1-j4yf_7fp5dv.js.txt): letter_type, request_type,
 * purposes (>=1), recipient_email; purpose_other when purposes includes
 * "other"; additional_information when non-empty. Option vocabularies come
 * from the same fixture (t6 letter_type, t3 request_type, t8 purposes,
 * t5="other"); delivery_method defaults to "digital_copy" there, and the
 * mode derivation literals are delivery_hard_copy / pickup_hard_copy /
 * unofficial_copy_to_learner / email_to_receiving_institution. No value
 * outside these vocabularies is ever invented; anything missing is refused.
 *
 * FIELD MAPPING NOTE (reported to PM): the real body has NO subject field, so
 * --subject and --message are normalized into the single free-text field
 * additional_information as "<subject>\n<message>". The confirmation re-GET
 * later matches the created record by that subject text.
 *
 * Pending state (pending-ticket.json, gitignored): stores the ticket token
 * ONLY as a sha256 hash (the raw value is printed to the user exactly once as
 * the submission handle and never logged, never written to fixtures, never in
 * error messages — hard constraint 5 covers one-time tokens), the normalized
 * field hash, the CSRF/form evidence (none exists: Bearer + JSON), a
 * non-secret session fingerprint (the JWT exp time only), created timestamp
 * and the TTL from TICKET_TOKEN_TTL_SECONDS. It also carries the queue
 * reservation (queue.ts comment documents the mechanism).
 */
import { createHash, randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getLocalStorage } from "../auth/store.js";
import { PROJECT_ROOT, originAndPath } from "../lib/config.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { pendingTicketPath } from "../lib/user-context.js";
import { apiUrl, endpoints, sisGetJson } from "../lib/sis-api.js";
import { requireKey } from "../selectors.js";

const PENDING_FILE = (): string => pendingTicketPath();

/** Only these values are ever sent (fixture vocabularies, see header). */
const LETTER_TYPES = [
  "confirmation_letter",
  "attestation_letter",
  "proof_of_english",
  "reference_letter",
  "introduction_letter",
  "certificate_verification",
  "graduation_confirmation",
];
const REQUEST_TYPES = ["official", "unofficial"];
const PURPOSE_VALUES = [
  "further_education_university_admission",
  "employment_job_application",
  "immigration_visa_application",
  "professional_certification",
  "scholarship_application",
  "personal_records",
  "verification",
  "other",
];

function argValue(name: string): string {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1].trim() : "";
}

function canonicalBody(body: Record<string, unknown>): string {
  const keys = Object.keys(body).sort();
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, body[k]])));
}

/**
 * Canonical field string hashed into fieldHash (Kimi M5 review note 1).
 * SHAPE — must stay IDENTICAL to the computation in src/tools/submit-ticket.ts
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

/** Non-secret session fingerprint: the JWT exp time only (value never shown). */
function sessionTokenExpiry(): string {
  const value = getLocalStorage("https://sis.miva.university", "auth-storage");
  if (!value) return "unknown";
  try {
    const parsed = JSON.parse(value) as { state?: { access_token?: string } };
    const token = parsed.state?.access_token;
    if (!token) return "unknown";
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as {
      exp?: number;
    };
    return payload.exp ? new Date(payload.exp * 1000).toISOString() : "unknown";
  } catch {
    return "unknown";
  }
}

export async function prepareTicket(input: {
  subject: string;
  message: string;
  category: string;
  requestType: string;
  purposes: string[];
  recipientEmail: string;
  otherPurpose: string;
}): Promise<void> {
  const release = await acquireSchoolAccountLock("ticket-prepare");
  try {
    // NOTE: no process.exit() inside this try — it would skip the finally
    // release. Failures throw; the outer catch exits non-zero after release.
    if (existsSync(PENDING_FILE())) {
      throw new Error(
        "A pending ticket already exists. Submit or cancel it first (npm run ticket-submit).\n" +
          `Pending state file: ${PENDING_FILE()}`,
      );
    }
    if (!input.subject || !input.message) {
      throw new Error("Both --subject and --message are required.");
    }
    const problems: string[] = [];
    if (!LETTER_TYPES.includes(input.category)) {
      problems.push(
        `--category is required and must be one of the real letter_type values: ${LETTER_TYPES.join(", ")}`,
      );
    }
    if (!REQUEST_TYPES.includes(input.requestType)) {
      problems.push(`--request-type must be one of: ${REQUEST_TYPES.join(", ")}`);
    }
    if (input.purposes.length === 0 || input.purposes.some((p) => !PURPOSE_VALUES.includes(p))) {
      problems.push(`--purposes must be a comma list drawn from: ${PURPOSE_VALUES.join(", ")}`);
    }
    if (!input.recipientEmail.includes("@")) {
      problems.push("--recipient-email is required (the real form requires it)");
    }
    if (input.purposes.includes("other") && !input.otherPurpose) {
      problems.push("--other-purpose is required when purposes includes other");
    }
    if (problems.length > 0) {
      throw new Error(
        "Refusing to prepare: the real form requires these fields (evidence in src/tools/prepare-ticket.ts header).\n" +
          problems.map((p) => `  - ${p}`).join("\n"),
      );
    }

    // GET only: real student identifiers + session validity.
    const student = (await sisGetJson(apiUrl(endpoints.studentGet))) as { data?: Record<string, unknown> };
    const personal = (student.data?.personal_details ?? {}) as Record<string, unknown>;
    const profile = (student.data?.student_profile ?? {}) as Record<string, unknown>;
    const learnerId = personal[requireKey("sis.studentId")];
    const studentId = profile[requireKey("sis.studentProfileUserId")];
    if (typeof learnerId !== "string" || typeof studentId !== "string") {
      throw new Error("Could not read learner_id / student_id from the real student record.");
    }

    // Normalization: the real body has no subject field (documented above).
    const additionalInformation = `${input.subject}\n${input.message}`.trim();
    // Mode derivation (fixture literals): digital_copy + unofficial ->
    // unofficial_copy_to_learner; digital_copy + official ->
    // email_to_receiving_institution.
    const derivedMode =
      input.requestType === "unofficial" ? "unofficial_copy_to_learner" : "email_to_receiving_institution";

    const body: Record<string, unknown> = {
      [requireKey("sis.letterLearnerId")]: learnerId,
      [requireKey("sis.letterStudentId")]: studentId,
      [requireKey("sis.letterType")]: input.category,
      [requireKey("sis.letterRequestType")]: input.requestType,
      [requireKey("sis.letterPurposes")]: input.purposes,
      [requireKey("sis.letterRecipientEmail")]: input.recipientEmail,
      [requireKey("sis.letterDeliveryMode")]: derivedMode,
      [requireKey("sis.letterModeOfDelivery")]: derivedMode,
    };
    if (input.purposes.includes("other")) {
      body[requireKey("sis.letterPurposeOther")] = input.otherPurpose.trim();
    }
    body[requireKey("sis.letterAdditionalInformation")] = additionalInformation;

    const routeUrl = `${endpoints.letterCreate.base}/${endpoints.letterCreate.path}`;
    const fieldHash = createHash("sha256").update(canonicalFieldString(routeUrl, body), "utf8").digest("hex");
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken, "utf8").digest("hex");
    const ttl = Number.parseInt(process.env.TICKET_TOKEN_TTL_SECONDS ?? "900", 10) || 900;
    const now = new Date();

    // ---- PLAIN TEXT FIELD SUMMARY: exactly what would be POSTed ----
    console.log("PREPARED TICKET (nothing has been submitted; GET only)");
    console.log("");
    console.log("What would be POSTed:");
    console.log(`  Method: POST`);
    console.log(`  URL: ${originAndPath(new URL(routeUrl))}`);
    console.log(
      `  Auth: Authorization Bearer <access token from the saved session auth-storage, value never shown> plus X-Origin-Portal header`,
    );
    console.log("  Body fields:");
    for (const [k, v] of Object.entries(body)) {
      console.log(`    ${k} = ${JSON.stringify(v)}`);
    }
    console.log("");
    console.log("Provenance: POST student/letter-requests (route registry _next_static_chunks_06g6xm6xkdikn.js.txt;");
    console.log("  call site and body in _next_static_chunks_1-j4yf_7fp5dv.js.txt). No CSRF or form-generation");
    console.log("  fields exist in the captured content; the API is Bearer-authenticated JSON.");
    console.log("");
    console.log(`Field hash: ${fieldHash}`);
    console.log(`Pending state: ${PENDING_FILE()} (token stored ONLY as a hash)`);
    console.log(`Submission TTL: ${ttl} s (expires ${new Date(now.getTime() + ttl * 1000).toISOString()})`);
    console.log("");
    console.log("SUBMISSION HANDLE (printed exactly once, never stored or logged):");
    console.log(`  ${rawToken}`);
    console.log("");
    console.log("Next: npm run ticket-submit -- <submission handle>   (add dry-run to test the gate)");
    console.log("A queue reservation is now held: unrelated school requests are refused until submit or cancel.");

    writeFileSync(
      PENDING_FILE(),
      JSON.stringify(
        {
          tokenHash,
          fieldHash,
          body,
          subject: input.subject,
          message: input.message,
          category: input.category,
          route: {
            method: "POST",
            url: routeUrl,
            authType: "Bearer access token from saved session auth-storage (never shown) plus X-Origin-Portal header",
          },
          csrfEvidence:
            "none: no CSRF or form-generation fields exist in fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt or the route registry; the API is Bearer-authenticated JSON",
          session_fingerprint: { token_expires_at: sessionTokenExpiry() },
          created_at: now.toISOString(),
          expires_at: new Date(now.getTime() + ttl * 1000).toISOString(),
          ttl_seconds: ttl,
          queue_reserved: true,
        },
        null,
        2,
      ),
      "utf8",
    );
  } finally {
    release();
  }
}

function main(): void {
  prepareTicket({
    subject: argValue("subject"),
    message: argValue("message"),
    category: argValue("category"),
    requestType: argValue("request-type"),
    purposes: argValue("purposes")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean),
    recipientEmail: argValue("recipient-email"),
    otherPurpose: argValue("other-purpose"),
  }).catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main();
}
