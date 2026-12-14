You are Claude Code working in C:\Users\HP PAVILION\Desktop\testbot\specify, a TypeScript "school help agent" for MIVA Open University. Build exactly THREE new read-only helper tools. Do NOT build anything that submits quiz answers or forum posts to MIVA — all actual answering/submitting must stay inside Moodle.

FIRST read these files to learn the patterns (do not skip):
- src/tools/get-course-content.ts — returns course rows {title,type,href,moduleType,cmid}; moduleType "quiz" comes from /mod/quiz/view.php hrefs, "forum" from /mod/forum/view.php. Course discovery was recently fixed to use the myoverview AJAX source (all 9 courses) — do not change that logic.
- src/selectors.ts — VERIFIED selector/field-key registry. Only use requireSelector/requireKey with existing VERIFIED slots. Never invent a selector or field key.
- src/auth/read.ts — readPage(), SessionExpiredError, isSchoolHost(), origin helpers.
- src/mcp/server.ts — how tools are registered and formatted; mirror existing cases exactly.
- src/lib/config.ts — baseUrl(), originAndPath(), PROJECT_ROOT.
- src/lib/lock.ts — acquireSchoolAccountLock() used by CLI mains in try/finally.
- package.json — npm scripts; add one per new tool.
- A few existing src/tools/*.ts for the formatX() + CLI main + `import.meta.url === pathToFileURL(process.argv[1]).href` pattern.

TOOL 1 — Quiz finder (read-only). Name `findQuizzes`, MCP action `school_findQuizzes`.
Input: optional course code/keyword; omit = all courses. Use getCourseContent() (already fixed to see all 9 courses) and keep rows whose moduleType === "quiz" OR href path is /mod/quiz/view.php. For each output: course code, quiz title, cmid, exact href. Graded/ungraded: derive ONLY from literal title text — if it contains "(Ungraded)" say ungraded, if it contains "Graded" say graded, otherwise "unknown". Never guess. Time window: the course page does not carry a quiz window, so print "not published" — never invent a date or deadline. Output short plain text grouped by course. No record changes.

TOOL 2 — Quiz launcher. Name `launchQuiz`, MCP action `school_launchQuiz`.
Input: a cmid integer or an exact href. Resolve ONLY to a link literally present in getCourseContent output (build a lookup by cmid/href from that tool — never fabricate a URL). Validate with isSchoolHost(url) and pathname === "/mod/quiz/view.php". Then return the validated URL so the student opens the real Moodle quiz page and answers/submits there. If a browser-open helper exists in the runtime you may call it; otherwise return the URL and say it must be opened manually. Must NOT post answers or interact with the quiz beyond opening/returning the link. Never print sesskey; use originAndPath for any URL logging.

TOOL 3 — Forum-reply drafter (read-only). Name `draftForumReply`, MCP action `school_draftForumReply`.
Input: a cmid or exact href of a forum (moduleType "forum" / /mod/forum/view.php), or a course code to list forum prompts. Read the forum page with readPage() and extract the discussion prompt/topic text using ONLY selectors that already exist and are VERIFIED in src/selectors.ts. If no verified forum-prompt selector exists, print "unknown — open the forum in Moodle to read the prompt" and do NOT invent a selector. Return the prompt (or unknown) plus a short plain-text template the student fills in themselves, e.g. "My reply: ...". Must NOT post, submit, or write anything.

HARD GLOBAL CONSTRAINTS:
- Read-only on the school site. These three tools make NO POST calls. Do not reuse markActivityComplete or submitTicket write paths.
- All school reads sequential through readPage's queue. CLI mains acquire acquireSchoolAccountLock() in try/finally.
- Never invent a selector, field key, endpoint, URL, date, grade, or deadline. Unknown stays unknown. Hard project rule.
- Secrets (sesskey, cookies, JWT) never logged; printed URLs are origin+path only.
- Keep CLI output short and plain text.
- After any src/ edit run `npm run build` — it MUST pass with zero errors. Do not break existing tools or change their behavior.
- Register all three in src/mcp/server.ts and add npm scripts in package.json, mirroring existing patterns.
- Do NOT push to git. Do NOT change .gitignore, permissions, or the existing agent file.
- Do not modify anything outside what these three tools need.

When finished, report: files changed, the three tool names, the build result, and any limitations (e.g. an unverified forum-prompt selector). Keep the report short and plain text.
