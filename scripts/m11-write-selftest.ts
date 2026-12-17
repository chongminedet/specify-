/**
 * M11 write-form self-test: parses the forms CAPTURED live on 2026-12-16
 * (fixtures/lms/*.html, gitignored — they carry sesskey values, so only
 * structure and boolean results are ever printed, never field VALUES that
 * hold a secret) and asserts the exact field names, serialization rules and
 * verification helpers that submit-quiz-attempt.ts and post-forum-reply.ts
 * POST with.
 *
 * Pure local parsing: no school HTTP, no lock, nothing posted.
 *
 * Usage:
 *   npm run m11:selftest
 * If the fixtures are missing, run first:
 *   npx tsx scripts/m11-capture-forms.ts
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../src/lib/config.js";
import {
  parseReplyForm,
  REQUIRED_REPLY_FIELDS,
  serializeReplyForm,
  toHtmlMessage,
  messageAppearsIn,
} from "../src/tools/post-forum-reply.js";
import {
  parseAttemptForm,
  parseFinishForm,
  buildAttemptPageBody,
} from "../src/tools/submit-quiz-attempt.js";

const FIXTURES = join(PROJECT_ROOT, "fixtures", "lms");
let failures = 0;

function check(name: string, cond: boolean, detail = ""): void {
  if (cond) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function fixture(name: string): { html: string; url: string } {
  const htmlPath = join(FIXTURES, `${name}.html`);
  const metaPath = join(FIXTURES, `${name}.meta.txt`);
  if (!existsSync(htmlPath) || !existsSync(metaPath)) {
    console.error(
      `Missing fixtures/lms/${name}.html — run: npx tsx scripts/m11-capture-forms.ts`,
    );
    process.exit(1);
  }
  const html = readFileSync(htmlPath, "utf8");
  const meta = readFileSync(metaPath, "utf8");
  const url = /finalUrl:\s*(\S+)/.exec(meta)?.[1] ?? "";
  if (!url) {
    console.error(`fixtures/lms/${name}.meta.txt has no finalUrl line.`);
    process.exit(1);
  }
  return { html, url };
}

// ---------------------------------------------------------------------------
console.log("1. forum reply form (fixtures/lms/forum-reply-form.html)");
// ---------------------------------------------------------------------------
const reply = fixture("forum-reply-form");
const replyForm = parseReplyForm(reply.html, reply.url);
check(
  "action resolves to the site's post.php (relative action + page URL)",
  replyForm.action === "https://lms.miva.university/mod/forum/post.php",
  replyForm.action,
);
check("submit button value is 'Post to forum'", replyForm.submitValue === "Post to forum");
check("message[format] is 1 (HTML)", replyForm.messageFormat === "1");
const replyNames = new Set(replyForm.fields.map((f) => f.name));
for (const field of REQUIRED_REPLY_FIELDS) {
  if (field === "submitbutton") continue;
  check(`form carries required field ${field}`, replyNames.has(field));
}
check(
  "reply target is the captured post id 56548",
  replyForm.fields.find((f) => f.name === "reply")?.value === "56548",
);
check(
  "discussion id is digits",
  /^\d+$/.test(replyForm.fields.find((f) => f.name === "discussion")?.value ?? ""),
);

// Serialization: the approved overrides travel, site state is kept as a
// browser would send it (checked boxes stay, unchecked never travel).
const sentBody = serializeReplyForm(replyForm, {
  subject: "Re: selftest",
  "message[text]": toHtmlMessage("line1 & <tag>\nline2"),
});
const sent = new URLSearchParams(sentBody);
check("subject override travels", sent.get("subject") === "Re: selftest");
check(
  "message is escaped HTML with <br> for newlines",
  sent.get("message[text]") === "line1 &amp; &lt;tag&gt;<br>line2",
);
check("message[format] untouched (1)", sent.get("message[format]") === "1");
check("submitbutton travels", sent.get("submitbutton") === "Post to forum");
check("sesskey travels (from the fresh form)", !!sent.get("sesskey"));
check(
  "reply/parent/discussion hiddens kept",
  sent.get("reply") === "56548" && sent.get("parent") === "56548" && /^\d+$/.test(sent.get("discussion") ?? ""),
);
check(
  "checked discussionsubscribe keeps the site's state",
  sent.get("discussionsubscribe") === "1",
);
check(
  "message[itemid] travels (editor state)",
  !!sent.get("message[itemid]"),
);
check("_qf__mod_forum_post_form travels", sent.get("_qf__mod_forum_post_form") === "1");

// ---------------------------------------------------------------------------
console.log("2. text escaping + thread verification helpers");
// ---------------------------------------------------------------------------
check("escapes & < > \"", toHtmlMessage('a & b < c > "d"') === "a &amp; b &lt; c &gt; &quot;d&quot;");
check("CRLF and LF both become <br>", toHtmlMessage("x\r\ny\nz") === "x<br>y<br>z");
check(
  "multiline message matches the rendered <br> form",
  messageAppearsIn("<div><p>Hello<br>world</p></div>", "Hello\nworld"),
);
check(
  "escaped characters match their decoded page text",
  messageAppearsIn("<p>Tom &amp; Jerry said &quot;hi&quot;</p>", 'Tom & Jerry said "hi"'),
);
check("whitespace differences do not break the match", messageAppearsIn("<p>a   b</p>", "a b"));
check(
  "absent text is NOT reported as present",
  !messageAppearsIn("<p>something entirely different</p>", "my own reply words"),
);
check("empty message never matches", !messageAppearsIn("<p>anything</p>", "   "));

// ---------------------------------------------------------------------------
console.log("3. quiz attempt page + browser-faithful serializer");
// ---------------------------------------------------------------------------
const attempt = fixture("quiz-attempt");
const page = parseAttemptForm(attempt.html, attempt.url);
check("attempt id parsed (6050507)", page.attemptId === "6050507");
check("position is page 2 of 10", page.pageNo === 2 && page.pageCount === 10, `${page.pageNo}/${page.pageCount}`);
check(
  "posts to processattempt.php (action kept with its query)",
  page.action.startsWith("https://lms.miva.university/mod/quiz/processattempt.php"),
  page.action,
);
check("site's own Next page button found", page.hasNext && page.nextValue === "Next page");
check("no file-upload field on this page", page.fileInputCount === 0);
const controlNames = new Set(page.controls.map((c) => c.name));
for (const field of ["attempt", "thispage", "nextpage", "timeup", "sesskey", "slots"]) {
  check(`control ${field} travels verbatim`, controlNames.has(field));
}
check("one question on this captured page", page.questions.length === 1, String(page.questions.length));
const q = page.questions[0];
check("question number is the chat's numeric key", /^\d+$/.test(q.number), q.number);
check(
  "option letters are single lowercase (chat key format)",
  q.options.length >= 2 && q.options.every((o) => /^[a-z]$/.test(o.letter)),
);
check(
  "option letters are unique",
  new Set(q.options.map((o) => o.letter)).size === q.options.length,
);
check(
  "option input names follow the site's q<id>:<slot>_answer pattern",
  q.options.every((o) => /^q\d+:\d+_answer$/.test(o.name ?? "")),
);
check(
  "option values are present",
  q.options.every((o) => (o.value ?? "") !== ""),
);

// Picking the second letter must send exactly that one answer value.
const picked = q.options[1];
const withPick = buildAttemptPageBody(page, { [q.number]: [picked.letter] }, true);
const pickParams = new URLSearchParams(withPick);
check(
  "exactly one answer input travels when one letter is picked",
  (withPick.match(/_answer=/g) ?? []).length === 1,
);
check(
  "the picked letter maps to the picked site value",
  pickParams.getAll(picked.name ?? "").includes(picked.value ?? ""),
);
check(
  "the -1 clear-choice placeholder is suppressed by a pick (PHP keeps the last value)",
  pickParams.getAll(picked.name ?? "").length === 1 &&
    pickParams.get(picked.name ?? "") === (picked.value ?? ""),
);
check(
  "no other option value of that question travels",
  q.options
    .filter((o) => o !== picked)
    .every((o) => !pickParams.getAll(picked.name ?? "").includes(o.value ?? "")),
);
check("the site's Next page button travels", pickParams.get("next") === "Next page");
check("attempt id travels", pickParams.get("attempt") === "6050507");
check("sesskey travels", !!pickParams.get("sesskey"));
const flagName = q.options[0].name?.replace("_answer", "_:flagged") ?? "";
check("flag stays at the site's own state (0)", pickParams.get(flagName) === "0");

// An untouched question keeps the site's own state: the checked "-1"
// clear-choice placeholder travels (exactly what a browser would submit for
// an unanswered question) and no real option value does.
const untouched = buildAttemptPageBody(page, {}, false);
const untouchedParams = new URLSearchParams(untouched);
check(
  "untouched question sends the site's -1 placeholder, never a real option",
  untouchedParams.get(q.options[0].name ?? "") === "-1" &&
    q.options.every((o) => !untouchedParams.getAll(o.name ?? "").includes(o.value ?? "")),
);
check("withNext=false sends no next button", !untouchedParams.has("next"));
check(
  "hidden controls still travel when no answer is picked",
  untouchedParams.get("attempt") === "6050507" && !!untouchedParams.get("sesskey"),
);

// A letter that does not exist on the page is rejected by planQuizSubmit's
// validation — asserted here on the parsed structure (plan is network-bound).
check(
  "unknown letters can be detected against live options",
  !q.options.some((o) => o.letter === "z") && q.options.some((o) => o.letter === picked.letter),
);

// ---------------------------------------------------------------------------
console.log("4. summary page finish form (fixtures/lms/quiz-summary.html)");
// ---------------------------------------------------------------------------
const summary = fixture("quiz-summary");
const finish = parseFinishForm(summary.html, summary.url);
check(
  "finish posts to processattempt.php",
  finish.action === "https://lms.miva.university/mod/quiz/processattempt.php",
  finish.action,
);
const finishParams = new URLSearchParams(finish.body);
check("finishattempt=1 present", finishParams.get("finishattempt") === "1");
check("attempt id travels", finishParams.get("attempt") === "6050507");
check("cmid travels", finishParams.get("cmid") === "22938");
check("sesskey travels", !!finishParams.get("sesskey"));
check("slots key present (may be empty)", finishParams.has("slots"));
check("timeup travels", finishParams.get("timeup") === "0");
check("no page-navigation buttons in the finish body", !finishParams.has("next") && !finishParams.has("previous"));

// ---------------------------------------------------------------------------
console.log("");
if (failures === 0) {
  console.log("m11 write-form self-test: PASS");
  process.exit(0);
}
console.log(`m11 write-form self-test: FAIL (${failures} check(s) failed)`);
process.exit(1);
