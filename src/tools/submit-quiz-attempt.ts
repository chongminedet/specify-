/**
 * M11 quiz submission — sends the student's OWN chat-picked answers to MIVA
 * and finishes the attempt, in the project's two-step write gate:
 *
 * - planQuizSubmit (prepare): READ-ONLY. Walks every page of the open attempt,
 *   maps each question's choices to the site's real input names/values and
 *   returns an exact per-question summary. Nothing is POSTed.
 * - executeQuizSubmit (submit): runs only after the bridge has seen the user
 *   type the literal "yes". Page by page it re-reads each form FRESH (sesskey,
 *   sequencecheck), serializes exactly what a browser would send (hidden
 *   fields verbatim, only checked radios, the site's own "Next page" button),
 *   then posts the summary page's own "Submit all and finish" form. Success is
 *   claimed only after the attempt's status table is re-read and no longer
 *   says "In progress" — never from a POST response alone.
 *
 * Form shapes are fixture-verified (fixtures/lms/quiz-attempt.html and
 * quiz-summary.html, captured 2026-12-16 by scripts/m11-capture-forms.ts):
 *   attempt page  -> POST /mod/quiz/processattempt.php (fields q<id>_<slot>_answer,
 *                    attempt, thispage, nextpage, timeup, sesskey, slots, ...)
 *   summary page  -> POST /mod/quiz/processattempt.php (attempt, finishattempt,
 *                    timeup, slots, cmid, sesskey; the finish button is unnamed)
 *
 * The chat never invents an answer: letters come from the student's picks in
 * the chat box, and a letter that does not exist on the live page aborts the
 * plan instead of being guessed.
 */
import { pathToFileURL } from "node:url";
import { load, type CheerioAPI } from "cheerio";
import { lmsOrigin, postWithSession, readPage } from "../auth/read.js";
import { requireSelector } from "../selectors.js";

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// Attempt-page parsing (structure: fixtures/lms/quiz-attempt.html)
// ---------------------------------------------------------------------------

export interface AttemptFormOption {
  /** Site letter from .answernumber ("a", "b", ...) — same derivation as
   *  get-quiz-attempt.ts so chat-side letters match one to one. */
  letter: string;
  text: string;
  name: string | null;
  value: string | null;
  checked: boolean;
  type: "radio" | "checkbox";
  /** Cheerio element identity — lets serialization pick exact inputs. */
  el: object;
}

export interface AttemptFormQuestion {
  number: string;
  state: string;
  text: string;
  options: AttemptFormOption[];
}

export interface AttemptFormPage {
  attemptId: string;
  /** 1-based page number parsed from <title> "(page N of M)". */
  pageNo: number;
  pageCount: number;
  /** Absolute URL of the form action, resolved against the page URL. */
  action: string;
  /** Every named control of the answers form, in document order. */
  controls: Array<{ name: string; value: string; type: string; checked: boolean; el: object }>;
  questions: AttemptFormQuestion[];
  /** Option input element -> its question number (lets the serializer treat
   *  answer inputs differently from ordinary checkboxes like the flag). */
  optionMeta: Map<object, { qno: string; letter: string }>;
  hasNext: boolean;
  nextValue: string | null;
  /** Upload widgets cannot be answered from the chat box; refuse instead of
   *  silently dropping them. */
  fileInputCount: number;
}

function isSubmitType(type: string): boolean {
  return type === "submit" || type === "button" || type === "reset";
}

/**
 * Parse one attempt page (or the summary page's finish form via
 * parseFinishForm). `pageUrl` is the URL the HTML came from — a relative
 * form action must resolve against IT, not against the site root.
 */
export function parseAttemptForm(html: string, pageUrl: string): AttemptFormPage {
  const $: CheerioAPI = load(html);
  const forms = $(requireSelector("activity.attemptAnswersForm"));
  const form = forms.first();
  if (form.length === 0) {
    throw new Error("This page has no attempt form — it may not be an open attempt page. Refusing to guess.");
  }

  const rawAction = form.attr("action") ?? pageUrl;
  const action = new URL(rawAction, pageUrl).toString();

  const attemptId = $(requireSelector("activity.attemptId")).first().attr("value") ?? "";
  const titleText = normalize($("title").first().text());
  const pageMatch = titleText.match(/\(page (\d+) of (\d+)\)/i);
  if (!attemptId || !pageMatch) {
    throw new Error(
      "Unexpected attempt page shape: attempt id or '(page N of M)' not found. " +
        "The attempt may already be finished — refusing to guess.",
    );
  }

  // Questions first, so option inputs can be recognized during the control pass.
  const questions: AttemptFormQuestion[] = [];
  const optionMeta = new Map<object, { qno: string; letter: string }>();
  $(requireSelector("activity.attemptQuestion")).each((_i, el) => {
    const que = $(el);
    const number = normalize(que.find(requireSelector("activity.attemptQuestionNo")).first().text()) || "?";
    const state = normalize(que.find(requireSelector("activity.attemptQuestionState")).first().text()) || "unknown";
    const text = normalize(que.find(requireSelector("activity.attemptQuestionText")).first().text()) || "unknown";
    const options: AttemptFormOption[] = [];
    que.find(requireSelector("activity.attemptOption")).each((_j, labelEl) => {
      const label = $(labelEl);
      const input = label.parent().find(requireSelector("activity.attemptOptionInput")).first();
      const letter = normalize(label.find(".answernumber").first().text()).replace(/\.$/, "") || "?";
      const type = input.attr("type") === "checkbox" ? "checkbox" : "radio";
      const name = input.attr("name") ?? null;
      const value = input.attr("value") ?? null;
      const option: AttemptFormOption = {
        letter,
        text: normalize(label.find(".flex-fill").first().text()) || "unknown",
        name,
        value,
        checked: input.attr("checked") !== undefined,
        type,
        el: input.get(0) as object,
      };
      if (name !== null) optionMeta.set(option.el, { qno: number, letter });
      options.push(option);
    });
    questions.push({ number, state, text, options });
  });

  // Every named control of the form, in document order (browser-faithful).
  const controls: AttemptFormPage["controls"] = [];
  let fileInputCount = 0;
  let hasNext = false;
  let nextValue: string | null = null;
  form.find("input, textarea, select").each((_i, el) => {
    const node = $(el);
    const name = node.attr("name");
    const type = (node.attr("type") ?? (el.tagName === "textarea" ? "textarea" : el.tagName === "select" ? "select" : "text")).toLowerCase();
    if (type === "file") fileInputCount += 1;
    if (!name) return; // nameless controls are never submitted by a browser
    if (isSubmitType(type)) {
      if (name === "next") {
        hasNext = true;
        nextValue = node.attr("value") ?? "Next page";
      }
      return; // buttons are added explicitly by the serializer
    }
    let value = node.attr("value") ?? "";
    if (el.tagName === "textarea") value = node.text();
    if (el.tagName === "select") {
      const selected = node.find("option[selected]").first();
      value = (selected.length ? selected : node.find("option").first()).attr("value") ?? "";
    }
    controls.push({ name, value, type, checked: node.attr("checked") !== undefined, el: el as object });
  });

  return {
    attemptId,
    pageNo: Number(pageMatch[1]),
    pageCount: Number(pageMatch[2]),
    action,
    controls,
    questions,
    optionMeta,
    hasNext,
    nextValue,
    fileInputCount,
  };
}

/**
 * Browser-faithful body for one attempt page:
 *  - hidden/text/select/textarea controls verbatim, in document order;
 *  - option inputs: the student's chat pick for answered questions, the
 *    site's checked state for everything else (only checked inputs travel);
 *  - radio groups send exactly ONE value per name: a chat pick suppresses
 *    the site's checked "clear choice" placeholder (-1) that would otherwise
 *    be read last by PHP and erase the pick;
 *  - ordinary checkboxes (e.g. the question flag) only when checked;
 *  - the site's own "next" submit button when the page offers one.
 * `answers` maps question NUMBER -> chosen letters (lowercase, as the chat
 * box stores them).
 */
export function buildAttemptPageBody(
  page: AttemptFormPage,
  answers: Record<string, string[]>,
  withNext: boolean,
): string {
  if (page.fileInputCount > 0) {
    throw new Error(
      `This attempt page has ${page.fileInputCount} file-upload field(s); the chat box cannot answer those. ` +
        "Finish this attempt on MIVA instead of submitting a partial page.",
    );
  }
  const answered = new Set(Object.keys(answers));
  const chosen = new Set<object>();
  for (const q of page.questions) {
    const letters = answers[q.number];
    if (!letters) continue;
    for (const option of q.options) {
      if (letters.includes(option.letter)) chosen.add(option.el);
    }
  }

  // Radio groups: a browser submits exactly ONE value per input name — the
  // checked radio. Moodle's "clear choice" placeholder (value -1, checked
  // while the question is unanswered) shares the group's name but carries no
  // answer label, so it is not in optionMeta. When the student picked an
  // option only THEIR radio may travel: PHP keeps the LAST value of a
  // repeated key, and the placeholder riding along would erase the pick.
  const pickedRadioNames = new Set<string>();
  for (const c of page.controls) {
    if (c.type === "radio" && page.optionMeta.has(c.el) && chosen.has(c.el)) {
      pickedRadioNames.add(c.name);
    }
  }

  const body = new URLSearchParams();
  for (const c of page.controls) {
    const meta = page.optionMeta.get(c.el);
    if (meta) {
      if (answered.has(meta.qno)) {
        // The student answered this question in the chat: only their picks
        // travel, so a previously checked radio on the site is replaced.
        if (chosen.has(c.el)) body.append(c.name, c.value);
      } else if (c.checked) {
        body.append(c.name, c.value); // untouched question: keep the site state
      }
      continue;
    }
    if (c.type === "radio") {
      if (pickedRadioNames.has(c.name)) continue; // this group was answered above
      if (!c.checked) continue;
      body.append(c.name, c.value); // e.g. the -1 placeholder while unanswered
      continue;
    }
    if (c.type === "checkbox" && !c.checked) continue;
    body.append(c.name, c.value);
  }
  if (withNext && page.hasNext && page.nextValue !== null) {
    body.append("next", page.nextValue);
  }
  return body.toString();
}

// ---------------------------------------------------------------------------
// Summary page finish form (structure: fixtures/lms/quiz-summary.html)
// ---------------------------------------------------------------------------

export interface FinishForm {
  action: string;
  body: string;
}

/** Parse the summary page's "Submit all and finish" form (read-only). */
export function parseFinishForm(html: string, pageUrl: string): FinishForm {
  const $: CheerioAPI = load(html);
  const finish = $(requireSelector("activity.attemptFinishInput"));
  if (finish.length === 0) {
    throw new Error(
      "This page has no 'Submit all and finish' form (the attempt may already be submitted). Refusing to guess.",
    );
  }
  const form = finish.closest("form");
  if (form.length === 0) throw new Error("The finish input is not inside a form. Refusing to guess.");

  const rawAction = form.attr("action") ?? pageUrl;
  const action = new URL(rawAction, pageUrl).toString();

  const body = new URLSearchParams();
  form.find("input, textarea, select").each((_i, el) => {
    const node = $(el);
    const name = node.attr("name");
    if (!name) return;
    const type = (node.attr("type") ?? el.tagName).toLowerCase();
    if (isSubmitType(type)) return; // the finish button is unnamed; nothing to add
    if ((type === "checkbox" || type === "radio") && node.attr("checked") === undefined) return;
    body.append(name, node.attr("value") ?? "");
  });
  if (!body.has("finishattempt")) {
    body.set("finishattempt", finish.first().attr("value") ?? "1");
  }
  return { action, body: body.toString() };
}

// ---------------------------------------------------------------------------
// Prepare (read-only)
// ---------------------------------------------------------------------------

export interface QuizSubmitPlan {
  cmid: number;
  attemptId: string;
  title: string;
  pageCount: number;
  answers: Record<string, string[]>;
}

export interface QuizPlanResult {
  plan: QuizSubmitPlan;
  summary: string;
}

function attemptPageUrl(cmid: number, attemptId: string, page: number): string {
  return `${lmsOrigin()}/mod/quiz/attempt.php?attempt=${attemptId}&cmid=${cmid}&page=${page}`;
}

/**
 * Read-only walk of every attempt page. Validates that every chat pick maps
 * to a real input on the live page — a stale or unknown letter aborts with a
 * clear message instead of being guessed.
 */
export async function planQuizSubmit(
  cmid: number,
  attemptId: string,
  answers: Record<string, string[]>,
): Promise<QuizPlanResult> {
  if (!Number.isSafeInteger(cmid) || cmid < 1) throw new Error("cmid must be a positive whole number.");
  if (!/^\d+$/.test(attemptId)) throw new Error("attempt id must be digits.");
  for (const [qno, letters] of Object.entries(answers)) {
    if (!Array.isArray(letters) || letters.some((l) => typeof l !== "string")) {
      throw new Error(`Answers for question ${qno} are malformed. Refusing to guess.`);
    }
  }

  const seen = new Set<string>();
  const rows: string[] = [];
  let title = "Quiz";
  let pageCount = 1;

  for (let p = 0; p < 100; p++) {
    const url = attemptPageUrl(cmid, attemptId, p);
    const res = await readPage(url, undefined, false, true);
    if (res.status >= 400) throw new Error(`Attempt page ${p + 1} unavailable (HTTP ${res.status}).`);
    const page = parseAttemptForm(res.text, res.url);
    if (p === 0) title = pageTitle(res.text);
    pageCount = page.pageCount;
    if (page.attemptId !== attemptId) {
      throw new Error("The site opened a different attempt than the one requested. Refusing to guess.");
    }
    if (page.fileInputCount > 0) {
      throw new Error(
        `Page ${page.pageNo} has a file-upload question; submit this attempt on MIVA instead.`,
      );
    }

    for (const q of page.questions) {
      seen.add(q.number);
      const picked = answers[q.number];
      if (picked && picked.length > 0) {
        for (const letter of picked) {
          if (!q.options.some((o) => o.letter === letter)) {
            throw new Error(
              `Question ${q.number}: choice "${letter}" does not exist on the live page ` +
                `(site offers: ${q.options.map((o) => o.letter).join(", ") || "none"}). Refusing to guess.`,
            );
          }
        }
        const chosenTexts = q.options
          .filter((o) => picked.includes(o.letter))
          .map((o) => `${o.letter}) ${o.text.slice(0, 60)}`);
        rows.push(`Q${q.number} (page ${page.pageNo}) -> ${picked.join(",")}: ${chosenTexts.join(" | ")}`);
      } else if (q.options.some((o) => o.checked)) {
        rows.push(`Q${q.number} (page ${page.pageNo}) -> already answered on the site (kept as is)`);
      } else if (q.options.length === 0) {
        rows.push(`Q${q.number} (page ${page.pageNo}) -> no choices shown (left as is; answer on MIVA if needed)`);
      } else {
        rows.push(`Q${q.number} (page ${page.pageNo}) -> UNANSWERED (will be submitted blank)`);
      }
    }

    if (page.pageNo >= page.pageCount) break;
    if (p >= 99) throw new Error("Attempt has more than 100 pages; refusing to walk it.");
  }

  const stale = Object.keys(answers).filter((qno) => !seen.has(qno));
  if (stale.length > 0) {
    throw new Error(
      `Answer(s) recorded for question(s) ${stale.join(", ")} which are not part of this attempt. Refusing to guess.`,
    );
  }

  const pickedCount = Object.values(answers).filter((a) => a.length > 0).length;
  const summary = [
    `Ready to submit "${title}" (attempt ${attemptId}, ${pageCount} page(s), ${pickedCount} question(s) picked in this chat):`,
    "",
    ...rows.map((r) => `  ${r}`),
    "",
    "Nothing has been sent yet. Type yes to submit and finish the attempt on MIVA — anything else cancels.",
  ].join("\n");

  return {
    plan: { cmid, attemptId, title, pageCount, answers },
    summary,
  };
}

function pageTitle(html: string): string {
  const $ = load(html);
  return (
    normalize($("title").first().text()).replace(/\s*\(page \d+ of \d+\)\s*\|\s*Miva\s*$/i, "").trim() || "Quiz"
  );
}

// ---------------------------------------------------------------------------
// Submit (runs only after the literal yes)
// ---------------------------------------------------------------------------

export interface QuizSubmitResult {
  ok: boolean;
  text: string;
}

export async function executeQuizSubmit(plan: QuizSubmitPlan): Promise<QuizSubmitResult> {
  const origin = lmsOrigin();
  let current = { html: "", url: attemptPageUrl(plan.cmid, plan.attemptId, 0) };

  // 1) Fresh GET of page 1, then follow the site's own "Next page" button
  //    across the attempt until the summary page arrives.
  let res = await readPage(current.url, undefined, false, true);
  if (res.status >= 400) {
    return { ok: false, text: `Could not open the attempt (HTTP ${res.status}). Nothing was submitted.` };
  }
  current = { html: res.text, url: res.url };

  const visited = new Set<number>();
  for (let step = 0; step < plan.pageCount + 5; step++) {
    if (hasFinish(current.html)) break; // reached the summary page

    let page: AttemptFormPage;
    try {
      page = parseAttemptForm(current.html, current.url);
    } catch (err) {
      return {
        ok: false,
        text:
          `Stopped on the way to the summary: ${err instanceof Error ? err.message : String(err)} ` +
          "Answers saved on earlier pages remain saved; finish on MIVA: " +
          `${origin}/mod/quiz/attempt.php?attempt=${plan.attemptId}&cmid=${plan.cmid}`,
      };
    }
    if (visited.has(page.pageNo)) {
      return {
        ok: false,
        text:
          `The site kept returning page ${page.pageNo}; stopped to avoid a loop. ` +
          `Check the attempt on MIVA: ${origin}/mod/quiz/attempt.php?attempt=${plan.attemptId}&cmid=${plan.cmid}`,
      };
    }
    visited.add(page.pageNo);

    let body: string;
    try {
      body = buildAttemptPageBody(page, plan.answers, page.hasNext);
    } catch (err) {
      return { ok: false, text: `Stopped before page ${page.pageNo}: ${err instanceof Error ? err.message : String(err)}` };
    }

    const post = await postWithSession(page.action, body, "application/x-www-form-urlencoded");
    if (post.status >= 400) {
      return {
        ok: false,
        text: `Saving page ${page.pageNo} failed (HTTP ${post.status}). Earlier pages are saved; finish on MIVA.`,
      };
    }
    current = { html: post.text, url: post.url };
    if (!page.hasNext) break; // last page: answers saved, no "Next page" offered
  }

  // 2) Final step: the summary page's own "Submit all and finish" form.
  if (!hasFinish(current.html)) {
    // Walk ended without the summary — fetch it directly (read-only) and try.
    const summaryUrl = `${origin}/mod/quiz/summary.php?attempt=${plan.attemptId}&cmid=${plan.cmid}`;
    const s = await readPage(summaryUrl, undefined, false, true);
    if (s.status >= 400) {
      return { ok: false, text: `Answers were saved, but the summary page is unavailable (HTTP ${s.status}). Finish on MIVA.` };
    }
    current = { html: s.text, url: s.url };
    if (!hasFinish(current.html)) {
      return {
        ok: false,
        text:
          "Answers were saved page by page, but the site no longer offers 'Submit all and finish' " +
          `(already submitted, or the attempt expired). Check: ${origin}/mod/quiz/attempt.php?attempt=${plan.attemptId}&cmid=${plan.cmid}`,
      };
    }
  }

  let finish: FinishForm;
  try {
    finish = parseFinishForm(current.html, current.url);
  } catch (err) {
    return { ok: false, text: `Answers were saved, but the finish form could not be read: ${err instanceof Error ? err.message : String(err)}` };
  }

  const done = await postWithSession(finish.action, finish.body, "application/x-www-form-urlencoded");
  if (done.status >= 400) {
    return { ok: false, text: `The final submit failed (HTTP ${done.status}). Check the attempt on MIVA.` };
  }

  // 3) Verify from the status table — never from the POST response alone.
  const verdict = verifyFinished(done.text);
  const reviewUrl = `${origin}/mod/quiz/attempt.php?attempt=${plan.attemptId}&cmid=${plan.cmid}`;
  if (verdict === "submitted") {
    return {
      ok: true,
      text: `Submitted. The site now reports the attempt as finished.\nReview: ${reviewUrl}`,
    };
  }
  if (verdict === "in-progress") {
    return {
      ok: false,
      text:
        "The finish form was posted, but the site still shows the attempt In progress — " +
        `nothing can be confirmed. Open it on MIVA: ${reviewUrl}`,
    };
  }
  return {
    ok: false,
    text:
      "The finish form was posted, but the status could not be verified from the response. " +
      `Check the attempt on MIVA: ${reviewUrl}`,
  };
}

function hasFinish(html: string): boolean {
  return load(html)(requireSelector("activity.attemptFinishInput")).length > 0;
}

/** Read the attempt's status table: "submitted" | "in-progress" | "unknown". */
function verifyFinished(html: string): "submitted" | "in-progress" | "unknown" {
  const $ = load(html);
  let status = "";
  $(requireSelector("activity.quizSummaryTable"))
    .find("tr")
    .each((_i, row) => {
      const cells = $(row).children("th, td");
      if (cells.length < 2) return;
      if (/status/i.test(normalize($(cells[0]).text()))) status = normalize($(cells[1]).text());
    });
  const haystack = status || normalize($.root().text()).slice(0, 200000);
  if (/in\s*progress/i.test(haystack)) return "in-progress";
  if (status && /submit|finish|complet|grad/i.test(status)) return "submitted";
  if (!status && /submit|finish|complet/i.test(haystack)) return "submitted";
  return "unknown";
}

// ---------------------------------------------------------------------------
// CLI (read-only plan): npm run quiz-plan -- <cmid> <attemptId> [a,b c]
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const cmid = Number(argv[0]);
  const attemptId = argv[1] ?? "";
  const answers: Record<string, string[]> = {};
  for (const pair of argv.slice(2)) {
    const [qno, letters] = pair.split(":");
    if (qno && letters) answers[qno] = letters.split(",");
  }
  const { summary } = await planQuizSubmit(cmid, attemptId, answers);
  console.log(summary);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
