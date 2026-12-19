/**
 * M2 getVideoProgress — video activity progress for the student's courses
 * (LMS: lms.miva.university, Moodle).
 *
 * Reads through the EXISTING path only: fetch + cheerio via read.ts, every
 * request through the single promise-tail queue (src/lib/queue.ts) with the
 * 10-minute read cache in front of it. GET only — nothing is ever written to
 * the school site. No Playwright. Selectors come from src/selectors.ts only.
 *
 * Selector and state evidence (fixtures/lms/*.html, captured 2026-11-24):
 *  - activities are li.activity blocks; the name is .instancename minus the
 *    .accesshide type suffix;
 *  - COMPLETED: .activity-completion-indicator.complete_icon tick present, or
 *    manual button data-toggletype="manual:undo" ("... is marked as done"),
 *    or auto-completion dropdown button text "Done";
 *  - NOT_STARTED: manual button data-toggletype="manual:mark-done", or
 *    auto-completion dropdown button text "To do";
 *  - anything else, including activities with no completion tracking, is
 *    UNKNOWN and printed as unknown — never a guessed state or number.
 *  - NO per-activity percent exists in the real HTML (only section-level
 *    "N% complete" bars and a sidebar course percent), so in_progress with a
 *    percent is produced only if a future VERIFIED per-activity percent slot
 *    is added to src/selectors.ts. Numbers are never invented.
 *
 * Video classification (PM ruling 2026-11-24, Finding 2 — supersedes the
 * earlier name-only rule). Provenance: fixtures/lms/course-361.html, where
 * the activity card hrefs literally carry the module path (histogram across
 * activity cards: mod/feedback, mod/forum, mod/page, mod/quiz, mod/url; the
 * MTH 101 discussion row links to mod/forum/view.php, the Week 1
 * Introductory Video row links to mod/page/view.php). Rules, in order:
 *  1) href guard: only mod/page and mod/url rows are eligible; mod/forum and
 *     mod/quiz rows are never video content and are excluded from the report
 *     entirely;
 *  2) PDF guard: a row whose title literally contains (PDF) is excluded
 *     (token present in real titles, e.g. the GST 127 row "Week 7: Video
 *     Lecture - Renewable Energy Penetration Strategies (PDF)");
 *  3) only then the name pattern (video, recorded, recording) decides.
 * The pattern comes from the fixture's own naming ("Week 1: Introductory
 * Video - ...", "Recorded Live Lesson (...)", "... - Recording"); live
 * lessons without a recording are not videos.
 *
 * States (PM ruling 2026-11-24, Finding 1): completed, not_started and
 * unknown are the ONLY states. No per-activity percent exists in the real
 * HTML (only section-level "N% complete" bars and one sidebar course
 * percent), so no percent is ever read into a per-activity row and
 * in_progress is never emitted. Numbers are never invented.
 *
 * CLI: npm run video-progress           (all dashboard courses)
 *      npm run video-progress -- 361    (one course id)
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { load, type CheerioAPI } from "cheerio";
import { readPage, SessionExpiredError } from "../auth/read.js";
import { PROJECT_ROOT, baseUrl, originAndPath } from "../lib/config.js";
import { readStateFile } from "../lib/data.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { requireSelector } from "../selectors.js";

/** Evidence: fixture activity names (fixtures/lms/course-361.html). */
const VIDEO_NAME_PATTERN = /video|record(ed|ing)/i;

/**
 * Video eligibility (PM ruling 2026-11-24, Finding 2). Provenance:
 * fixtures/lms/course-361.html — activity card hrefs literally carry the
 * module path (histogram: mod/feedback, mod/forum, mod/page, mod/quiz,
 * mod/url). Only mod/page and mod/url rows are eligible; mod/forum and
 * mod/quiz rows are never video content and are excluded entirely. The
 * "(PDF)" token is literal in real titles (e.g. the GST 127 row "Week 7:
 * Video Lecture - Renewable Energy Penetration Strategies (PDF)").
 */
const ELIGIBLE_MODULE_TYPES = new Set(["page", "url"]);
const PDF_TITLE_TOKEN = "(PDF)";

/** Evidence: course codes literally appear in the heading (e.g. "MTH 101 - ..."). */
const COURSE_CODE_PATTERN = /^([A-Z]{2,4}\s?\d{3})\b/;

export type VideoState = "completed" | "not_started" | "unknown";

export interface VideoActivityReport {
  activity: string;
  state: VideoState;
  /** Source URL used to determine the state (origin+path, query stripped). */
  sourceUrl: string;
  /**
   * U1: the activity's course-module id — the numeric id= of its
   * /mod/<type>/view.php href, which is what markActivityComplete takes as
   * cmid. Absent when the href carries no such id (never inferred; a course
   * id or discussion id is NOT a cmid). The integer is not a secret; the
   * printed sourceUrl stays origin+path either way.
   */
  cmid?: number;
}

export interface CourseReport {
  courseId: string;
  /** "unknown" when not literally parseable from the page. */
  code: string;
  name: string;
  /** Source URL used (origin+path, query stripped). */
  sourceUrl: string;
  activities: VideoActivityReport[];
  /** Set when the course page could not be read or parsed. */
  error?: string;
}

interface CourseRef {
  courseId: string;
  name: string;
  url: string;
}

function normalize(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function dashboardUrl(): string {
  try {
    const u = readStateFile("dashboard-url.txt").trim();
    if (u) return u;
  } catch {
    // fall through to the error below
  }
  throw new Error(
    "No dashboard URL recorded at dashboard-url.txt. Sign in again in the app (account panel, person icon), or run npm run login in a terminal (it records the dashboard URL reached after login).",
  );
}

/**
 * Course list from the dashboard page. Course URLs are taken from the links
 * literally present on the page — no URL template is ever invented, so a
 * course id that is not linked cannot be read (reported as a blocker-style
 * error instead of a guess).
 */
function discoverCourses($: CheerioAPI): CourseRef[] {
  const byId = new Map<string, CourseRef>();
  $(requireSelector("lms.courseLink")).each((_i, el) => {
    const href = $(el).attr("href") ?? "";
    let u: URL;
    try {
      u = new URL(href, baseUrl());
    } catch {
      return;
    }
    const id = u.searchParams.get("id");
    if (!id) return;
    const name = normalize($(el).text()) || "unknown";
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, { courseId: id, name, url: u.toString() });
    } else if (existing.name === "unknown" && name !== "unknown") {
      existing.name = name;
    }
  });
  return [...byId.values()];
}

function activityName($: CheerioAPI, li: ReturnType<CheerioAPI>): string {
  const el = li.find(requireSelector("lms.activityName")).first().clone();
  el.find(requireSelector("lms.accesshideSuffix")).remove();
  return normalize(el.text()) || "unknown";
}

/**
 * Activity module type from the link href (PM Finding 2 rule). The href is
 * literally present in fixtures/lms/course-361.html, e.g. mod/page/view.php
 * for the Week 1 Introductory Video row and mod/forum/view.php for the MTH
 * 101 discussion row.
 */
function moduleTypeOf($: CheerioAPI, li: ReturnType<CheerioAPI>): string {
  const href = li.find(requireSelector("lms.activityLink")).first().attr("href") ?? "";
  try {
    const path = new URL(href, baseUrl()).pathname;
    const m = path.match(/^\/mod\/([^/]+)\//);
    return (m?.[1] ?? "unknown").toLowerCase();
  } catch {
    return "unknown";
  }
}

/**
 * U1: the activity's cmid — the numeric id= query parameter of a
 * /mod/<type>/view.php href, the course-module id markActivityComplete
 * accepts. Absent for any other href; never inferred, never guessed.
 */
function cmidOf(href: string | undefined): number | undefined {
  if (!href) return undefined;
  let u: URL;
  try {
    u = new URL(href, baseUrl());
  } catch {
    return undefined;
  }
  if (!/^\/mod\/[^/]+\/view\.php$/.test(u.pathname)) return undefined;
  const id = u.searchParams.get("id");
  if (!id || !/^\d+$/.test(id)) return undefined;
  const n = Number(id);
  return Number.isSafeInteger(n) && n >= 1 && n <= 2_147_483_647 ? n : undefined;
}

/**
 * Completion state from the markers that literally exist in the fixture.
 * Values not observed in real HTML resolve to unknown — never guessed.
 * Only completed, not_started and unknown exist (PM ruling Finding 1).
 */
function activityState($: CheerioAPI, li: ReturnType<CheerioAPI>): VideoState {
  if (li.find(requireSelector("lms.completedIndicator")).length > 0) {
    return "completed";
  }
  const manual = li.find(requireSelector("lms.manualCompletionButton")).first();
  if (manual.length > 0) {
    const toggletype = manual.attr("data-toggletype") ?? "";
    if (toggletype === "manual:undo") return "completed";
    if (toggletype === "manual:mark-done") return "not_started";
    return "unknown";
  }
  const auto = li.find(requireSelector("lms.autoCompletionButton")).first();
  if (auto.length > 0) {
    const text = normalize(auto.text());
    if (text === "Done") return "completed";
    if (text === "To do") return "not_started";
    return "unknown";
  }
  return "unknown";
}

export async function getVideoProgress(courseId?: string): Promise<CourseReport[]> {
  const dash = await readPage(dashboardUrl());
  let courses = discoverCourses(load(dash.text));

  if (courseId) {
    courses = courses.filter((c) => c.courseId === courseId);
    if (courses.length === 0) {
      throw new Error(
        `Course ${courseId} is not linked from the dashboard page.\n` +
          `Only courses literally linked on the dashboard can be read — URL templates are never invented.`,
      );
    }
  }

  const reports: CourseReport[] = [];
  for (const c of courses) {
    // Sequential on purpose: every request goes through the one queue.
    let page;
    try {
      page = await readPage(c.url);
    } catch (err) {
      if (err instanceof SessionExpiredError) throw err;
      reports.push({
        courseId: c.courseId,
        code: "unknown",
        name: c.name,
        sourceUrl: originAndPath(c.url),
        activities: [],
        error: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    const $ = load(page.text);
    let report: CourseReport;
    try {
      const heading = normalize($(requireSelector("lms.courseHeading")).first().text()) || c.name;
      const codeMatch = heading.match(COURSE_CODE_PATTERN);
      const activities: VideoActivityReport[] = [];
      $(requireSelector("lms.activityItem")).each((_i, el) => {
        const li = $(el);
        const name = activityName($, li);
        // Guards first, name pattern last (PM ruling Finding 2).
        if (!ELIGIBLE_MODULE_TYPES.has(moduleTypeOf($, li))) return;
        if (name.includes(PDF_TITLE_TOKEN)) return;
        if (!VIDEO_NAME_PATTERN.test(name)) return;
        const cmid = cmidOf(li.find(requireSelector("lms.activityLink")).first().attr("href"));
        activities.push({
          activity: name,
          state: activityState($, li),
          sourceUrl: page.url,
          ...(cmid !== undefined ? { cmid } : {}),
        });
      });
      report = {
        courseId: c.courseId,
        code: codeMatch?.[1] ?? "unknown",
        name: heading,
        sourceUrl: page.url,
        activities,
      };
    } catch (err) {
      report = {
        courseId: c.courseId,
        code: "unknown",
        name: c.name,
        sourceUrl: page.url,
        activities: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
    reports.push(report);
  }
  return reports;
}

function printReport(reports: CourseReport[]): void {
  console.log("Video progress report (getVideoProgress)");
  console.log(`Generated: ${new Date().toISOString()}`);
  console.log(
    "Source: LMS pages via fetch + cheerio (single queue, 10-minute cache). Printed URLs are origin+path only.",
  );
  for (const r of reports) {
    console.log("");
    console.log(`Course ${r.courseId} | code: ${r.code} | name: ${r.name}`);
    console.log(`  Page: ${r.sourceUrl}`);
    if (r.error) {
      console.log(`  unknown (page could not be read: ${r.error}) (source: ${r.sourceUrl})`);
      continue;
    }
    if (r.activities.length === 0) {
      console.log(`  unknown (no video activities found on the page) (source: ${r.sourceUrl})`);
      continue;
    }
    for (const a of r.activities) {
      const cmidPart = a.cmid !== undefined ? ` (cmid: ${a.cmid})` : "";
      console.log(`  [${a.state}] ${a.activity}${cmidPart} (source: ${a.sourceUrl})`);
    }
  }
}

function main(): void {
  const arg = process.argv.slice(2).find((a) => a !== "--");
  void (async () => {
    // Cross-process school-account lock (PM M5 ruling): released in finally.
    const release = await acquireSchoolAccountLock("video-progress");
    try {
      printReport(await getVideoProgress(arg));
    } finally {
      release();
    }
  })().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
