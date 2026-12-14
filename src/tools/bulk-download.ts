/**
 * M10 bulk download — only on an explicit request, always in two steps.
 *
 * 1. planBulkDownload lists what WOULD be saved for one course. Nothing is
 *    downloaded at this step.
 * 2. runBulkPdfs / saveVideoLinks act on that plan only after the user
 *    confirms it in the chat.
 *
 * PDFs and school files go through downloadMaterial (school host only, bytes,
 * sanitized names, saved under MIVA_Downloads). Video lectures are Vimeo
 * embeds, not files on MIVA; the video files are NOT downloaded. Instead the
 * lecture page links are written to a text file for the course.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "cheerio";
import { readPage, SessionExpiredError } from "../auth/read.js";
import { requireSelector } from "../selectors.js";
import { getCourseContent, type CourseMaterialRow } from "./get-course-content.js";
import { downloadDir, downloadMaterial } from "./download-material.js";

export type BulkKind = "pdf" | "video";
export const MAX_BULK_FILES = 60;

export interface BulkItem {
  title: string;
  href: string;
}

export interface BulkPlan {
  kind: BulkKind;
  courseCode: string;
  courseTitle: string;
  items: BulkItem[];
  /** True when the course had more matches than MAX_BULK_FILES. */
  truncated: boolean;
}

function isPdfRow(row: CourseMaterialRow): boolean {
  return (row.type === "pdf" || row.type === "file") && row.href !== "unknown";
}

function isVideoRow(row: CourseMaterialRow): boolean {
  return row.href !== "unknown" && row.moduleType === "page" && /video/i.test(row.title);
}

export async function planBulkDownload(course: string, kind: BulkKind): Promise<BulkPlan> {
  if (!course.trim()) throw new Error("Name a course, e.g. MTH 101.");
  const report = await getCourseContent(course);
  const c = report.courses[0];
  if (!c) throw new Error(`Course ${course} was not found.`);
  const seen = new Set<string>();
  const matches = c.rows
    .filter(kind === "pdf" ? isPdfRow : isVideoRow)
    .filter((row) => (seen.has(row.href) ? false : (seen.add(row.href), true)))
    .map((row) => ({ title: row.title, href: row.href }));
  return {
    kind,
    courseCode: c.code,
    courseTitle: c.title,
    items: matches.slice(0, MAX_BULK_FILES),
    truncated: matches.length > MAX_BULK_FILES,
  };
}

export function formatPlan(plan: BulkPlan): string {
  const what = plan.kind === "pdf" ? "PDF/file downloads" : "video lecture links";
  const lines = [`${plan.courseTitle}: ${plan.items.length} ${what} found.`];
  plan.items.forEach((item, i) => lines.push(`${i + 1}. ${item.title}`));
  if (plan.truncated) lines.push(`Only the first ${MAX_BULK_FILES} are included.`);
  if (plan.items.length === 0) lines.push("Nothing to save.");
  else if (plan.kind === "pdf") lines.push("", "Nothing has been downloaded yet. Press Confirm to save them to MIVA_Downloads.");
  else lines.push("", "Videos are hosted on Vimeo and are not downloaded. Press Confirm to save this link list as a text file.");
  return lines.join("\n");
}

export interface BulkRunResult {
  saved: string[];
  failed: string[];
  stoppedEarly?: string;
}

/**
 * "(PDF)" items are often lesson pages (/mod/page/view.php) that embed the
 * document in an iframe. Return the embedded document URL, or the item URL
 * itself when it already points at a file.
 */
const EMBED_SELECTOR_BY_PATH: Record<string, string> = {
  "/mod/page/view.php": "activity.lessonPdfFrame",
  "/mod/url/view.php": "activity.urlResourceFrame",
};

export async function resolveDocumentUrl(href: string): Promise<string> {
  const url = new URL(href);
  const slot = EMBED_SELECTOR_BY_PATH[url.pathname];
  if (!slot) return href;
  const page = await readPage(href);
  if (page.status >= 400) throw new Error(`page unavailable (HTTP ${page.status})`);
  const src = load(page.text)(requireSelector(slot)).first().attr("src");
  if (!src) throw new Error("no embedded document found on the page");
  return new URL(src, href).toString();
}

/** MIVA sometimes answers 502/503/504; one retry after a short pause. */
async function withOneRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof SessionExpiredError || !/HTTP 5\d\d/.test(String(err))) throw err;
    await new Promise((r) => setTimeout(r, 3000));
    return await fn();
  }
}

/** Download every PDF/file in a confirmed plan, one at a time. */
export async function runBulkPdfs(plan: BulkPlan): Promise<BulkRunResult> {
  const result: BulkRunResult = { saved: [], failed: [] };
  for (const item of plan.items) {
    try {
      const fileUrl = await withOneRetry(() => resolveDocumentUrl(item.href));
      const r = await withOneRetry(() => downloadMaterial(fileUrl, `${plan.courseCode} - ${item.title}`));
      result.saved.push(r.filename);
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        result.stoppedEarly = "Your MIVA session expired. Run npm run login, then try again.";
        break;
      }
      result.failed.push(`${item.title}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}

/** Write the video lecture links of a confirmed plan to one text file. */
export function saveVideoLinks(plan: BulkPlan): string {
  const dir = downloadDir();
  mkdirSync(dir, { recursive: true });
  const base = `${plan.courseCode} video links`.replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  let path = join(dir, `${base}.txt`);
  for (let n = 1; existsSync(path); n++) path = join(dir, `${base} (${n}).txt`);
  const lines = [`${plan.courseTitle} — video lectures`, ""];
  for (const item of plan.items) lines.push(item.title, item.href, "");
  writeFileSync(path, lines.join("\n"), "utf8");
  return path;
}

export function formatRun(result: BulkRunResult): string {
  const lines = [`Saved ${result.saved.length} file(s) to MIVA_Downloads.`];
  for (const name of result.saved) lines.push(`  ${name}`);
  if (result.failed.length) {
    lines.push(`${result.failed.length} failed:`);
    for (const f of result.failed) lines.push(`  ${f}`);
  }
  if (result.stoppedEarly) lines.push(result.stoppedEarly);
  return lines.join("\n");
}
