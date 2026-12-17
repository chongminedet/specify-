# Deploying the School Help app (Railway)

The app is one Docker container: the chat UI, the hosted AI brain, and the
school tools. A release zip on GitHub does not "run" anywhere by itself — the
host pulls this **repo** and runs it continuously. Below is the full flow.

## 1. GitHub (code hosting)

1. Push the repo: `git push` (see https://github.com/chongminedet/specify-).
2. Optional: mark a version for the record — Releases page → "Draft a new
   release" → tag `v1.0.0`. This is for humans downloading the code; the host
   deploys from the repo, not the release file.

## 2. Railway (app hosting)

### What it costs (verified against railway.com/pricing, Dec 2026)

| Plan | Cost | Notes |
|---|---|---|
| **Free** | **$0/mo, no credit card** | $5/mo usage credits. Service sleeps after 5–10 min idle (~30–60 s first-request wake); 0.5 GB RAM and 0.5 GB volume per service — fine for a small pilot, tight for video downloads and under load |
| Hobby | $5/mo | Always-on, 5 GB volume, plenty of RAM — upgrade here if the pilot grows |
| Pro | $20/mo | Production scale; not needed for the pilot |

The model key (NVIDIA) is billed separately — flash-tier models are cheap and
new accounts carry free credits; check the usage page after the first week.

Cheapest alternative: Oracle Cloud Free Tier (free forever VM, 4 CPU/24 GB) —
run the same Docker image there; more setup, manual HTTPS.

1. https://railway.app → **New Project** → **Deploy from GitHub repo** →
   select `specify-`.
2. Railway reads `railway.toml` + `Dockerfile` and builds automatically.
3. **Add a volume** (Service → Volumes → Mount at `/data`). This keeps
   accounts, MIVA sessions, downloads and the docs index alive across deploys.
   Without it, everyone loses their login on every redeploy.
4. **Variables** (Service → Variables):

   | Variable | Value | Notes |
   |---|---|---|
   | `BRAIN_API_KEY` | `nvapi-...` | your NVIDIA key (the default brain for all users) |
   | `BRAIN_MODEL` | `z-ai/glm-5.3-flash` | or any NVIDIA model |
   | `BRAIN_BASE_URL` | `https://integrate.api.nvidia.com/v1` | |
   | `SCHOOL_BRAIN` | `llm` | |
   | `INVITE_CODES` | `pilot-1,pilot-2,...` | **required for the pilot** — anyone without a code cannot sign in |

   (BASE_URL / LOGIN_PATH are already baked into the image as public values.)
5. **Deploy**. First boot takes a few minutes (Chromium + the docs knowledge
   base seed once). Railway gives you `https://<name>.up.railway.app`.

## 3. Share with pilot students

Send each student:
- the app link
- one **invite code** (from `INVITE_CODES`)

They sign in with their **school email + school password** and use it — no
accounts to create, no API keys, nothing to install.

## Why NOT Vercel

Vercel runs short, stateless functions. This app needs a real Chromium (school
login), SQLite on disk (accounts/sessions), a long-running process (chat
streaming, request queue), and ffmpeg (video downloads). Railway/Render/Fly
run a normal container, which is exactly this app's shape.

## Safety notes

- HTTPS is automatic on Railway (`*.up.railway.app`) — required before real
  use, since school passwords cross the network.
- School passwords are used once to log in and never stored or logged.
- The pilot gate (`INVITE_CODES`) keeps strangers out; rotate codes to remove
  someone.
- Invite-only is NOT per-user authorization — for a wider release, replace the
  code check with real sign-up verification (e.g. only `@miva.university`
  emails).
