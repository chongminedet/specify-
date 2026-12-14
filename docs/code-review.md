# Code Review — `school-help` (specify)

**Date:** 2026-12-06
**Scope:** full repository review of `C:\Users\HP PAVILION\Desktop\testbot\specify`
**Verdict:** well-engineered and unusually well-documented; main gaps are operational
(LAN-exposed bridge, stale-dist hazard, no test suite) and clerical (doc drift,
uncommitted M9 work), not structural.

---

## 1. What this project does

A read-mostly assistant for a MIVA Open University student, built on Node ≥24 /
TypeScript ESM (`package.json` name: `school-help`):

1. **Logs in once** with a headed Playwright browser (`src/auth/login-once.ts`) and
   stores the session — cookies, Moodle `sesskey`, SIS JWT — in gitignored
   `.data/app.sqlite`.
2. **Exposes the school surface** to an agent: LMS, SIS, exam portal, public docs
   knowledge base — through 13 tools on a local stdio **MCP server**
   (`src/mcp/server.ts`, server name `school`).
3. **Provides a browser chat UI** (`chat/index.html` + `app.js`, port 4317) bridged
   to an OpenCode session (`@opencode/client`) with a permission gate.
4. **Answers from a local RAG knowledge base**: cheerio crawl → chunk → HuggingFace
   embeddings → LanceDB (`.data/vectors.lance`), with a fixed "I do not know"
   fallback below the similarity threshold.

Every network read goes through one component: the queued, cookie-host-scoped,
domain-checked reader in `src/auth/read.ts` (728 lines). Tools never shell out and
never duplicate fetch logic — that invariant is the spine of the codebase.

### Architecture layers

| Layer | Files | Role |
| --- | --- | --- |
| Auth | `src/auth/{login-once,read,store}.ts` | one-time headed login; queued RFC-compliant fetch; `SessionExpiredError` detection |
| Core libs | `src/lib/{config,queue,lock,data,guard,sis-api,drafts}.ts` | single queue, cross-process account lock, read cache, URL scrubbing, write gates |
| Tools | `src/tools/*.ts` (14 files) | one module per capability, shared by CLI and MCP |
| MCP | `src/mcp/server.ts` (471 lines) | stdio server, lazy tool imports, `captureOut` for print-based tools |
| Chat | `src/chat/server.ts` + `chat/*` | HTTP+SSE bridge, permission gate, M9 routes, drafts |
| KB | `src/kb/{crawl,index,ask,db,embed}.ts` | crawl → embed → LanceDB → cosine ask |
| Ops | `src/canary.ts`, `scripts/*` | snapshot / canary / smoke / selftest harness |

### Milestones (verified against code)

| # | Meaning | Evidence |
| --- | --- | --- |
| M1 | One-time headed login + authenticated fetch reads | `npm run login`, `m1:prove`, `check-m1.ps1` |
| M2 | LMS video progress + fixtures | `src/tools/get-video-progress.ts` |
| M3 | KB crawl + embed + ask | `src/kb/*`, `kb:*` scripts |
| M4 | SIS / exam / ticket read tools | `get-course-list`, `get-exam-schedule`, `get-exam-qr`, `get-ticket-history` |
| M5 | Two-step ticket write gate (prepare → literal-`yes` submit) | `prepare-ticket.ts`, `submit-ticket.ts` |
| M6 | Snapshot + canary + scheduled-task regression harness | `npm run snapshot`, `canary:selftest` |
| M7 | Chat box: UI + bridge + permission gate | `src/chat/server.ts`, `docs/m7-review.md` |
| M8 | Course-content tool (docs-and-links only, 25-fetch cap, one level deep) | `src/tools/get-course-content.ts`, `docs/m8-review.md` |
| M9 *(in progress)* | In-chat quiz status/attempt, forum view, local drafts | untracked `get-quiz-status.ts`, `get-quiz-attempt.ts`, `get-forum-thread.ts`, `src/lib/drafts.ts` |

---

## 2. Tool inventory (14 files, 13 MCP-registered)

| Tool | What it does | Write? |
| --- | --- | --- |
| `get-video-progress` | LMS video activity progress per course (rows carry `cmid`) | no |
| `get-course-list` | SIS registered courses (code, title, level, semester, credits, status) | no |
| `get-course-content` | Course material rows; optional `deepScanPages` (cap 25 fetches, 1 level) | no |
| `get-exam-schedule` | Upcoming/past exams from the exam portal | no |
| `get-exam-qr` | Exam check-in QR **described in words only** — never echoed | no |
| `get-ticket-history` | SIS support tickets / service requests | no |
| `scrape-page` | Any school page → Markdown (cheerio + turndown), secrets withheld | no |
| `mark-activity-complete` | Toggles LMS activity completion via `sesskey`; refuses non-integer `cmid` | **yes** |
| `download-material` | School-host file → `MIVA_Downloads/`; sanitizes name, refuses off-school URL/redirect | **yes** |
| `prepare-ticket` | GET-only ticket draft; prints summary + one-time handle | no |
| `submit-ticket` | Two-step gate: literal `confirm:"yes"` + handle revalidation + post-read verify | **yes** |
| `get-quiz-status` *(M9, chat-only)* | Quiz landing status incl. the site's own start/continue label | no |
| `get-quiz-attempt` *(M9, chat-only)* | Opens/continues an attempt, reads attempt pages (GET) | no* |
| `get-forum-thread` *(M9, chat-only)* | Forum thread posts as plain text | no |

\* `/quiz-attempt?start=1` POSTs the site's own start/continue button — "Moodle decides".

`askDocs` (KB) lives in `src/kb/ask.ts`, not `src/tools/`.

---

## 3. What's good

- **One reader to rule them all.** Every fetch is queued, host-cookie-scoped,
  refuses off-domain redirects, and detects session expiry. No tool can bypass it.
- **Write safety is genuinely engineered**, not documented hope:
  - `markActivityComplete` — per-call confirmation in the tool description itself.
  - `submitTicket` — two-step: GET-only prepare prints a one-time handle; submit
    requires the literal word `yes`, revalidates handle/TTL/session/field-hash, then
    re-reads the list to confirm the record appeared.
  - `openBrowser` uses `cmd /c start` with array args — no shell interpolation.
- **Secret hygiene:** printed URLs pass through `originAndPath()` (query + fragment
  dropped); secret query keys (`sesskey`, `token`, …) withheld; the chat SSE bridge
  scrubs 64-hex handles (`HANDLE_LIKE`, `server.ts:92-96`); `.env` is non-secret and
  gitignored, real secrets live only in gitignored `.data/`.
- **XSS-proof chat UI:** `chat/app.js` renders exclusively via `textContent` — never
  `innerHTML`.
- **Permission gate:** only `once` / `reject` accepted; `"always"` is unreachable by
  design (`server.ts:414-426`).
- **MCP hygiene:** lazy tool imports (cheerio/transformers cost tens of seconds and
  were blowing the initialize timeout — fixed in M7); `captureOut` keeps stdout
  reserved for protocol messages.
- **Discipline:** every decision traces to `docs/decisions.md` (331 lines of binding
  rules); milestone reviews cite exact `file:line` evidence and record residuals
  honestly; tool descriptions embed the "unknown, not guess" discipline so the model
  inherits it.

---

## 4. Findings (ranked)

### High

1. **Chat server binds `0.0.0.0:4317` with zero authentication**
   (`src/chat/server.ts:65,70`). Anyone on the LAN can drive the agent session,
   answer permission prompts with `once`, read `/school` and `/quiz-attempt` data,
   and trigger school-account writes.
   **Fix:** bind `127.0.0.1`, or require a bearer token on every route.

### Medium

2. **Stale-`dist` hazard.** `build` is plain `tsc` with no watch/hook and
   `typecheck` is `--noEmit`. Editing a `src` tool without `npm run build` leaves
   `dist/` serving old code while `mcp:smoke` can still pass. (Carried as a residual
   in `docs/m8-review.md:27`.)
   **Fix:** a `pretest`/`predist` build hook, or run MCP from `tsx` in dev.
3. **No automated test suite.** Only selftest/smoke scripts (`lock:selftest`,
   `canary:selftest`, `mcp:smoke`, `check-m1.ps1`) — and `mcp:smoke` makes live
   school GETs, so it was deliberately skipped in the M8 review.
   **Fix:** fixture-backed unit tests for `read.ts` cookie/redirect logic and the
   ticket gate; those are the two highest-value pure functions to pin down.
4. **One-time ticket handle printed into tool results.** By design ("show once"),
   but any MCP transcript or log retention persists it; the scrubber protects chat
   SSE only, not the MCP transport.
   **Fix:** scrub handles in MCP text results too, or return a short opaque id.

### Low

5. **Doc drift:** `docs/m8-review.md:29` says smoke proves "all **10** tools" —
   `scripts/mcp-smoke.ts` and the registry both say **13**. `package.json:6`
   description still says "M1:" although M9 is underway. `decisions.md` lists
   `markActivityComplete` as `ask` while `opencode.jsonc:43` now `allow`s it (the
   tool description carries the confirmation duty instead).
6. **No README** anywhere in the repo.
7. **Uncommitted M9 work:** 8 modified + 6 untracked files on top of a single commit
   (`6a81c23`) — including all three M9 tools and `src/lib/drafts.ts`.
8. **`claude-build-brief.md` specifies three tools that do not exist:**
   `findQuizzes`, `launchQuiz`, `draftForumReply`. No file implements them; the M9
   chat routes cover quiz/forum *reading* only. The brief is an unbuilt work item
   with no tracking issue.
9. **Minor code notes:** `(c as any)` casts around the OpenCode client
   (`server.ts:409,424`); no lint script (only `typecheck`); `get-course-content.ts`
   has no module-type denylist and `discoverCourses` doesn't re-check protocol/host
   of observed hrefs (both recorded as residuals in `m8-review.md`).

---

## 5. Recommendations (in order)

1. **Close the LAN hole** — `127.0.0.1` or a token; one-line change, biggest risk.
2. **Commit M9** — three new tools + drafts are finished enough to be working-tree
   risk; split into a commit with a short review note like M7/M8 have.
3. **Fix the two doc drifts** (tool count, package description) and either build the
   brief's three tools or delete `claude-build-brief.md` and fold quiz/forum reading
   into a README.
4. **Add a README** — the code deserves one; `docs/decisions.md` is the spec but
   nothing tells a newcomer where to start.
5. **Pin the ticket gate with fixture tests** before touching `submit-ticket.ts`
   again — it is the only write path to a real school system.
6. **Guard against stale dist** (build hook or dev-mode `tsx`).
