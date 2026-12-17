# Deploying the School Help app

The app is one Docker container: the chat UI, the hosted AI brain, and the
school tools. A release zip on GitHub does not "run" anywhere by itself — the
host pulls this **repo** and runs it continuously. Two supported paths below.

**Storage reality:** course materials are handled as *links* the student opens
on the LMS with their own login — the server keeps almost nothing (database +
docs index + the AI model cache, ~150 MB total). Only the optional video
downloader saves big files, and those land on the persistent volume.

## 1. GitHub (code hosting)

1. Push the repo: `git push` (see https://github.com/chongminedet/specify-).
2. Optional: mark a version for the record — Releases page → "Draft a new
   release" → tag `v1.0.0`. This is for humans downloading the code; the host
   deploys from the repo, not the release file.

## 2a. Dokploy (alternative: self-hosted, always-on)

Dokploy is a free, open-source PaaS you install on your own VPS. With Oracle
Cloud's free-tier VM this whole setup costs **$0/month** — always-on, no
sleeping, no size limits. Hetzner (~€4/mo) or DigitalOcean ($4–6/mo) work too.

1. Get a VPS: Oracle Cloud Free Tier (free forever, 4 CPU/24 GB) or any
   cheap provider. Ubuntu 22/24.
2. Install Dokploy (one command from https://docs.dokploy.com) and open its
   dashboard (it sets up HTTPS for itself).
3. Create a **Project** → **Service → Compose** → connect the GitHub repo
   `specify-`. Dokploy reads `docker-compose.yml` automatically.
4. In the service's **Environment** tab set:
   - `BRAIN_API_KEY` = `nvapi-...` (your NVIDIA key)
   - `INVITE_CODES` = `pilot-1,pilot-2` (one per pilot student)
   (Everything else has defaults in the compose file.)
5. **Deploy**. The `school-data` volume keeps accounts, MIVA sessions and the
   docs index alive across deploys automatically.
6. Add a domain (Dokploy → Domains) for automatic HTTPS — e.g. a free
   subdomain or your own domain pointed at the VPS.

Same for any plain Docker host (no Dokploy): `docker compose up -d` with the
same environment variables.

## 2b. Railway (chosen path: fastest setup, free tier available)

### What it costs (verified against railway.com/pricing, Dec 2026)

| Plan | Cost | Notes |
|---|---|---|
| **Free** | **$0/mo, no credit card** | $5/mo usage credits. Service sleeps after 5–10 min idle (~30–60 s first-request wake); 0.5 GB RAM and 0.5 GB volume per service — fine for a small pilot since materials are links, but the video downloader and heavy use may hit limits |
| Hobby | $5/mo | Always-on, 5 GB volume, plenty of RAM — upgrade here if the pilot grows |
| Pro | $20/mo | Production scale; not needed for the pilot |

The model key (NVIDIA) is billed separately — flash-tier models are cheap and
new accounts carry free credits; check the usage page after the first week.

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
