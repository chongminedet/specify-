# school-help — Presentation Speech

**Project:** `school-help` (specify) — a school help agent for MIVA Open University
**Format:** word-for-word speaker script, paired with slides · ~10 minutes + Q&A
**Companion:** `docs/code-review.md` (full technical review)

> **How to use:** each section = one slide. The **bold** lines are what you say; the
> *[stage directions]* tell you what's on screen. Timing marks keep you inside
> ~10 minutes. Pauses are marked — use them.

---

## Slide 1 — Title (0:00–0:20)

**On screen:** `school-help` · subtitle: *An assistant that actually knows your school*

> "This is **school-help** — an assistant for MIVA Open University that doesn't guess.
> It logs into the school platform once, and from then on it can answer questions
> about your courses, exams, tickets and documents — using **live data from the
> school's own systems**, or from a local knowledge base. And when it doesn't know,
> it says so."

**[PAUSE — 2 seconds]**

---

## Slide 2 — The problem (0:20–1:00)

**On screen:** three bullets — *Students don't know where things are · Chatbots invent answers · Logging in by hand is tedious*

> "Every student knows the feeling: *Where's my exam schedule? Which module still
> has unwatched videos? Where did I put that support ticket?* The information exists
> — it's just spread across three different school systems, each behind a login.
>
> Generic chatbots fail here for a obvious reason: they've never seen the school's
> pages, so they **imagine** answers. And giving a language model your credentials
> is not a plan.
>
> So the design rule for this project was simple: **the model never touches your
> credentials, and never invents school facts.**"

---

## Slide 3 — How it works: one login, one reader (1:00–2:30)

**On screen:** architecture strip —
`headed login → .data/app.sqlite → queued reader → 13 tools + chat UI + KB`

> "Here's the architecture in one line: **log in once, read through one door.**
>
> Step one: a single *headed* Playwright login — you log in yourself, in a real
> browser, once. The session — cookies, the Moodle `sesskey`, the SIS token — is
> stored locally in a gitignored SQLite file. No passwords in code, no secrets in
> `.env`.
>
> Step two: **every** request the tools make goes through one component — a queued,
> domain-checked reader. It serializes access so nothing hammers the school servers,
> it scopes cookies to their host, it refuses off-domain redirects, and it detects
> session expiry the moment it happens.
>
> That's the spine of the system: **14 tool files, zero of them do their own
> fetching.** If a tool wants school data, it goes through the door — or it doesn't
> run."

---

## Slide 4 — What it can do: 13 tools (2:30–4:00)

**On screen:** tool table, grouped Reads / Writes / Knowledge

> "Thirteen tools on a local MCP server, in three groups.
>
> **Reads** — your course list from SIS; video progress per module, so you can see
> exactly which lectures are unfinished; course materials as clean links; exam
> schedule; your support-ticket history; and a scraper that turns any school page
> into readable text.
>
> One detail I like: there's an **exam QR tool that describes the code in words and
> never prints it** — so a screen recording of a demo can't leak a check-in code.
>
> **Writes** — exactly three, each gated. Marking an activity complete asks for
> confirmation *every single time*. Downloading a file refuses anything that isn't
> on the school's domain — including redirects. And the support ticket is a
> **two-step gate**: the model can *prepare* a ticket, but submission requires the
> literal word `yes` from you, re-validates a one-time handle, and then re-reads the
> ticket list to prove the record actually appeared.
>
> **Knowledge** — a local RAG pipeline: crawl the public school docs, embed them
> with a local model, store them in LanceDB, and answer by similarity. Below the
> confidence threshold it returns a fixed *'I do not know'* with the support contacts
> — **unknown beats guessing.**
>
> *[pause 2 s]*"

---

## Slide 5 — The chat box (4:00–5:15)

**On screen:** screenshot of the chat UI · permission dialog

> "On top of all that sits a chat box — a plain browser UI on `localhost`.
>
> It bridges to an agent session, but the agent doesn't get free rein. Every
> sensitive action passes a **permission gate that offers exactly two buttons:
> allow once, or reject.** There is deliberately no 'always allow' — the code makes
> that option unreachable, not just discouraged.
>
> Three smaller things worth knowing:
>
> The chat renders everything with `textContent` — **no `innerHTML` anywhere** — so
> a malicious page can't inject script through a course title.
>
> Outgoing messages are scrubbed: anything that looks like a 64-hex handle is
> replaced with `[hidden]` before it hits the wire.
>
> And the UI itself never mutates what you type — the literal-`yes` ticket protocol
> depends on your exact words reaching the model unchanged."

---

## Slide 6 — Evidence: it's tested (5:15–6:15)

**On screen:** checkmarks — *lock selftest ✓ · canary ✓ · MCP smoke (9 steps) ✓ · M1–M8 reviews with file:line evidence*

> "Claims are cheap, so the project carries its own evidence.
>
> A **cross-process account lock selftest** proves two processes can't touch the
> school account at once. A **canary** watches session health on a schedule. A
> **nine-step MCP smoke test** exercises the whole tool surface — including the
> negative cases: a ticket submitted without the word `yes` must *cancel*, a download
> of an off-school URL must *refuse*.
>
> And every milestone from M1 to M8 has a written review citing exact file and line
> numbers — plus, importantly, an honest list of *residuals*: what was deliberately
> left unfinished. That's not weakness; that's the kind of document you can audit."

---

## Slide 7 — What the review found (6:15–8:00)

**On screen:** findings, ranked — red / orange / yellow

> "I reviewed the codebase with fresh eyes. The structure is genuinely sound — but
> no review is honest without the problems, so here they are, ranked.
>
> **One red finding: the chat server binds to `0.0.0.0` on port 4317 with no
> authentication.** On a home network that's fine; on a campus Wi-Fi, anyone in
> range could drive the agent and approve a permission prompt. The fix is one line —
> bind to `127.0.0.1` — and it's the first thing I'd change.
>
> Three orange ones: the built `dist/` folder can go **stale** if you edit source
> without rebuilding, so the service can silently run old code. There's **no unit
> test suite** — only live smoke scripts, which can't run offline. and the one-time
> ticket handle lives on in tool transcripts even though the chat channel scrubs it.
>
> And the yellow, clerical ones: a doc says 10 tools when there are 13; there's no
> README; the package description still says 'M1' while M9 is underway; and three
> tools promised in an old build brief — `findQuizzes`, `launchQuiz`,
> `draftForumReply` — were never built and nobody's tracking that.
>
> None of these are structural rot. They're the kind of gaps you close in a week —
> which is exactly what a review is for."

**[PAUSE — 3 seconds; let the red item sit on screen]**

---

## Slide 8 — Roadmap (8:00–9:00)

**On screen:** numbered list

> "So, in order:
>
> **First**, close the LAN hole — one line, biggest risk removed.
>
> **Second**, commit the M9 work — three new tools and local drafts are finished but
> sitting uncommitted; working trees lose jobs.
>
> **Third**, fix the doc drift, and either build or delete those three brief tools.
>
> **Fourth**, write the README this project deserves.
>
> **Fifth**, pin the ticket gate with offline fixture tests — it's the only write
> path to a real school system, so it's the last code that should ever change
> casually."

---

## Slide 9 — Close (9:00–9:30)

**On screen:** one line — *"Live school data. One door. Honest answers."*

> "To sum up: **school-help logs in once, reads through one door, writes only
> through gates you approve, and refuses to guess when the data isn't there.**
>
> The review says the bones are good and lists exactly what to fix next.
>
> Thank you — I'm happy to take questions."

---

## Appendix — Q&A backup (from the code review)

**Q: Doesn't the model have my school password?**
> No. You log in yourself in a real browser, once. The session is stored in a local
> gitignored SQLite file; `.env` holds only non-secret config. There is no code path
> that hands credentials to any model.

**Q: What if it gives a wrong answer?**
> Two layers: factual answers come from tool calls into the live systems, not from
> the model's memory; and KB answers below the similarity threshold return a fixed
> "I do not know" with support contacts instead of a plausible-sounding guess.

**Q: Can it post something to the school without me noticing?**
> Three write tools exist — mark-complete, download, ticket submit — and each has a
> gate: per-call confirmation, school-domain-only enforcement, and literal-`yes`
> two-step with handle revalidation plus post-submit verification. Every attempt is
> validated before any request leaves the machine.

**Q: Why is the red finding `0.0.0.0`? Isn't localhost implied?**
> That's the interesting part — it isn't. The server explicitly binds all
> interfaces, presumably for convenience during development. The review caught it
> because the line is right there in `src/chat/server.ts:65,70`. It's a one-line fix
> and the top recommendation.

**Q: What's actually uncommitted right now?**
> Eight modified and six untracked files on top of a single commit: three M9 tools
> (quiz status, quiz attempt, forum thread), a local drafts module, and the chat
> routes that serve them. The review recommends committing them first.

**Q: How would you test it without hitting the live school site?**
> That's finding #3: today you can't — the smoke test makes real GETs, so the M8
> review deliberately skipped it. The recommendation is fixture-backed tests for the
> two highest-value pure functions: the cookie/redirect logic in `read.ts` and the
> ticket submission gate.
