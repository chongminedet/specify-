# Deploying the School Help app

The app is one Docker container: the chat UI, the hosted AI brain, and the
school tools. A release zip on GitHub does not "run" anywhere by itself — the
host pulls this **repo** and runs it continuously. Paths below.

**Storage reality:** course materials are handled as *links* the student opens
on the LMS with their own login — the server keeps almost nothing (database +
docs index + the AI model cache, ~150 MB total). Only the optional video
downloader saves big files, and those land on the persistent volume.

## 1. GitHub (code hosting)

1. Push the repo: `git push` (see https://github.com/chongminedet/specify-).
2. Optional: mark a version for the record — Releases page → "Draft a new
   release" → tag `v1.0.0`. This is for humans downloading the code; the host
   deploys from the repo, not the release file.

## 2a. Hugging Face Spaces (chosen path: free, NO credit card)

HF Spaces run the real Docker container (browser login included), give a
permanent `https://<you>-<space>.hf.space` URL with HTTPS, and the free CPU
tier (2 vCPU / 16 GB RAM) is plenty. Sign-up is email only — never asks for a
card. Tradeoffs: the space sleeps when unused (first visit after sleep is
slow, ~30–60 s) and its disk is not guaranteed across rebuilds (students just
re-sign with school email + password — a one-step login by design).

1. https://huggingface.co → sign up (free, email only).
2. **New Space** → name it e.g. `school-help` → SDK: **Docker** → visibility
   Public (or Private). The repo's `README.md` carries the Space config.
3. Put the code in the Space: in this project folder run
   `git remote add hf https://huggingface.co/spaces/<you>/school-help`
   then `git push hf main` (or use the website's *Files → Upload*).
4. **Settings → Variables and secrets** (runtime) — set the same five as
   Railway: `BRAIN_API_KEY`, `BRAIN_MODEL`, `BRAIN_BASE_URL`, `SCHOOL_BRAIN`,
   `INVITE_CODES`.
5. **Build** (first build ~5–10 min: installs Chromium + ffmpeg). When green,
   open `https://<you>-school-help.hf.space`.

## 2b. Render (alternative)

`render.yaml` is a Render **Blueprint** — one-click infrastructure-as-code.

1. https://render.com → sign up (Hobby workspace = $0/mo) → **New → Blueprint**
   → connect the GitHub repo `specify-`. Render reads `render.yaml`.
2. It prompts for the two secrets at deploy time:
   - `BRAIN_API_KEY` = `nvapi-…` (your NVIDIA key)
   - `INVITE_CODES` = `pilot-1,pilot-2` (one per pilot student)
3. **Deploy.** First boot takes a few minutes (browser + docs index seeding).
   You get `https://school-help.onrender.com` (HTTPS automatic).

### What it costs (verified against render.com/pricing, Dec 2026)

| Setup | Cost | Reality for this app |
|---|---|---|
| **`0.5c-512mb` + 1 GB disk** (the default in render.yaml) | **~$7.25/mo** | ✅ The working pilot setup — logins and data survive restarts |
| Free (`plan: free`, no disk) | $0 | ⚠️ **Demo only:** Render persistent disks are paid-plan only, so every restart wipes accounts/sessions and the docs index rebuilds on each wake |
| `1c-2g` + disk | ~$25/mo | ✅ More headroom (the school login runs a real browser; 512 MB is tight but workable) |

To try it free first: edit render.yaml → `plan: free`, comment out the
`disk:` block. Expect everyone to be logged out on restarts.

Disks cost $0.25/GB/month (1 GB is plenty — materials are links). The model
key (NVIDIA) is billed separately; flash models are cheap and new accounts
carry free credits.

Note: Render's cheapest paid plan is therefore ~$7.25/mo — if that's the
spend, compare Railway Hobby at $5/mo (below), which includes the disk.

## 2c. Railway (alternative)

### What it costs (verified against railway.com/pricing, Dec 2026)

| Plan | Cost | Notes |
|---|---|---|
| **Free** | **$0/mo, no credit card** | $5/mo usage credits. Service sleeps after 5–10 min idle (~30–60 s first-request wake); 0.5 GB RAM and 0.5 GB volume per service — usable for a small pilot since materials are links |
| Hobby | $5/mo | Always-on, 5 GB volume, plenty of RAM — cheaper than Render's persistent tier |
| Pro | $20/mo | Production scale; not needed for the pilot |

1. https://railway.app → **New Project** → **Deploy from GitHub repo** →
   select `specify-`.
2. Railway reads `railway.toml` + `Dockerfile` and builds automatically.
3. **Add a volume** (Service → Volumes → Mount at `/data`) — keeps accounts,
   MIVA sessions and the docs index alive across deploys. Without it, everyone
   loses their login on every redeploy.
4. **Variables** (Service → Variables):

   | Variable | Value | Notes |
   |---|---|---|
   | `BRAIN_API_KEY` | `nvapi-...` | your NVIDIA key (the default brain for all users) |
   | `BRAIN_MODEL` | `nvidia/nemotron-3.5-lightning-30b-a3b` | or any NVIDIA model |
   | `BRAIN_FALLBACK_MODEL` | `thinkingmachines/inkling-2-small` | auto-failover when the primary hangs (empty = off) |
   | `BRAIN_BASE_URL` | `https://integrate.api.nvidia.com/v1` | |
   | `SCHOOL_BRAIN` | `llm` | |
   | `INVITE_CODES` | `pilot-1,pilot-2,...` | **required for the pilot** — anyone without a code cannot sign in |

   (BASE_URL / LOGIN_PATH are already baked into the image as public values.)
5. **Deploy**. First boot takes a few minutes (browser + docs index seed once).
   Railway gives you `https://<name>.up.railway.app`.

## 2d. Dokploy (self-hosted alternative)

Free, open-source PaaS on your own VPS (`docker-compose.yml` in the repo is
for this path): install Dokploy on a VPS (Oracle free tier, Hetzner ~€4/mo,
DigitalOcean $4–6/mo), create a **Compose** service pointing at the repo, set
the same two secrets (`BRAIN_API_KEY`, `INVITE_CODES`), deploy. Always-on,
no sleeping; you manage the server yourself.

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
