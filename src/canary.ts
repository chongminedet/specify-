/**
 * M6 nightly canary (PM M6 task 2026-11-24; decisions.md section 6;
 * docs/test-plan.md section 13). READ-ONLY health check of the school
 * surfaces. Plain-text output, meaningful exit code, log-only alerts
 * (standing decision: no email, SMS or network notification).
 *
 * Checks:
 *  (a) LMS fingerprints — dashboard + course page: counts of the VERIFIED
 *      selectors are compared against expected-fingerprints.json. The file
 *      holds NON-secret counts and selector names only, never HTML. Created
 *      from live values on first run (with a created line and a manual-update
 *      note). Any mismatch prints a plain-text diff (selector name, expected
 *      count, actual count) and exits non-zero. Override the file location
 *      with FINGERPRINTS_FILE (test support for deliberate-failure demos).
 *  (b) Suspicious render (PM ruling from the M2 anomaly): a course page with a
 *      course heading present but ZERO activity rows is flagged with its own
 *      message and a non-zero exit (the transient truncated-response case).
 *  (c) SIS session health — one GET to student/get; on SESSION_EXPIRED or auth
 *      failure a clear plain-text re-login instruction (npm run login) and
 *      non-zero exit. Success prints ok only, no data.
 *  (d) Ticket endpoint reachability — GET the service-fee-requests list route;
 *      HTTP 200 expected regardless of record count. Reachability only, no
 *      content is logged.
 *  (e) local KB index (INFORMATIONAL) — a doc_chunks row count from the
 *      embedded LanceDB store; a "no index yet" note when it is empty. The
 *      canary does NOT fail on KB problems (the KB is optional at runtime).
 *  (f) Secret hygiene — every printed URL is reduced to origin and path the
 *      read.ts way; no cookie, token or JWT strings ever appear.
 *
 * Exit codes: 0 = all checks healthy; 1 = findings; 2 = could not run
 * (school-account lock held — a canary that could not check is a failed
 * check, per the PM M6 ruling).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "cheerio";
import { readPage, SessionExpiredError, sisAuthHeaders } from "./auth/read.js";
import { PROJECT_ROOT, originAndPath } from "./lib/config.js";
import { readStateFile } from "./lib/data.js";
import { acquireSchoolAccountLock } from "./lib/lock.js";
import { apiUrl, endpoints, sisGetJson } from "./lib/sis-api.js";
import { requireSelector } from "./selectors.js";

const LOG_DIR = join(PROJECT_ROOT, (process.env.LOG_DIR ?? "./logs").trim() || "./logs");
const FINGERPRINTS_FILE =
  process.env.FINGERPRINTS_FILE?.trim() || join(PROJECT_ROOT, "expected-fingerprints.json");

const findings: string[] = [];
const reportLines: string[] = [];

function say(line: string): void {
  console.log(line);
  reportLines.push(line);
}

function finding(line: string): void {
  findings.push(line);
  say(`  FINDING: ${line}`);
}

/** Fingerprint diff: selector name, expected count, actual count (exported
 *  for scripts/m6-canary-selftest.ts). */
export function compareFingerprints(
  expected: Record<string, number>,
  actual: Record<string, number>,
): string[] {
  const diffs: string[] = [];
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const e = expected[key];
    const a = actual[key];
    if (e !== a) {
      diffs.push(`${key} | expected ${e ?? "(absent)"} | actual ${a ?? "(absent)"}`);
    }
  }
  return diffs;
}

/** Suspicious-render rule (PM ruling, M2 anomaly): heading present but zero
 *  activity rows (exported for scripts/m6-canary-selftest.ts). */
export function evaluateCoursePage(courseId: string, headingText: string, activityCount: number): string[] {
  const out: string[] = [];
  if (headingText.trim() !== "" && activityCount === 0) {
    out.push(
      `SUSPICIOUS RENDER on course ${courseId}: a course heading is present but the page has ZERO activity rows. ` +
        `This matches the transient truncated-response anomaly seen in M2; treat as a failed check and re-run before assuming real site drift.`,
    );
  }
  return out;
}

function dashboardUrl(): string {
  try {
    const u = readStateFile("dashboard-url.txt").trim();
    if (u) return u;
  } catch {
    // fall through
  }
  throw new Error("dashboard-url.txt not found. Run: npm run login first.");
}

interface FingerprintsFile {
  created: string;
  note: string;
  pages: Record<string, { url: string; courseId?: string; selectors: Record<string, number> }>;
}

async function main(): Promise<number> {
  // Returns the process exit code and NEVER calls process.exit inside the
  // lock try/catch: exiting there would skip the finally release (the bug the
  // M5 hardening fixed). The caller exits with the returned code afterwards.
  let release: (() => void) | null = null;
  try {
    release = await acquireSchoolAccountLock("m6-canary");
  } catch (err) {
    console.error(
      `canary: FAILED TO RUN (school-account lock held: ${err instanceof Error ? err.message.split("\n")[0] : String(err)})`,
    );
    console.error("canary: a check that could not run is a failed check (exit 2).");
    return 2;
  }

  try {
    say(`Canary report, generated ${new Date().toLocaleString()} (local time)`);
    say("Read-only checks. Alerting is log-only by standing decision.");
    say("");

    // ---- (a) + (b) LMS fingerprints and suspicious-render check ----
    say("[check a] LMS fingerprint (dashboard and course page):");
    try {
      const dashUrl = dashboardUrl();
      const dashPage = await readPage(dashUrl);
      const $d = load(dashPage.text);
      const dashCounts: Record<string, number> = {
        [requireSelector("lms.courseLink")]: $d(requireSelector("lms.courseLink")).length,
        [requireSelector("auth.logoutLink")]: $d(requireSelector("auth.logoutLink")).length,
      };

      // Deterministic course page: the dashboard's course link with the lowest
      // id (dashboard order changes with recency, ids do not). The href is
      // taken from the real page; no URL is ever constructed from guesses.
      let courseUrl = "";
      let courseId = "";
      let lowest = Number.POSITIVE_INFINITY;
      $d(requireSelector("lms.courseLink")).each((_i, el) => {
        const href = $d(el).attr("href") ?? "";
        try {
          const u = new URL(href, dashUrl);
          const id = Number.parseInt(u.searchParams.get("id") ?? "", 10);
          if (Number.isFinite(id) && id < lowest) {
            lowest = id;
            courseId = String(id);
            courseUrl = u.toString();
          }
        } catch {
          // ignore unparsable links
        }
      });
      if (!courseUrl) throw new Error("No course link found on the LMS dashboard page.");

      const coursePage = await readPage(courseUrl);
      const $c = load(coursePage.text);
      const heading = $c(requireSelector("lms.courseHeading")).first().text();
      const courseCounts: Record<string, number> = {
        [requireSelector("lms.activityItem")]: $c(requireSelector("lms.activityItem")).length,
        [requireSelector("lms.activityName")]: $c(requireSelector("lms.activityName")).length,
        [requireSelector("lms.completedIndicator")]: $c(requireSelector("lms.completedIndicator")).length,
        [requireSelector("lms.manualCompletionButton")]: $c(requireSelector("lms.manualCompletionButton")).length,
        [requireSelector("lms.autoCompletionButton")]: $c(requireSelector("lms.autoCompletionButton")).length,
        [requireSelector("auth.logoutLink")]: $c(requireSelector("auth.logoutLink")).length,
        [requireSelector("lms.courseHeading")]: $c(requireSelector("lms.courseHeading")).length,
      };

      say(`  dashboard: ${originAndPath(dashUrl)}`);
      for (const [sel, n] of Object.entries(dashCounts)) say(`    ${sel} = ${n}`);
      say(`  course page: ${originAndPath(courseUrl)} (course id ${courseId})`);
      for (const [sel, n] of Object.entries(courseCounts)) say(`    ${sel} = ${n}`);

      // (a) compare against the stored baseline
      let baseline: FingerprintsFile | null = null;
      try {
        baseline = JSON.parse(readFileSync(FINGERPRINTS_FILE, "utf8")) as FingerprintsFile;
      } catch {
        baseline = null;
      }
      if (!baseline) {
        const created: FingerprintsFile = {
          created: new Date().toLocaleString(),
          note:
            "NON-secret fingerprint: selector names and counts only, never HTML. " +
            "Created from live values on first canary run. MANUAL UPDATE: after an intended site or " +
            "study-progress change (for example completion counts moving), delete this file and re-run " +
            "npm run canary to re-baseline, or edit the counts by hand. FINGERPRINTS_FILE overrides this path.",
          pages: {
            dashboard: { url: originAndPath(dashUrl), selectors: dashCounts },
            course: { url: originAndPath(courseUrl), courseId, selectors: courseCounts },
          },
        };
        mkdirSync(join(FINGERPRINTS_FILE, ".."), { recursive: true });
        writeFileSync(FINGERPRINTS_FILE, JSON.stringify(created, null, 2), "utf8");
        say(`  baseline CREATED at ${FINGERPRINTS_FILE} from the live values above.`);
        say("  manual-update note: delete the file and re-run to re-baseline after intended changes.");
      } else {
        const dashDiffs = compareFingerprints(baseline.pages.dashboard?.selectors ?? {}, dashCounts);
        const courseDiffs = compareFingerprints(baseline.pages.course?.selectors ?? {}, courseCounts);
        if (dashDiffs.length === 0 && courseDiffs.length === 0) {
          say("  fingerprint: ok (all selector counts match the baseline)");
        } else {
          say("  fingerprint DIFF (selector name | expected count | actual count):");
          for (const d of [...dashDiffs, ...courseDiffs]) {
            finding(`fingerprint drift: ${d}`);
          }
        }
      }

      // (b) suspicious render on the course page
      for (const msg of evaluateCoursePage(courseId, heading, $c(requireSelector("lms.activityItem")).length)) {
        finding(msg);
      }
      if ($c(requireSelector("lms.activityItem")).length > 0) {
        say("[check b] suspicious render: ok (heading and activity rows both present)");
      }
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        finding("LMS checks could not run: session expired. Run: npm run login");
      } else {
        finding(`LMS checks failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // ---- (c) SIS session health ----
    say("[check c] SIS session health:");
    try {
      await sisGetJson(apiUrl(endpoints.studentGet));
      say("  ok");
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        finding("SIS session check failed: the session is expired or rejected. Run: npm run login");
      } else {
        finding(`SIS session check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // ---- (d) ticket endpoint reachability ----
    say("[check d] ticket endpoint reachability:");
    try {
      const page = await readPage(apiUrl(endpoints.serviceRequests), sisAuthHeaders());
      if (page.status === 200) {
        say("  ok (HTTP 200)");
      } else {
        finding(`ticket endpoint returned HTTP ${page.status} (expected 200)`);
      }
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        finding("ticket endpoint check failed: session expired. Run: npm run login");
      } else {
        finding(`ticket endpoint check failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // ---- (e) local KB index (informational only, never fails the canary) ----
    say("[check e] local KB index (informational):");
    try {
      const { countChunks } = await import("./kb/db.js");
      const rows = await countChunks();
      if (rows > 0) {
        say(`  ok (doc_chunks rows: ${rows})`);
      } else {
        say("  skipped (no index yet; run: npm run data:setup then npm run kb:index)");
      }
    } catch (err) {
      say(
        `  skipped (${err instanceof Error ? err.message.split("\n")[0] : String(err)}). ` +
          "The KB is optional at runtime; this does not fail the canary.",
      );
    }

    // ---- summary ----
    say("");
    if (findings.length === 0) {
      say("RESULT: OK, all checks healthy.");
    } else {
      say(`RESULT: ${findings.length} FINDING(S):`);
      for (const f of findings) say(`  - ${f}`);
    }

    // Log-only alerting: the plain-text report is written to LOG_DIR too.
    mkdirSync(LOG_DIR, { recursive: true });
    const logFile = join(LOG_DIR, `canary-report-${new Date().toISOString().slice(0, 10)}.log`);
    writeFileSync(logFile, `${reportLines.join("\n")}\n`, "utf8");
    console.log(`Report written to ${logFile}`);

    return findings.length === 0 ? 0 : 1;
  } finally {
    release?.();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  void main()
    .then((code) => {
      process.exit(code);
    })
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
