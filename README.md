---
title: MIVA School Help
emoji: 🎓
colorFrom: indigo
colorTo: purple
sdk: docker
app_port: 4317
---

# MIVA School Help

A chat assistant for MIVA Open University students that answers from **their
own real data** — courses, materials, exam schedule, video progress, support
tickets — plus official MIVA documentation with source citations. Built as a
student project; piloted with real students.

> Ask in plain words: *"what courses am I taking", "when is my exam", "show me
> the materials for COS 101"* — and get the real answer, not a guess.

## What it does

- **My courses & materials** — every enrolled course and its LMS materials,
  with download links
- **Exam schedule** — course, date, time, mode; exam QR explained in words
- **Video & activity progress** — what's done, what's left, per course
- **Documentation answers** — MIVA policy/FAQ answers with the source URL
  cited every time; says "I don't know" instead of inventing deadlines or fees
- **Support tickets** — prepares a letter/support request for review;
  submits only after the student types `yes` — never automatically
- **Downloads & offline** — course PDFs and lecture videos saved locally
- **Quizzes & forums** — read attempts and threads in the chat

## How it works

```
Browser chat ──> Node.js bridge ──> AI tool-loop (hosted LLM) ──> school tools
                                      │                            │
                                      └── answers, plain text      └── live LMS/SIS reads
```

- One **Docker container**: chat UI + AI brain + school tools
- Students sign in once with their **school email + password** (password used
  once, never stored) — each account's data is fully isolated
- A local knowledge base (vector search over MIVA's public docs) powers the
  documentation answers
- Strict safety rails: verified page selectors only, nothing invented,
  write-gates behind explicit confirmation, secrets never logged

## Tech

TypeScript/Node · Playwright (school login) · better-sqlite3 · LanceDB +
local MiniLM embeddings (RAG) · cheerio · ffmpeg · Docker

## Safety & privacy

- School passwords: used once to log in, then discarded — never saved or logged
- Nothing is submitted to the school site without the student's explicit `yes`
- Never invents a deadline, fee, grade, or rule — unknown stays unknown
- Per-user data isolation (accounts, sessions, caches, downloads)

## Run locally

```bash
npm install
npm run login        # one-time school login
npm run build && npm start
```

Set `BRAIN_API_KEY` (NVIDIA) and `INVITE_CODES` in `.env` — see `.env.example`.
