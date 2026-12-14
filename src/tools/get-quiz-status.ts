/**
 * M9 getQuizStatus — read-only quiz details for a quiz activity.
 *
 * GET of /mod/quiz/view.php?id=<cmid> through the shared session reader.
 * Reports the quiz name, the rules box, the attempt summary (status, start
 * time), and the label of the start/continue button.
 *
 * It never follows the button: startattempt.php creates or continues an
 * attempt on the school site, and the quiz view page has no read-only link to
 * the questions. Questions must be opened in the browser by the student.
 *
 * Usage:
 *   npm run quiz -- <cmid>
 */
import { pathToFileURL } from "node:url";
import { load, type CheerioAPI } from "cheerio";
import { lmsOrigin, readPage } from "../auth/read.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { requireSelector } from "../selectors.js";

export interface QuizStatusReport {
  title: string;
  /** Rules box text, e.g. "Attempts allowed: 1". */
  info: string;
  /** Label/value rows from the attempt summary table. */
  summary: Array<{ label: string; value: string }>;
  /** Label of the start/continue button (e.g. "Continue your attempt"). Never followed. */
  actionLabel: string | undefined;
  notes: string[];
  /** Link to the quiz page on MIVA (id= only, no session data). */
  openUrl?: string;
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseQuizPage(html: string): QuizStatusReport {
  const $: CheerioAPI = load(html);
  const title = normalize($(requireSelector("activity.quizTitle")).first().text()) || "unknown";
  const info = normalize($(requireSelector("activity.quizInfo")).first().text()) || "unknown";

  const summary: Array<{ label: string; value: string }> = [];
  $(requireSelector("activity.quizSummaryTable"))
    .find("tr")
    .each((_i, row) => {
      const cells = $(row).children("th, td");
      if (cells.length < 2) return;
      summary.push({ label: normalize($(cells[0]).text()), value: normalize($(cells[1]).text()) });
    });

  const buttons = $(requireSelector("activity.quizStartLink"));
  const actionLabel = buttons.length
    ? normalize(buttons.first().text() || buttons.first().attr("value") || "") || undefined
    : undefined;

  const notes: string[] = [];
  if (summary.length === 0) notes.push("No attempt summary shown on this page (no attempts yet).");
  notes.push("Quiz questions are not opened by this tool. Open the quiz in your browser to answer them.");
  return { title, info, summary, actionLabel, notes };
}

export async function getQuizStatus(cmid: number): Promise<QuizStatusReport> {
  if (!Number.isSafeInteger(cmid) || cmid < 1) throw new Error("cmid must be a positive integer.");
  const openUrl = `${lmsOrigin()}/mod/quiz/view.php?id=${cmid}`;
  const page = await readPage(openUrl);
  if (page.status >= 400) throw new Error(`Quiz unavailable (HTTP ${page.status}).`);
  return { ...parseQuizPage(page.text), openUrl };
}

export function formatQuizStatus(report: QuizStatusReport): string {
  const lines = [`Quiz: ${report.title}`, report.info];
  for (const row of report.summary) lines.push(`${row.label}: ${row.value}`);
  if (report.actionLabel) lines.push(`Button on the site: "${report.actionLabel}" (open it in your browser)`);
  for (const note of report.notes) lines.push(note);
  if (report.openUrl) lines.push(`Open on MIVA: ${report.openUrl}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const cmid = Number(process.argv.slice(2).find((arg) => arg !== "--"));
  if (!Number.isSafeInteger(cmid) || cmid < 1) {
    throw new Error("Usage: npm run quiz -- <cmid>");
  }
  const release = await acquireSchoolAccountLock("quiz-status");
  try {
    console.log(formatQuizStatus(await getQuizStatus(cmid)));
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
