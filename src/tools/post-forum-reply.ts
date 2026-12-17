/**
 * M11 forum reply — posts the student's OWN text to a MIVA discussion in the
 * project's two-step write gate (same shape as prepare-ticket/submit-ticket):
 *
 * - prepareForumReply (prepare): READ-ONLY. Walks forum view -> thread ->
 *   reply form, validates the real form fields and returns an exact summary
 *   of what would be posted (thread, subject, message). Nothing is POSTed.
 * - executeForumReply (submit): runs only after the bridge has seen the user
 *   type the literal "yes". It re-reads the reply form FRESH (sesskey,
 *   message[itemid]), serializes exactly what a browser would send, POSTs
 *   once, and then re-reads the thread to confirm the text actually appears.
 *   Success is never claimed from the POST response alone.
 *
 * Form shape is fixture-verified (fixtures/lms/forum-reply-form.html,
 * captured live 2026-12-16 by scripts/m11-capture-forms.ts):
 *   - form action is the RELATIVE "post.php" — resolved against the form
 *     page URL (never against the site root);
 *   - fields: subject, message[text], message[format]=1 (HTML), message[itemid],
 *     reply/parent/discussion/forum/course hiddens, _qf__mod_forum_post_form,
 *     sesskey, submitbutton="Post to forum";
 *   - message[format] is HTML, so the user's text is escaped (& < > ") and
 *     newlines become <br> before it travels — exactly what the Atto editor
 *     would have sent had the student typed it in the browser.
 *
 * The bot never writes the message itself: text comes from the chat box (or
 * the student's own saved forum draft), and the summary shows it verbatim
 * before anything is sent.
 */
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { load, type CheerioAPI } from "cheerio";
import { SessionExpiredError, lmsOrigin, postWithSession, readPage } from "../auth/read.js";
import { getDraft } from "../lib/drafts.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { requireSelector } from "../selectors.js";

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

/** Fields the reply form MUST carry before any POST is allowed. */
export const REQUIRED_REPLY_FIELDS = [
  "subject",
  "message[text]",
  "message[format]",
  "message[itemid]",
  "sesskey",
  "reply",
  "parent",
  "discussion",
  "forum",
  "course",
  "_qf__mod_forum_post_form",
  "submitbutton",
] as const;

// ---------------------------------------------------------------------------
// Reply-form parsing (structure: fixtures/lms/forum-reply-form.html)
// ---------------------------------------------------------------------------

export interface ReplyFormField {
  name: string;
  value: string;
  type: string;
  checked: boolean;
}

export interface ReplyForm {
  /** Absolute action URL (relative "post.php" resolved against pageUrl). */
  action: string;
  fields: ReplyFormField[];
  /** Value of the submit button ("Post to forum"). */
  submitValue: string;
  /** Current message[format] — must be 1 (HTML) for our escaping rule. */
  messageFormat: string;
}

function isButtonType(type: string): boolean {
  return type === "submit" || type === "button" || type === "reset";
}

/** Parse the reply form (read-only). Throws when the page is not a reply form. */
export function parseReplyForm(html: string, pageUrl: string): ReplyForm {
  const $: CheerioAPI = load(html);
  const form = $(requireSelector("activity.forumReplyForm")).first();
  if (form.length === 0) {
    throw new Error("This page has no reply form — the forum may not allow replies. Refusing to guess.");
  }

  const rawAction = form.attr("action");
  const action = new URL(rawAction ?? pageUrl, pageUrl).toString();

  const fields: ReplyFormField[] = [];
  let submitValue = "";
  form.find("input, textarea, select").each((_i, el) => {
    const node = $(el);
    const name = node.attr("name");
    if (!name) return;
    const type = (
      node.attr("type") ??
      (el.tagName === "textarea" ? "textarea" : el.tagName === "select" ? "select" : "text")
    ).toLowerCase();
    if (isButtonType(type)) {
      if (name === "submitbutton") submitValue = node.attr("value") ?? "";
      return;
    }
    let value = node.attr("value") ?? "";
    if (el.tagName === "textarea") value = node.text();
    if (el.tagName === "select") {
      const selected = node.find("option[selected]").first();
      value = (selected.length ? selected : node.find("option").first()).attr("value") ?? "";
    }
    fields.push({ name, value, type, checked: node.attr("checked") !== undefined });
  });

  if (!submitValue) {
    throw new Error("The reply form has no submit button. Refusing to guess its name.");
  }
  const missing = REQUIRED_REPLY_FIELDS.filter(
    (f) => f !== "submitbutton" && !fields.some((c) => c.name === f),
  );
  if (missing.length > 0) {
    throw new Error(
      `The reply form is missing expected field(s): ${missing.join(", ")}. ` +
        "The forum may have changed shape — refusing to guess field names.",
    );
  }
  const messageFormat = fields.find((c) => c.name === "message[format]")?.value ?? "";
  if (messageFormat !== "1") {
    throw new Error(
      `Unexpected message[format]=${messageFormat || "(empty)"} — this tool only posts HTML format 1. Refusing to guess.`,
    );
  }
  return { action, fields, submitValue, messageFormat };
}

/**
 * Browser-faithful body: every named control in document order (unchecked
 * checkboxes never travel), with subject/message overridden by the plan, then
 * the site's own submit button value.
 */
export function serializeReplyForm(
  form: ReplyForm,
  overrides: Record<string, string>,
): string {
  const body = new URLSearchParams();
  for (const f of form.fields) {
    if ((f.type === "radio" || f.type === "checkbox") && !f.checked) continue;
    body.append(f.name, overrides[f.name] ?? f.value);
  }
  body.append("submitbutton", form.submitValue);
  return body.toString();
}

/** Escape the user's text for message[format]=1 (HTML), keeping line breaks. */
export function toHtmlMessage(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\r\n?/g, "\n")
    .replace(/\n/g, "<br>");
}

// ---------------------------------------------------------------------------
// Verification helpers (thread pages are up to 28 MB — raw string work only)
// ---------------------------------------------------------------------------

function compact(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function stripTags(html: string): string {
  return html.replace(/<[^>]*>/g, " ");
}

/** Decode the entities a Moodle page uses, &amp; LAST so &amp;lt; stays literal. */
function unescapeEntities(text: string): string {
  return text
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCharCode(Number(d)))
    .replace(/&amp;/g, "&");
}

/**
 * Does the page's visible text contain the message? Whitespace is compacted
 * on both sides and HTML is stripped, so "line1\nline2" matches the rendered
 * "line1<br>line2" and escaped characters match their decoded form.
 */
export function messageAppearsIn(pageHtml: string, message: string): boolean {
  const needle = compact(message);
  if (!needle) return false;
  const haystack = compact(unescapeEntities(stripTags(pageHtml)));
  return haystack.includes(needle);
}

/** Moodle's own success notice after a forum post redirect (posted=1). */
function successNotice(pageHtml: string): string {
  const $ = load(pageHtml);
  const notice = normalize($(requireSelector("activity.forumNotice")).first().text());
  if (/successfully added|posted/i.test(notice)) return notice;
  return "";
}

/** Rejection reason when post.php re-renders instead of redirecting. */
function rejectionNotice(pageHtml: string): string {
  const $ = load(pageHtml);
  const notice = normalize($(requireSelector("activity.forumNotice")).first().text());
  if (notice) return notice.slice(0, 300);
  const title = normalize($("title").first().text());
  return title || "the form was re-displayed without a readable reason";
}

// ---------------------------------------------------------------------------
// Link discovery (read-only)
// ---------------------------------------------------------------------------

/** First `href` on the page carrying `param`, resolved against pageUrl. */
function firstLinkWith($: CheerioAPI, selector: string, pageUrl: string, param: string): string | null {
  let found: string | null = null;
  $(selector).each((_i, el) => {
    if (found !== null) return false;
    const href = $(el).attr("href") ?? "";
    let u: URL;
    try {
      u = new URL(href, pageUrl);
    } catch {
      return;
    }
    if (!u.searchParams.get(param)) return;
    u.hash = "";
    found = u.toString();
    return false;
  });
  return found;
}

// ---------------------------------------------------------------------------
// Prepare (read-only)
// ---------------------------------------------------------------------------

export interface ForumReplyPlan {
  cmid: number;
  /** The post.php?reply=... link the form was read from (fresh at execute). */
  replyUrl: string;
  /** discuss.php?d=... thread URL, used for verification and for the user. */
  threadUrl: string;
  forumTitle: string;
  threadTitle: string;
  parentPostId: string;
  discussionId: string;
  subject: string;
  /** The student's exact text (raw, as typed). */
  message: string;
  /** What actually travels in message[text] (HTML-escaped, \n -> <br>). */
  messageHtml: string;
}

export interface ForumReplyPrepareResult {
  plan: ForumReplyPlan;
  summary: string;
}

export interface PrepareForumReplyOptions {
  message?: string;
  subject?: string;
}

export async function prepareForumReply(
  cmid: number,
  opts: PrepareForumReplyOptions = {},
): Promise<ForumReplyPrepareResult> {
  if (!Number.isSafeInteger(cmid) || cmid < 1) throw new Error("cmid must be a positive whole number.");

  const typed = (opts.message ?? "").trim();
  const draft = typed ? undefined : getDraft("forum", cmid);
  const message = typed || (draft?.text.trim() ?? "");
  if (!message) {
    throw new Error(
      "No reply text. Type the reply in the chat box, or save one first with /draft forum <cmid> <text>.",
    );
  }

  const origin = lmsOrigin();
  const viewUrl = `${origin}/mod/forum/view.php?id=${cmid}`;
  const view = await readPage(viewUrl, undefined, false, true);
  if (view.status >= 400) throw new Error(`Forum unavailable (HTTP ${view.status}).`);
  const forumTitle = normalize(load(view.text)("h1").first().text()) || `forum ${cmid}`;

  // Single-discussion forums show Reply links right on the view; listing
  // forums link to discuss.php first. Try the view, then open the thread.
  let replyUrl = firstLinkWith(load(view.text), requireSelector("activity.forumReplyLink"), view.url, "reply");
  let threadUrl = "";
  if (!replyUrl) {
    const discussUrl = firstLinkWith(load(view.text), requireSelector("activity.forumDiscussLink"), view.url, "d");
    if (!discussUrl) {
      throw new Error(
        "This forum shows neither a Reply link nor a discussion link — replying may be disabled for students. Nothing was posted.",
      );
    }
    const discuss = await readPage(discussUrl, undefined, false, true);
    if (discuss.status >= 400) throw new Error(`The discussion could not be opened (HTTP ${discuss.status}).`);
    threadUrl = discuss.url;
    replyUrl = firstLinkWith(load(discuss.text), requireSelector("activity.forumReplyLink"), discuss.url, "reply");
    if (!replyUrl) {
      throw new Error("The discussion offers no Reply link for this account. Nothing was posted.");
    }
  }
  if (!threadUrl) {
    // The view itself carried the reply link: derive the thread URL from it.
    const u = new URL(replyUrl);
    const discussionId = u.searchParams.get("discussion");
    threadUrl = discussionId
      ? `${origin}/mod/forum/discuss.php?d=${discussionId}`
      : viewUrl;
  }

  const formPage = await readPage(replyUrl, undefined, false, true);
  if (formPage.status >= 400) throw new Error(`The reply form could not be opened (HTTP ${formPage.status}).`);
  const form = parseReplyForm(formPage.text, formPage.url);

  const parentPostId = form.fields.find((f) => f.name === "reply")?.value ?? "";
  const discussionId = form.fields.find((f) => f.name === "discussion")?.value ?? "";
  const threadTitle = normalize(load(formPage.text)("h1").first().text()) || forumTitle;
  const siteSubject = form.fields.find((f) => f.name === "subject")?.value ?? "";
  const subject = (opts.subject ?? "").trim() || siteSubject;
  if (!subject) throw new Error("The reply form has no subject and none was given. Refusing to guess one.");

  const plan: ForumReplyPlan = {
    cmid,
    replyUrl,
    threadUrl,
    forumTitle,
    threadTitle,
    parentPostId,
    discussionId,
    subject,
    message,
    messageHtml: toHtmlMessage(message),
  };

  const messageLines = message.split("\n").map((line) => `    ${line}`);
  const summary = [
    `Ready to post a reply on MIVA (nothing sent yet):`,
    "",
    `  Forum:    ${forumTitle} (cmid ${cmid})`,
    `  Thread:   ${threadTitle}`,
    `  Replying to post #${parentPostId} (discussion ${discussionId})`,
    `  Subject:  ${subject}`,
    `  Message:`,
    ...messageLines,
    "",
    "Your text is posted as HTML (line breaks kept, special characters escaped).",
    "Type yes to post this reply — anything else cancels.",
  ].join("\n");

  return { plan, summary };
}

// ---------------------------------------------------------------------------
// Submit (runs only after the literal yes)
// ---------------------------------------------------------------------------

export interface ForumReplyResult {
  ok: boolean;
  text: string;
}

export async function executeForumReply(plan: ForumReplyPlan): Promise<ForumReplyResult> {
  const origin = lmsOrigin();
  const reviewUrl = plan.threadUrl || `${origin}/mod/forum/view.php?id=${plan.cmid}`;

  // 1) Fresh form read: sesskey and message[itemid] must be current, and the
  //    post being replied to must still exist.
  let form: ReplyForm;
  let freshHtml: string;
  try {
    const fresh = await readPage(plan.replyUrl, undefined, false, true);
    if (fresh.status >= 400) {
      return { ok: false, text: `The reply form is unavailable (HTTP ${fresh.status}). Nothing was posted.` };
    }
    freshHtml = fresh.text;
    form = parseReplyForm(freshHtml, fresh.url);
  } catch (err) {
    return { ok: false, text: `The reply form could not be read: ${err instanceof Error ? err.message : String(err)} Nothing was posted.` };
  }

  const nowParent = form.fields.find((f) => f.name === "reply")?.value ?? "";
  if (plan.parentPostId && nowParent !== plan.parentPostId) {
    return {
      ok: false,
      text: `The thread changed since prepare (post #${plan.parentPostId} is now #${nowParent || "gone"}). Nothing was posted — prepare again.`,
    };
  }

  // 2) THE ONE POST — exact browser serialization with the approved text.
  const body = serializeReplyForm(form, {
    subject: plan.subject,
    "message[text]": plan.messageHtml,
  });
  let posted;
  try {
    posted = await postWithSession(form.action, body, "application/x-www-form-urlencoded");
  } catch (err) {
    if (err instanceof SessionExpiredError) {
      return { ok: false, text: "SESSION_EXPIRED: the reply was NOT posted. Run npm run login, then prepare again." };
    }
    return { ok: false, text: `The post failed before the site answered: ${err instanceof Error ? err.message : String(err)} Nothing can be confirmed — check the thread on MIVA.` };
  }

  // 3) A successful post redirects OFF post.php; staying on it means the site
  //    rejected the form (it re-renders with the reason in #user-notifications).
  const finalPath = new URL(posted.url, origin).pathname;
  if (finalPath.endsWith("/post.php") || finalPath.endsWith("post.php")) {
    return {
      ok: false,
      text: `The site re-displayed the reply form instead of posting: ${rejectionNotice(posted.text)} Nothing was posted.`,
    };
  }

  // 4) Verify by re-reading: the message must appear in the thread page (the
  //    POST's own redirect target first, then a fresh thread GET).
  if (messageAppearsIn(posted.text, plan.message)) {
    return {
      ok: true,
      text: `Posted and verified: your reply now appears in the thread.\nSubject: ${plan.subject}\nOpen on MIVA: ${reviewUrl}`,
    };
  }
  const notice = successNotice(posted.text);
  if (notice) {
    return {
      ok: true,
      text:
        `Posted: the site confirmed "${notice}" but an exact text match was not found on the page — ` +
        `check it yourself: ${reviewUrl}`,
    };
  }

  let threadHtml = "";
  try {
    const thread = await readPage(reviewUrl, undefined, false, true);
    threadHtml = thread.text;
  } catch {
    // fall through to the uncertain outcome below
  }
  if (threadHtml && messageAppearsIn(threadHtml, plan.message)) {
    return {
      ok: true,
      text: `Posted and verified: your reply now appears in the thread.\nSubject: ${plan.subject}\nOpen on MIVA: ${reviewUrl}`,
    };
  }
  return {
    ok: false,
    text:
      "UNCERTAIN: the site accepted the form (it redirected away from the reply page) but the reply text " +
      `could not be confirmed on the thread. Do NOT assume it posted — inspect: ${reviewUrl}`,
  };
}

// ---------------------------------------------------------------------------
// CLI: prepare by default; `--post` walks the literal-yes gate interactively.
//   npx tsx src/tools/post-forum-reply.ts <cmid> [--subject "..."] [--post]
//   (message comes from stdin line or the saved forum draft)
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((a) => a !== "--");
  const cmid = Number(argv.find((a) => /^\d+$/.test(a)));
  if (!Number.isSafeInteger(cmid) || cmid < 1) {
    throw new Error('Usage: npx tsx src/tools/post-forum-reply.ts <cmid> [--subject "..."] [--post]');
  }
  const subjIdx = argv.indexOf("--subject");
  const subject = subjIdx >= 0 ? argv[subjIdx + 1] ?? "" : "";
  const message = argv.filter((a, i) => i > 0 && a !== "--post" && a !== "--subject" && argv[i - 1] !== "--subject" && !/^\d+$/.test(a)).join(" ");

  const release = await acquireSchoolAccountLock("forum-reply");
  try {
    const { plan, summary } = await prepareForumReply(cmid, { message, subject });
    console.log(summary);
    if (!argv.includes("--post")) {
      console.log("\n(Read-only prepare. Re-run with --post to send after typing yes.)");
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    let answer = "";
    try {
      answer = await rl.question('Type yes to post (anything else cancels): ');
    } finally {
      rl.close();
    }
    if (answer !== "yes") {
      console.log("CANCELLED. Nothing was posted.");
      return;
    }
    const result = await executeForumReply(plan);
    console.log(result.text);
    if (!result.ok) process.exitCode = 1;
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
