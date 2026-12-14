/**
 * M9 quiz attempt reader — shows an OPEN attempt's questions in chat.
 *
 * - continueQuizAttempt: the site's own "Continue your attempt" action
 *   (POST cmid + sesskey to startattempt.php, which only resumes). Refuses
 *   unless the quiz page shows exactly that label, so it can never start a
 *   new attempt.
 * - readAttemptPage: a plain GET of attempt.php for one page. Nothing is
 *   answered, saved, or submitted. "Next page" and "Finish attempt" buttons on
 *   the site are never pressed.
 *
 * Uses the saved session: no browser is opened.
 */
import { load, type CheerioAPI } from "cheerio";
import { lmsOrigin, moodleSesskey, postWithSession, readPage } from "../auth/read.js";
import { requireSelector } from "../selectors.js";

export const CONTINUE_LABEL = "Continue your attempt";

export interface AttemptOption {
  letter: string;
  text: string;
  selected: boolean;
  /** Input type on the site: "radio" = pick one, "checkbox" = pick any. */
  type: "radio" | "checkbox";
}

export interface AttemptQuestion {
  number: string;
  state: string;
  text: string;
  options: AttemptOption[];
}

/**
 * One row of the site's own question-navigation block. It is the only
 * server-side source that lists EVERY question of the attempt (not just the
 * ones on the current page) together with its saved state and page number.
 */
export interface AttemptNavEntry {
  /** Question number as the site prints it ("1", "2", ...). */
  number: string;
  /** Site state, e.g. "Not yet answered" / "Answered". */
  state: string;
  /** 0-based page index from data-quiz-page. */
  page: number;
}

export interface AttemptPage {
  attemptId: string;
  /** 1-based, as shown in the page title ("page 1 of 10"). */
  pageNo: number;
  pageCount: number;
  questions: AttemptQuestion[];
  /** Quiz title from the attempt page <title>, e.g. "Pre-Semester Test". */
  title: string;
  /** Every question in the attempt with its saved state and page. */
  nav: AttemptNavEntry[];
  /**
   * Raw text of the site's countdown ("#quiz-time-left"). Empty when the quiz
   * is untimed or the page carries no value — never invent a duration.
   */
  timeLeftText: string;
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseAttemptPage(html: string): AttemptPage {
  const $: CheerioAPI = load(html);
  const attemptId = $(requireSelector("activity.attemptId")).first().attr("value") ?? "";
  const pageMatch = normalize($("title").first().text()).match(/\(page (\d+) of (\d+)\)/i);
  if (!attemptId || !pageMatch) {
    throw new Error("Unexpected attempt page shape: attempt id or page number not found. Refusing to guess.");
  }

  const questions: AttemptQuestion[] = [];
  $(requireSelector("activity.attemptQuestion")).each((_i, el) => {
    const que = $(el);
    const options: AttemptOption[] = [];
    que.find(requireSelector("activity.attemptOption")).each((_j, label) => {
      const labelEl = $(label);
      const input = labelEl.parent().find(requireSelector("activity.attemptOptionInput")).first();
      options.push({
        letter: normalize(labelEl.find(".answernumber").first().text()).replace(/\.$/, "") || "?",
        text: normalize(labelEl.find(".flex-fill").first().text()) || "unknown",
        selected: input.attr("checked") !== undefined,
        type: input.attr("type") === "checkbox" ? "checkbox" : "radio",
      });
    });
    questions.push({
      number: normalize(que.find(requireSelector("activity.attemptQuestionNo")).first().text()) || "?",
      state: normalize(que.find(requireSelector("activity.attemptQuestionState")).first().text()) || "unknown",
      text: normalize(que.find(requireSelector("activity.attemptQuestionText")).first().text()) || "unknown",
      options,
    });
  });

  // Full question list + saved state, from the site's own navigation block.
  const nav: AttemptNavEntry[] = [];
  $(requireSelector("activity.attemptNavButton")).each((_i, el) => {
    const a = $(el);
    const title = normalize(a.attr("title") ?? "");
    const m = title.match(/^Question\s+(\S+)\s+-\s+(.*)$/);
    const page = Number.parseInt(a.attr("data-quiz-page") ?? "", 10);
    if (!m || !Number.isFinite(page)) return;
    nav.push({ number: m[1], state: m[2], page });
  });
  nav.sort((x, y) => x.page - y.page);

  const rawTitle = normalize($("title").first().text());
  const title = rawTitle.replace(/\s*\(page \d+ of \d+\)\s*\|\s*Miva\s*$/i, "").trim() || "Quiz";

  return {
    attemptId,
    pageNo: Number(pageMatch[1]),
    pageCount: Number(pageMatch[2]),
    questions,
    title,
    nav,
    timeLeftText: normalize($(requireSelector("activity.attemptTimerText")).first().text()),
  };
}

/**
 * Open the attempt through the site's OWN start/continue form
 * (POST cmid + sesskey to startattempt.php).
 *
 * With `allowStart: false` (the M9 read-only default) it refuses unless the
 * page shows exactly "Continue your attempt", so it can only ever resume.
 * With `allowStart: true` it posts whatever start/continue button the quiz
 * page actually offers — Moodle decides whether that resumes, starts a new
 * attempt or refuses (limit reached), and a non-attempt landing page is
 * reported as an error instead of being guessed at.
 */
export async function openQuizAttempt(cmid: number, allowStart = false): Promise<AttemptPage> {
  if (!Number.isSafeInteger(cmid) || cmid < 1) throw new Error("cmid must be a positive whole number.");
  const origin = lmsOrigin();
  const view = await readPage(`${origin}/mod/quiz/view.php?id=${cmid}`, undefined, false, true);
  if (view.status >= 400) throw new Error(`Quiz unavailable (HTTP ${view.status}).`);

  const $ = load(view.text);
  const form = $(requireSelector("activity.quizStartLink")).first();
  const text = normalize(form.text() || form.attr("value") || "");
  if (!allowStart && text !== CONTINUE_LABEL) {
    throw new Error(
      `Refusing: the site shows "${text || "no button"}", not "${CONTINUE_LABEL}". ` +
        "This tool only resumes an open attempt; start new attempts on MIVA.",
    );
  }
  if (allowStart && !text) {
    throw new Error('The quiz page shows no start or continue button; refusing to guess one.');
  }

  const sesskey = moodleSesskey();
  const body = new URLSearchParams({ cmid: String(cmid), sesskey }).toString();
  const res = await postWithSession(`${origin}/mod/quiz/startattempt.php`, body, "application/x-www-form-urlencoded");
  if (res.status >= 400) throw new Error(`Could not open the attempt (HTTP ${res.status}).`);
  if (!/\/mod\/quiz\/attempt\.php$/.test(new URL(res.url, origin).pathname)) {
    const $2 = load(res.text);
    const notice = normalize($2(".alert, .error, #notice").first().text());
    throw new Error(
      notice
        ? `The site did not open an attempt: ${notice}`
        : "The site did not land on an attempt page; refusing to guess.",
    );
  }
  return parseAttemptPage(res.text);
}

/** Resume the open attempt (only if the site offers "Continue your attempt"). */
export async function continueQuizAttempt(cmid: number): Promise<AttemptPage> {
  return await openQuizAttempt(cmid, false);
}

/** Read one page of an open attempt with a plain GET. Changes nothing on the site. */
export async function readAttemptPage(cmid: number, attemptId: string, page: number): Promise<AttemptPage> {
  if (!Number.isSafeInteger(cmid) || cmid < 1) throw new Error("cmid must be a positive whole number.");
  if (!/^\d+$/.test(attemptId)) throw new Error("attempt id must be digits.");
  if (!Number.isSafeInteger(page) || page < 0) throw new Error("page must be a whole number from 0.");
  const url = `${lmsOrigin()}/mod/quiz/attempt.php?attempt=${attemptId}&cmid=${cmid}&page=${page}`;
  const res = await readPage(url);
  if (res.status >= 400) throw new Error(`Attempt page unavailable (HTTP ${res.status}).`);
  return parseAttemptPage(res.text);
}

export function formatAttemptPage(page: AttemptPage): string {
  const lines = [`Page ${page.pageNo} of ${page.pageCount}`];
  for (const q of page.questions) {
    lines.push("", `Question ${q.number} (${q.state})`, q.text);
    for (const o of q.options) {
      lines.push(`  ${o.selected ? "[x]" : "[ ]"} ${o.letter}. ${o.text}`);
    }
  }
  lines.push("", "Read-only view: answer and submit on the MIVA site.");
  return lines.join("\n");
}

/**
 * Turn the site's own remaining-time text into whole seconds.
 * Accepts the two shapes Moodle prints: "1:23:45" / "23:45" and the word form
 * "1 hour 23 minutes 4 seconds". Returns null for anything else — including an
 * empty string — so an untimed attempt reports "no timer" instead of guessing.
 */
export function parseTimeLeftSeconds(text: string): number | null {
  const value = normalize(text);
  if (!value) return null;

  const clock = value.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (clock) {
    const hours = clock[1] ? Number(clock[1]) : 0;
    return hours * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  }

  const units: Record<string, number> = { day: 86400, hour: 3600, minute: 60, second: 1 };
  let total = 0;
  let matched = false;
  const word = /(\d+)\s*(days?|hours?|minutes?|seconds?|mins?|secs?)/gi;
  for (const m of value.matchAll(word)) {
    const unit = m[2].toLowerCase().replace(/s$/, "").replace("min", "minute").replace("sec", "second");
    const seconds = units[unit];
    if (seconds === undefined) continue;
    total += Number(m[1]) * seconds;
    matched = true;
  }
  return matched ? total : null;
}
