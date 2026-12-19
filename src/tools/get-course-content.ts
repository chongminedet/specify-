/**
 * M8 getCourseContent — read-only course materials and links from the LMS.
 *
 * Course links, course headings, and activity rows reuse the verified M1/M2
 * selectors. Page content is fetched only through readPage, which applies the
 * shared promise queue and read cache. Every school request is sequential.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { load, type CheerioAPI } from "cheerio";
import {
  isSchoolHost,
  lmsOrigin,
  moodleSesskey,
  postWithSession,
  readPage,
  SessionExpiredError,
} from "../auth/read.js";
import { PROJECT_ROOT, baseUrl, originAndPath } from "../lib/config.js";
import { readStateFile } from "../lib/data.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { requireKey, requireSelector } from "../selectors.js";

const MAX_CONTENT_FETCHES = 25;
const COURSE_CODE_PATTERN = /^([A-Z]{2,4}\s?\d{3})\b/;
const SECRET_QUERY_KEY = /^(sesskey|token|access_token|auth|secret|signature|sig)$/i;

export type CourseMaterialType = "page" | "file" | "pdf" | "external url" | "forum" | "quiz" | "other";

export interface CourseMaterialRow {
  title: string;
  type: CourseMaterialType;
  href: string;
  parentTitle?: string;
  moduleType: string;
  /**
   * U1: the numeric id= of a /mod/<type>/view.php href — the course-module
   * id markActivityComplete accepts. Absent when the href carries no such
   * id (never inferred). The integer itself is not a secret.
   */
  cmid?: number;
}

export interface CourseContentCourse {
  code: string;
  title: string;
  rows: CourseMaterialRow[];
}

export interface CourseContentReport {
  courses: CourseContentCourse[];
  contentFetchCount: number;
  contentFetchCapReached: boolean;
  notes: string[];
}

interface CourseRef {
  name: string;
  url: string;
}

interface CourseIndex {
  code: string;
  title: string;
  rows: CourseMaterialRow[];
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function dashboardUrl(): string {
  try {
    const url = readStateFile("dashboard-url.txt").trim();
    if (url) return url;
  } catch {
    // Report the missing login state with the same actionable hint as other tools.
  }
  throw new Error("No dashboard URL recorded. Sign in again in the app (account panel, person icon) — or run npm run login in a terminal — to record it.");
}

function requirePageSuccess(page: Awaited<ReturnType<typeof readPage>>, label: string): void {
  if (page.status >= 400) {
    throw new Error(`${label} unavailable (HTTP ${page.status} at ${originAndPath(page.url)}).`);
  }
}

function discoverCourses($: CheerioAPI): CourseRef[] {
  const byUrl = new Map<string, CourseRef>();
  $(requireSelector("lms.courseLink")).each((_i, element) => {
    const href = $(element).attr("href") ?? "";
    try {
      const url = new URL(href, baseUrl());
      const coursePath = url.pathname.includes("/course/view.php");
      if (!coursePath || !url.searchParams.has("id")) return;
      const absoluteUrl = url.toString();
      const name = normalize($(element).text()) || "unknown";
      if (!byUrl.has(absoluteUrl)) byUrl.set(absoluteUrl, { name, url: absoluteUrl });
    } catch {
      // An href that cannot be resolved is not a course URL and is not fetched.
    }
  });
  return [...byUrl.values()];
}

/**
 * Full enrolled-course list from the myoverview AJAX service the dashboard
 * itself calls. The static HTML only carries a rolling 5-item "Recent"
 * dropdown, so it can never expose every course (verified 2026-11-30: the
 * static page had 5 links while the service returned 9). This is a READ-ONLY
 * Moodle service call through the same lib/ajax/service.php path already
 * proven in mark-activity-complete.ts; it changes no record. The method and
 * field keys are VERIFIED in src/selectors.ts against the captured response
 * in fixtures/lms/api-myoverview-enrolled-courses.json.
 *
 * The sesskey travels only in the request URL and is never logged; printed
 * URLs use originAndPath(). A non-200 or malformed response is not masked —
 * the caller falls back to the static links and says so.
 */
async function discoverCoursesFromOverview(): Promise<CourseRef[]> {
  const method = requireSelector("lms.enrolledCoursesMethod");
  const sesskey = moodleSesskey();
  const endpoint = `${lmsOrigin()}/lib/ajax/service.php?sesskey=${sesskey}&info=${method}`;
  const payload = JSON.stringify([
    {
      index: 0,
      methodname: method,
      args: {
        classification: "all",
        customfieldname: "",
        customfieldvalue: "",
        limit: 0,
        offset: 0,
        sort: "fullname",
      },
    },
  ]);

  const res = await postWithSession(endpoint, payload, "application/json");
  if (res.status >= 400) {
    throw new Error(
      `My overview course list unavailable (HTTP ${res.status} at ${originAndPath(new URL(endpoint))}).`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.text);
  } catch {
    throw new Error("My overview course list returned non-JSON; refusing to guess.");
  }
  const result = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | undefined;
  if (!result || result.error) {
    const exc = result?.exception as Record<string, unknown> | undefined;
    const message = typeof exc?.message === "string" ? exc.message : "unknown Moodle exception";
    throw new Error(`My overview course list refused the request: ${message}`);
  }

  const data = result[requireKey("lms.overviewDataKey")] as Record<string, unknown> | undefined;
  const raw = data?.[requireKey("lms.overviewCoursesKey")];
  if (!Array.isArray(raw)) {
    throw new Error("My overview course list had no courses array; refusing to guess.");
  }

  const kName = requireKey("lms.overviewCourseNameKey");
  const kUrl = requireKey("lms.overviewCourseUrlKey");
  const courses: CourseRef[] = [];
  for (const item of raw) {
    const row = item as Record<string, unknown>;
    const href = String(row[kUrl] ?? "");
    const name = normalize(String(row[kName] ?? "")) || "unknown";
    try {
      const url = new URL(href, baseUrl());
      if (url.pathname !== "/course/view.php" || !url.searchParams.has("id")) continue;
      if (!isSchoolHost(url)) continue;
      const absoluteUrl = url.toString();
      if (!courses.some((c) => c.url === absoluteUrl)) {
        courses.push({ name, url: absoluteUrl });
      }
    } catch {
      // An href that cannot be resolved is not a course URL and is not fetched.
    }
  }
  return courses;
}

function courseCodeOf(title: string): string {
  return title.match(COURSE_CODE_PATTERN)?.[1] ?? "unknown";
}

function normalizeCourseCode(code: string): string {
  return normalize(code).toUpperCase();
}

/**
 * Does this dashboard course (name = "CODE - Title") satisfy the keyword?
 * Exact course-code match first (the behaviour before the fast-mode change),
 * otherwise a case-insensitive substring of the full name — which covers both
 * the code and the title ("computing" -> "COS 101 - Introduction to Computing
 * Sciences"). Plain substring only: never fuzzy, never guessed.
 */
function courseMatches(courseName: string, keyword: string): boolean {
  const kw = normalizeCourseCode(keyword);
  const code = normalizeCourseCode(courseCodeOf(courseName));
  if (code !== "UNKNOWN" && code === kw) return true;
  return normalize(courseName).toLowerCase().includes(normalize(keyword).toLowerCase());
}

function absoluteHref(rawHref: string | undefined, base: string): string {
  if (!rawHref?.trim()) return "unknown";
  try {
    const url = new URL(rawHref.trim(), base);
    if (url.protocol !== "http:" && url.protocol !== "https:") return "unknown";
    return url.toString();
  } catch {
    return "unknown";
  }
}

function moduleTypeOf(href: string): string {
  if (href === "unknown") return "unknown";
  try {
    const pathname = new URL(href).pathname;
    return pathname.match(/^\/mod\/([^/]+)\//)?.[1]?.toLowerCase() ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * U1: the row's cmid — the numeric id= query parameter of a
 * /mod/<type>/view.php href, the course-module id markActivityComplete
 * accepts. Absent for any other href (a course id is NOT a cmid);
 * never inferred, never guessed.
 */
function cmidOf(href: string): number | undefined {
  if (href === "unknown") return undefined;
  let u: URL;
  try {
    u = new URL(href);
  } catch {
    return undefined;
  }
  if (!/^\/mod\/[^/]+\/view\.php$/.test(u.pathname)) return undefined;
  const id = u.searchParams.get("id");
  if (!id || !/^\d+$/.test(id)) return undefined;
  const n = Number(id);
  return Number.isSafeInteger(n) && n >= 1 && n <= 2_147_483_647 ? n : undefined;
}

function isPdf(title: string, href: string): boolean {
  return /\(pdf\)|\.pdf\b/i.test(title) || /\.pdf(?:$|[?#])/i.test(href);
}

function materialType(moduleType: string, title: string, href: string): CourseMaterialType {
  if (isPdf(title, href)) return "pdf";
  if (moduleType === "page") return "page";
  if (moduleType === "url") return "external url";
  if (moduleType === "forum") return "forum";
  if (moduleType === "quiz") return "quiz";
  if (href !== "unknown" && new URL(href).pathname.includes("/pluginfile.php")) return "file";
  return "other";
}

function activityRows($: CheerioAPI, pageUrl: string): CourseMaterialRow[] {
  const rows: CourseMaterialRow[] = [];
  $(requireSelector("lms.activityItem")).each((_i, element) => {
    const item = $(element);
    const nameElement = item.find(requireSelector("lms.activityName")).first().clone();
    nameElement.find(requireSelector("lms.accesshideSuffix")).remove();
    const title = normalize(nameElement.text()) || "unknown";
    const rawHref = item.find(requireSelector("lms.activityLink")).first().attr("href");
    const href = absoluteHref(rawHref, pageUrl);
    const moduleType = moduleTypeOf(href);
    const cmid = cmidOf(href);
    rows.push({
      title,
      type: materialType(moduleType, title, href),
      href,
      moduleType,
      ...(cmid !== undefined ? { cmid } : {}),
    });
  });
  return rows;
}

export function planContentFetches<T>(pageItems: readonly T[]): {
  items: T[];
  capReached: boolean;
} {
  return {
    items: pageItems.slice(0, MAX_CONTENT_FETCHES),
    capReached: pageItems.length > MAX_CONTENT_FETCHES,
  };
}

function isDocumentHref(href: string): CourseMaterialType | undefined {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return undefined;
  }
  const value = `${url.pathname}?${url.search}`.toLowerCase();
  if (/\.pdf(?:$|[?&#\s])/.test(value)) return "pdf";
  if (url.pathname.includes("/pluginfile.php")) return "file";
  return undefined;
}

function hasSecretQuery(href: string): boolean {
  try {
    const url = new URL(href);
    return [...url.searchParams.keys()].some((key) => SECRET_QUERY_KEY.test(key));
  } catch {
    return false;
  }
}

function documentRows(
  html: string,
  pageUrl: string,
  parentTitle: string,
): CourseMaterialRow[] {
  const $ = load(html);
  const body = $(requireSelector("lms.pageContentBody")).first();
  if (body.length === 0) {
    throw new Error(
      `Unexpected page shape at ${originAndPath(pageUrl)}: verified page content body was not found. Refusing to guess.`,
    );
  }

  const rows: CourseMaterialRow[] = [];
  body.find(requireSelector("lms.pageContentLink")).each((_i, element) => {
    const anchor = $(element);
    const rawHref = anchor.attr("href");
    const href = absoluteHref(rawHref, pageUrl);
    if (href === "unknown") return;
    const title = normalize(anchor.text()) || "unknown";
    const type = isDocumentHref(href);
    if (!type) return;
    rows.push({
      title,
      type,
      href,
      parentTitle,
      moduleType: "document",
    });
  });
  return rows;
}

export async function getCourseContent(
  courseCode?: string,
  deepScanPages = false,
): Promise<CourseContentReport> {
  const dashboard = await readPage(dashboardUrl());
  requirePageSuccess(dashboard, "Course dashboard");
  const staticCourses = discoverCourses(load(dashboard.text));

  // The full list comes from the myoverview AJAX service the dashboard itself
  // uses; the static "Recent" dropdown is only a rolling subset (and the sole
  // source before this fix). Merge both, de-duplicated by URL, so no course is
  // lost if one source is incomplete. If the service is unavailable, keep the
  // static links and say so — never invent a course URL.
  const byUrl = new Map<string, CourseRef>();
  let overviewNote: string | undefined;
  try {
    for (const course of await discoverCoursesFromOverview()) {
      byUrl.set(course.url, course);
    }
  } catch (err) {
    if (err instanceof SessionExpiredError) throw err;
    overviewNote =
      `Full course list was unavailable (${err instanceof Error ? err.message : String(err)}); ` +
      `using only the ${staticCourses.length} courses linked on the static dashboard.`;
  }
  for (const course of staticCourses) {
    if (!byUrl.has(course.url)) byUrl.set(course.url, course);
  }
  const courses = [...byUrl.values()];
  if (courses.length === 0) {
    throw new Error("No course links were found on the LMS dashboard.");
  }

  const indexes: CourseIndex[] = [];
  const wanted = courseCode ? normalize(courseCode) : undefined;
  const matches = wanted ? courses.filter((course) => courseMatches(course.name, wanted)) : [];
  if (wanted && matches.length === 0) {
    throw new Error(`Course ${wanted} was not found in the LMS dashboard course pages.`);
  }
  if (wanted && matches.length > 1) {
    // Ambiguity: hand back the candidates, never guess which one was meant.
    throw new Error(
      `Course "${wanted}" matches ${matches.length} courses: ` +
        `${matches.map((course) => course.name).join("; ")}. Pass the exact course code (e.g. "GST 127").`,
    );
  }
  // Exactly one candidate when a keyword was given — only that course index
  // is read (no full 5-course scan): the other half of fast mode.
  const coursesToRead = wanted ? matches : courses;
  for (const course of coursesToRead) {
    const page = await readPage(course.url);
    requirePageSuccess(page, `Course index for ${course.name}`);
    const $ = load(page.text);
    const title = normalize($(requireSelector("lms.courseHeading")).first().text()) || course.name || "unknown";
    const code = courseCodeOf(title);
    indexes.push({
      code,
      title,
      rows: activityRows($, page.url),
    });
    if (wanted) break;
  }

  if (wanted && indexes.length === 0) {
    throw new Error(`Course ${wanted} was not found in the LMS dashboard course pages.`);
  }

  const pageItems = indexes.flatMap((index) =>
    index.rows
      .filter((row) => row.moduleType === "page" && row.href !== "unknown")
      .map((row) => ({ index, row })),
  );
  // Fast mode (the default): the dashboard + course index pages above are all
  // that gets fetched — the inner mod/page bodies are skipped entirely.
  // deepScanPages=true restores the previous behaviour: fetch up to the
  // 25-cap page bodies to surface documents embedded inside lesson pages.
  const fetchPlan = deepScanPages ? planContentFetches(pageItems) : { items: [], capReached: false };
  const notes: string[] = [];
  if (overviewNote) notes.push(overviewNote);
  if (!deepScanPages && pageItems.length > 0) {
    notes.push(
      `Fast mode: ${pageItems.length} lesson pages were not opened — pass deepScanPages: true to list documents embedded inside them.`,
    );
  }
  let contentFetchCount = 0;

  for (const { index, row } of fetchPlan.items) {
    contentFetchCount += 1;
    let page: Awaited<ReturnType<typeof readPage>>;
    try {
      page = await readPage(row.href);
    } catch (err) {
      if (err instanceof SessionExpiredError) throw err;
      if (err instanceof TypeError && err.message === "fetch failed") {
        notes.push(`unknown (content links unavailable for ${row.title}; network request failed)`);
        continue;
      }
      throw err;
    }
    if (page.status >= 400) {
      notes.push(
        `unknown (content links unavailable for ${row.title}; HTTP ${page.status} at ${originAndPath(page.url)})`,
      );
      continue;
    }
    const childRows = documentRows(page.text, page.url, row.title);
    index.rows.push(...childRows);
  }

  return {
    courses: indexes.map(({ code, title, rows }) => ({ code, title, rows })),
    contentFetchCount,
    contentFetchCapReached: fetchPlan.capReached,
    notes,
  };
}

export function formatCourseContent(report: CourseContentReport): string {
  const lines = [
    "Course materials (getCourseContent)",
    "Title | Type | URL (| cmid: <id> for /mod/.../view.php activity URLs)",
  ];
  for (const course of report.courses) {
    lines.push("", `Course ${course.code} | ${course.title}`);
    if (course.rows.length === 0) {
      lines.push("unknown | unknown | unknown");
      continue;
    }
    for (const row of course.rows) {
      const title = row.parentTitle ? `${row.parentTitle} > ${row.title}` : row.title;
      const href =
        row.href !== "unknown" && hasSecretQuery(row.href)
          ? "unknown (URL withheld because it contains a sensitive query parameter)"
          : row.href;
      const cmidPart = row.cmid !== undefined ? ` | cmid: ${row.cmid}` : "";
      lines.push(`${title} | ${row.type} | ${href}${cmidPart}`);
    }
  }
  for (const note of report.notes) lines.push(note);
  if (report.contentFetchCapReached) {
    lines.push(
      `Content fetch cap reached: fetched ${report.contentFetchCount} page items; remaining page content was not fetched.`,
    );
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((arg) => arg !== "--");
  const deepScanPages = argv.includes("--deep");
  const courseCode = argv.find((arg) => arg !== "--deep");
  const release = await acquireSchoolAccountLock("course-content");
  try {
    console.log(formatCourseContent(await getCourseContent(courseCode, deepScanPages)));
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
