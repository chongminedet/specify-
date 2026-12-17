/**
 * M11 form capture — captures the REAL Moodle form HTML that quiz submission
 * and forum posting must build their POSTs from (docs/decisions.md: never
 * invent selectors or field names).
 *
 * GET only, with ONE exception: the site's own continue button on a quiz that
 * already shows exactly "Continue your attempt" — the same resume rule as
 * src/tools/get-quiz-attempt.ts:137. A new attempt is NEVER started here.
 *
 * Captured pages (saved VERBATIM to fixtures/lms/, which is gitignored
 * because the HTML carries live sesskey values; sidecar .meta.txt holds only
 * fetch date + final URL):
 *   forum-view, forum-discuss (when the view lists discussions),
 *   forum-reply-form, forum-new-form,
 *   quiz-view, quiz-attempt, quiz-summary (when an attempt is open).
 *
 * Printed outlines are sanitized: hidden input values are never printed
 * (they carry sesskey/ids); submit-button labels are safe and printed.
 *
 * Usage:
 *   npx tsx scripts/m11-capture-forms.ts
 *   npx tsx scripts/m11-capture-forms.ts forum=23273 quiz=23012
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "cheerio";
import { PROJECT_ROOT, originAndPath } from "../src/lib/config.js";
import { fetchWithSession, lmsOrigin, moodleSesskey, postWithSession } from "../src/auth/read.js";
import { acquireSchoolAccountLock } from "../src/lib/lock.js";
import { parseQuizPage } from "../src/tools/get-quiz-status.js";
import { requireSelector } from "../src/selectors.js";

const fixturesDir = join(PROJECT_ROOT, "fixtures", "lms");

/** Display-safe URL: origin+path only (query values never printed). */
function safeUrl(raw: string): string {
  try {
    return originAndPath(new URL(raw, lmsOrigin()));
  } catch {
    return raw.replace(/\?.*$/, "");
  }
}

/** Query parameter NAMES of a URL, values dropped (sesskey can live there). */
function paramNames(raw: string): string {
  try {
    const u = new URL(raw, lmsOrigin());
    const keys = [...u.searchParams.keys()].filter((k) => !/sesskey|token|key/i.test(k));
    return keys.length ? ` (params: ${keys.join(",")})` : "";
  } catch {
    return "";
  }
}

function save(name: string, html: string, finalUrl: string): void {
  mkdirSync(fixturesDir, { recursive: true });
  writeFileSync(join(fixturesDir, `${name}.html`), html, "utf8");
  writeFileSync(
    join(fixturesDir, `${name}.meta.txt`),
    `fetched: ${new Date().toISOString()}\nfinalUrl: ${finalUrl}\n`,
    "utf8",
  );
  console.log(`saved fixtures/lms/${name}.html (${html.length} bytes)`);
}

/** Sanitized form outline: names/types/labels only, hidden VALUES never printed. */
function outlineForms(name: string, html: string, pageUrl: string): void {
  const $ = load(html);
  console.log(`--- forms in ${name} ---`);
  const forms = $("form");
  if (forms.length === 0) console.log("(no <form> found)");
  forms.each((i, f) => {
    const form = $(f);
    const action = form.attr("action") ?? "(posts to this URL)";
    let actionSafe = action;
    try {
      // Resolve against the PAGE url: a relative action like "post.php" must
      // land on /mod/forum/post.php, not on the site root.
      actionSafe = originAndPath(new URL(action, pageUrl));
    } catch {
      /* keep raw */
    }
    console.log(`form[${i}] action=${actionSafe} method=${(form.attr("method") ?? "get").toUpperCase()}`);
    form.find("input").each((_j, el) => {
      const inp = $(el);
      const n = inp.attr("name");
      if (!n) return;
      const type = inp.attr("type") ?? "text";
      if (type === "submit" || type === "button" || type === "reset") {
        // Button labels ("Next page", "Submit all and finish") are safe.
        console.log(`  input name="${n}" type=${type} value="${(inp.attr("value") ?? "").slice(0, 80)}"`);
      } else {
        console.log(`  input name="${n}" type=${type}`);
      }
    });
    form.find("textarea").each((_j, el) => {
      const n = $(el).attr("name");
      if (n) console.log(`  textarea name="${n}"`);
    });
    form.find("select").each((_j, el) => {
      const n = $(el).attr("name");
      if (n) console.log(`  select name="${n}"`);
    });
    form.find("button").each((_j, el) => {
      const btn = $(el);
      const n = btn.attr("name") ?? "(no name)";
      const label = btn.text().replace(/\s+/g, " ").trim().slice(0, 60);
      console.log(`  button name="${n}" type=${btn.attr("type") ?? "submit"} label="${label}"`);
    });
  });
}

interface PostLinks {
  replyUrl?: string;
  newUrl?: string;
  discussUrl?: string;
}

/** Discover post.php / discuss.php links on a forum page (values kept, never printed). */
function findPostLinks(html: string, pageUrl: string): PostLinks {
  const $ = load(html);
  const out: PostLinks = {};
  $("a[href]").each((_i, el) => {
    const href = $(el).attr("href") ?? "";
    let u: URL;
    try {
      // Base is the PAGE url so relative hrefs ("post.php?forum=1") resolve
      // to /mod/forum/post.php instead of the site root.
      u = new URL(href, pageUrl);
    } catch {
      return;
    }
    if (u.pathname.endsWith("/mod/forum/post.php")) {
      // Real shapes seen 2026-12-16: reply links are post.php?reply=<postid>
      // (this LMS omits discussion=); a new discussion is post.php?forum=<id>.
      const disc = u.searchParams.get("discussion");
      if (u.searchParams.has("reply") || (disc && disc !== "0")) {
        out.replyUrl ??= u.toString();
      } else if (u.searchParams.has("forum") && (!disc || disc === "0")) {
        out.newUrl ??= u.toString();
      }
    } else if (u.pathname.endsWith("/mod/forum/discuss.php")) {
      out.discussUrl ??= u.toString();
    }
  });
  return out;
}

async function captureForum(cmid: number): Promise<{ hasReply: boolean; hasNew: boolean }> {
  const origin = lmsOrigin();
  console.log(`\n=== forum cmid ${cmid} ===`);
  const view = await fetchWithSession(`${origin}/mod/forum/view.php?id=${cmid}`);
  save("forum-view", view.text, view.url);
  outlineForms("forum-view", view.text, view.url);
  let links = findPostLinks(view.text, view.url);

  // "Each person posts one discussion" forums list discussions first — open
  // the first one to find the per-post Reply link (still GET only).
  if (!links.replyUrl && links.discussUrl) {
    console.log(`no reply link on the view; opening ${safeUrl(links.discussUrl)}${paramNames(links.discussUrl)}`);
    const discuss = await fetchWithSession(links.discussUrl);
    save("forum-discuss", discuss.text, discuss.url);
    outlineForms("forum-discuss", discuss.text, discuss.url);
    links = { ...links, ...findPostLinks(discuss.text, discuss.url) };
  }

  if (links.replyUrl) {
    console.log(`reply form: ${safeUrl(links.replyUrl)}${paramNames(links.replyUrl)}`);
    const page = await fetchWithSession(links.replyUrl);
    save("forum-reply-form", page.text, page.url);
    outlineForms("forum-reply-form", page.text, page.url);
  } else {
    console.log("NO reply link found (forum may be reply-disabled).");
  }

  if (links.newUrl) {
    console.log(`new-discussion form: ${safeUrl(links.newUrl)}${paramNames(links.newUrl)}`);
    const page = await fetchWithSession(links.newUrl);
    save("forum-new-form", page.text, page.url);
    outlineForms("forum-new-form", page.text, page.url);
  } else {
    console.log("NO new-discussion link on this forum (likely a single-discussion forum).");
  }
  return { hasReply: !!links.replyUrl, hasNew: !!links.newUrl };
}

/**
 * Forums checked (in order) for an "Add a new discussion" link when the
 * primary forum is single-discussion only. Real cmids from course-links.md:
 * the COS101 weekly forums + announcements first, then MTH101/PHY107 topics.
 * Override with candidates=<id,id,...>.
 */
const DEFAULT_NEW_DISCUSSION_CANDIDATES = [
  24316, 24506, 24672, 24898, 45484, 25006, 14031, 14033,
  23300, 23460, 23700, 23870, // MTH101 discussion topics
  24968, 41175, 25350, 25488, // PHY107 discussion forums
];

/** Search candidate forums (view pages only) for a new-discussion form. */
async function searchNewDiscussion(candidates: number[]): Promise<boolean> {
  for (const cmid of candidates) {
    console.log(`\nsearching cmid ${cmid} for an "Add a new discussion" link ...`);
    const view = await fetchWithSession(`${lmsOrigin()}/mod/forum/view.php?id=${cmid}`);
    const links = findPostLinks(view.text, view.url);
    if (!links.newUrl) {
      console.log(`  cmid ${cmid}: none (not saving this ${view.text.length}-byte page).`);
      continue;
    }
    save(`forum-view-${cmid}`, view.text, view.url);
    console.log(`new-discussion form: ${safeUrl(links.newUrl)}${paramNames(links.newUrl)}`);
    const page = await fetchWithSession(links.newUrl);
    save("forum-new-form", page.text, page.url);
    outlineForms("forum-new-form", page.text, page.url);
    return true;
  }
  console.log("\nNo forum on this account offers a new-discussion form.");
  return false;
}

/** Ungraded practice quizzes first; graded tests appended as resume-only candidates. */
const QUIZ_CANDIDATES = [
  23012, 23187, 23322, 23443, 23717, 43401, 23743, 23750, 45352, 24068, // practice
  22968, 22938, // Pre-Semester Test (graded — resumed only if already open)
];

async function captureQuiz(preferred: number | null): Promise<void> {
  const origin = lmsOrigin();
  const candidates = preferred ? [preferred] : QUIZ_CANDIDATES;
  console.log(`\n=== quiz candidates: ${candidates.join(", ")} ===`);

  let firstViewSaved = false;
  for (const cmid of candidates) {
    const view = await fetchWithSession(`${origin}/mod/quiz/view.php?id=${cmid}`);
    const report = parseQuizPage(view.text);
    console.log(
      `quiz ${cmid} "${report.title}": button=${report.actionLabel ? `"${report.actionLabel}"` : "(none)"}`,
    );
    if (!firstViewSaved) {
      save("quiz-view", view.text, view.url);
      outlineForms("quiz-view", view.text, view.url);
      firstViewSaved = true;
    }

    // Resume ONLY the site's own "Continue your attempt" — never start.
    if (report.actionLabel !== "Continue your attempt") continue;

    const sesskey = moodleSesskey(); // throws with "run npm run login" when missing
    const body = new URLSearchParams({ cmid: String(cmid), sesskey }).toString();
    const res = await postWithSession(
      `${origin}/mod/quiz/startattempt.php`,
      body,
      "application/x-www-form-urlencoded",
    );
    if (!/\/mod\/quiz\/attempt\.php$/.test(new URL(res.url, origin).pathname)) {
      const $ = load(res.text);
      const notice = $(".alert, .error, #notice").first().text().replace(/\s+/g, " ").trim();
      console.log(`quiz ${cmid}: site did not open an attempt — ${notice || safeUrl(res.url)}`);
      continue;
    }
    save("quiz-attempt", res.text, res.url);
    outlineForms("quiz-attempt", res.text, res.url);

    const $ = load(res.text);
    const attemptId = $(requireSelector("activity.attemptId")).first().attr("value");
    if (attemptId) {
      const summary = await fetchWithSession(
        `${origin}/mod/quiz/summary.php?attempt=${attemptId}&cmid=${cmid}`,
      );
      save("quiz-summary", summary.text, summary.url);
      outlineForms("quiz-summary", summary.text, summary.url);
    }
    console.log(`RESUMED quiz ${cmid} (attempt id captured). Stopping the quiz scan.`);
    return;
  }
  console.log(
    "No quiz showed \"Continue your attempt\" — no open attempt found. " +
      "To capture the attempt/summary forms: open an attempt in the browser (or ask to start a practice quiz), then rerun with quiz=<cmid>.",
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const argOf = (k: string): number | null => {
    const hit = args.find((a) => a.startsWith(`${k}=`));
    if (!hit) return null;
    const n = Number(hit.slice(k.length + 1));
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  };
  const forumCmid = argOf("forum") ?? 23273; // Week 1 Discussion Forum (real, from course-links.md)
  const quizCmid = argOf("quiz");
  const onlyArg = args.find((a) => a.startsWith("only="));
  const only = onlyArg ? onlyArg.slice("only=".length) : null;
  const candArg = args.find((a) => a.startsWith("candidates="));
  const candidates = candArg
    ? candArg
        .slice("candidates=".length)
        .split(",")
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isSafeInteger(n) && n > 0)
    : DEFAULT_NEW_DISCUSSION_CANDIDATES;

  const release = await acquireSchoolAccountLock("m11-capture-forms");
  try {
    if (only !== "quiz") {
      if (args.includes("newonly")) {
        await searchNewDiscussion(candidates);
      } else {
        const result = await captureForum(forumCmid);
        if (!result.hasNew) await searchNewDiscussion(candidates);
      }
    }
    if (only !== "forum") {
      await captureQuiz(quizCmid);
    }
  } finally {
    release();
  }
  console.log("\nCapture complete.");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
