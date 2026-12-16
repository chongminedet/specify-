/**
 * M7 chat bridge (PM M7 task 2026-11-25): a tiny Node HTTP server that serves
 * the plain chat UI and bridges it to the OpenCode background service through
 * @opencode/client. Bound to all interfaces for LAN access (owner decision
 * 2026-12-01); there is no authentication — expose only on a trusted network.
 *
 * The brain does NOT change: the OpenCode service runs the school-help agent
 * with the existing MCP tools and gates. This bridge never calls the school
 * site directly; every school access goes through the existing tools.
 *
 * CLIENT API USED (exact methods, from https://opencode.ai/v2/docs/build/client
 * and https://opencode.ai/v2/docs/api, verified against the generated types of
 * @opencode/client 2.4.1):
 *  - Service.ensure() / Service.headers(endpoint)  (@opencode/client/service;
 *    client guide "Local background service") — discover or start the local
 *    background service and get its auth headers;
 *  - OpenCode.make({ baseUrl, headers })           (client guide "Create a client");
 *  - client.session.create({ agent, location })    (API ref post /api/session;
 *    SessionCreateInput carries agent and location.directory);
 *  - client.session.get({ sessionID })             (API ref get /api/session/{sessionID};
 *    used only to validate a reused session);
 *  - client.session.prompt({ sessionID, text })    (API ref post /api/session/{sessionID}/prompt);
 *  - client.event.subscribe({ types })             (client guide "Stream events";
 *    async iterable, live-only with no replay, server.connected resync marker);
 *  - client.permission.list({ sessionID })         (API ref get /api/session/{sessionID}/permission);
 *  - client.permission.reply({ sessionID, requestID, decision })
 *    (API ref post /api/session/{sessionID}/permission/{requestID}/reply;
 *    PermissionReplyInput.decision is "once" | "always" | "reject").
 *
 * THE WRITE GATE (critical): a school_submitTicket permission request arrives
 * as a `permission.asked` event and is rendered in the box as two buttons.
 * "Approve once" sends decision "once" for THAT request only; "Decline" sends
 * "reject". The value "always" is NEVER sent anywhere in this codebase. The
 * literal-yes protocol additionally stays mandatory in the agent instructions
 * and in the submitTicket tool; this bridge never auto-fills or scripts a yes.
 *
 * Secrets: nothing here logs or serves cookies, JWTs, tokens or submission
 * handles; OpenCode service auth headers are used only on requests to the
 * local service and are never echoed to the browser.
 */
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { OpenCode } from "@opencode/client";
import { Service } from "@opencode/client/service";
import { PROJECT_ROOT } from "../lib/config.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { BRAIN_DESCRIPTION, isBrainConfigured, runBrainTurn, type BrainMessage } from "../brain/agent.js";
import { listDrafts, saveDraft } from "../lib/drafts.js";
import { DEFAULT_POST_LIMIT, formatForumThread, getForumThread } from "../tools/get-forum-thread.js";
import { formatQuizStatus, getQuizStatus } from "../tools/get-quiz-status.js";
import {
  CONTINUE_LABEL,
  continueQuizAttempt,
  formatAttemptPage,
  openQuizAttempt,
  parseTimeLeftSeconds,
  readAttemptPage,
  type AttemptPage,
} from "../tools/get-quiz-attempt.js";
import { randomUUID } from "node:crypto";
import { downloadMaterial, formatDownload } from "../tools/download-material.js";
import { downloadVideoByCmid } from "../tools/download-video.js";
import {
  formatPlan,
  formatRun,
  planBulkDownload,
  resolveDocumentUrl,
  runBulkPdfs,
  saveVideoLinks,
  type BulkPlan,
} from "../tools/bulk-download.js";

/** Attempt id per quiz cmid for the current bridge run (in memory only). */
const openAttempts = new Map<number, string>();

/** Bulk download plans waiting for the user's Confirm (in memory, 10 min). */
const PLAN_TTL_MS = 10 * 60 * 1000;
const bulkPlans = new Map<string, { at: number; plan: BulkPlan }>();

// Video downloads (owner feature 2026-12-07): one job at a time, streamed to
// the box as `download` SSE events. The job runs OUTSIDE any lock held by the
// route — downloadVideoByCmid acquires and releases the school-account lock
// itself, only around the LMS read (it is non-re-entrant, so the route must
// never hold it during the long ffmpeg phase).
type VideoJobStatus = "running" | "done" | "failed";
interface VideoJob {
  jobId: string;
  cmid: number;
  quality: number | null;
  status: VideoJobStatus;
  phase: string;
  percent: number;
  detail: string;
  startedAt: number;
  finishedAt?: number;
  result?: {
    path: string;
    filename: string;
    bytes: number;
    quality: string;
    title: string;
    sourceUrl: string;
  };
  error?: string;
}
const videoJobs = new Map<string, VideoJob>();
let activeVideoJob: VideoJob | null = null;

const PORT = Number.parseInt(process.env.CHAT_PORT ?? "4317", 10);
// LAN exposure (owner decision 2026-12-01): bind to all interfaces so people on
// the same network can open http://<LAN-IP>:<PORT>. There is NO authentication
// on this server and it drives one shared school session — expose only on a
// trusted network. The censored copy keeps its own localhost bind.
const BIND = "0.0.0.0";
const LOCAL_URL_HOST = "127.0.0.1"; // self-probe + printed URL always use loopback
const CHAT_DIR = join(PROJECT_ROOT, "chat");
const SESSION_FILE = join(CHAT_DIR, ".session-id");
const AGENT = "school-help";

// Brain selection (hosted-app mode): "llm" runs the server-side tool-calling
// loop in src/brain/agent.ts with the operator's BRAIN_* key — users need no
// OpenCode. "opencode" keeps the original local-service path. Default:
// llm when a provider key is configured, otherwise the OpenCode fallback.
const BRAIN_MODE: "llm" | "opencode" =
  (process.env.SCHOOL_BRAIN as "llm" | "opencode" | undefined) ?? (isBrainConfigured() ? "llm" : "opencode");
const brainHistory: BrainMessage[] = [];

type ServerEvent =
  | { type: "assistant-delta"; text: string }
  | { type: "assistant-done" }
  | { type: "tool-status"; text: string }
  | { type: "permission"; requestID: string; action: string; resources: string[]; message: string }
  | { type: "permission-resolved"; requestID: string; reply: string }
  | { type: "notice"; text: string }
  | { type: "status"; text: string }
  | { type: "download"; job: VideoJob };

const clients = new Set<ServerResponse>();

// M7 no-secrets constraint: every payload that leaves this bridge toward a
// browser (or the test driver) is scrubbed of handle-like values first. Any
// 64-hex string (submission handles, sha256 field/token hashes) is replaced
// before serialization. Applied at the single egress points: emit() for SSE
// and json() for every HTTP response body.
const HANDLE_LIKE = /\b[0-9a-f]{64}\b/g;
const SCRUBBED = "[hidden]";

function scrubJson(value: unknown): string {
  return JSON.stringify(value).replace(HANDLE_LIKE, SCRUBBED);
}

function emit(event: ServerEvent): void {
  const payload = `data: ${scrubJson(event)}\n\n`;
  for (const res of clients) res.write(payload);
}

// --------------------------------------------------------------------------
// OpenCode service + session (one session with the school-help agent, in this
// project directory so opencode.jsonc, the MCP server and the agent apply).
// --------------------------------------------------------------------------

type ServerClient = ReturnType<typeof OpenCode.make>;
let client: ServerClient | null = null;
let sessionID = "";
let sessionPending: Promise<{ client: ServerClient; sessionID: string }> | null = null;

async function ensureSession(): Promise<{ client: ServerClient; sessionID: string }> {
  if (client && sessionID) return { client, sessionID };
  // In-flight memo: concurrent first requests (SSE pump + first message)
  // must create exactly ONE session, never two.
  if (!sessionPending) {
    sessionPending = createSession().finally(() => {
      sessionPending = null;
    });
  }
  return await sessionPending;
}

async function createSession(): Promise<{ client: ServerClient; sessionID: string }> {
  // discover or start the local background service (client guide)
  const endpoint = await Service.ensure();
  const c: ServerClient = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
  client = c;

  // create or reuse ONE session
  if (existsSync(SESSION_FILE)) {
    const saved = readFileSync(SESSION_FILE, "utf8").trim();
    if (saved) {
      try {
        await (c as any).session.get({ sessionID: saved });
        sessionID = saved;
      } catch {
        sessionID = ""; // stale id; create a new session below
      }
    }
  }
  if (!sessionID) {
    const created = await (c as any).session.create({
      agent: AGENT,
      location: { directory: PROJECT_ROOT },
    });
    sessionID = created.id;
    writeFileSync(SESSION_FILE, sessionID, "utf8");
  }
  return { client: c, sessionID };
}

/** SessionStatus via the EXISTING MCP tool over stdio (the bridge never
 *  touches the school site itself). Canary line is read from the last report. */
async function runStatusText(): Promise<string> {
  return await new Promise<string>((resolve) => {
    // Same spawn command as opencode.jsonc mcp.servers.school (dist entry).
    const child = spawn("node", ["dist/mcp/server.js"], {
      cwd: PROJECT_ROOT,
      stdio: ["pipe", "pipe", "ignore"],
    });
    let out = "";
    let buf = "";
    let sentInit = false;
    const done = (text: string): void => {
      try {
        child.kill();
      } catch {
        // already gone
      }
      resolve(text);
    };
    const timer = setTimeout(() => done(out || "status unavailable (timed out)"), 60_000);
    child.stdout.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg: { result?: { content?: Array<{ text?: string }> }; id?: number };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 1 && !sentInit) {
          sentInit = true;
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "sessionStatus", arguments: {} } })}\n`,
          );
        }
        if (msg.id === 2) {
          out = (msg.result?.content ?? []).map((c) => c.text ?? "").join("\n");
          clearTimeout(timer);
          done(appendCanary(out));
        }
      }
    });
    child.on("error", () => {
      clearTimeout(timer);
      done("status unavailable (could not start the school MCP server)");
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "chat-bridge", version: "0.1.0" } } })}\n`,
    );
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  });
}

function appendCanary(statusText: string): string {
  try {
    const logs = join(PROJECT_ROOT, "logs");
    const files = existsSync(logs)
      ? readdirSync(logs)
          .filter((f) => f.startsWith("canary-report-"))
          .sort()
      : [];
    const last = files[files.length - 1];
    if (!last) return `${statusText}\ncanary last result: not available yet`;
    const content = readFileSync(join(logs, last), "utf8");
    const line = content.split(/\r?\n/).reverse().find((l) => l.startsWith("RESULT:")) ?? "unknown";
    return `${statusText}\ncanary last result (${last.replace("canary-report-", "").replace(".log", "")}): ${line.replace("RESULT: ", "")}`;
  } catch {
    return `${statusText}\ncanary last result: not available`;
  }
}

// --------------------------------------------------------------------------
// Event pump: one subscription for the session, forwarded to the browser.
// --------------------------------------------------------------------------

let pumping = false;

async function pumpEvents(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    for (;;) {
      const { client: c, sessionID: sid } = await ensureSession();
      try {
        // Live-only subscription (client guide "Stream events"): on connect the
        // server.connected marker arrives, which we use to resync pending
        // permission requests since there is no replay.
        for await (const event of (c as any).event.subscribe({
          types: [
            "server.connected",
            "session.text.delta",
            "session.text.ended",
            "session.idle",
            "session.tool.called",
            "session.tool.success",
            "session.tool.failed",
            "permission.asked",
            "permission.replied",
          ],
        })) {
          const type = String(event?.type ?? "");
          const data = (event?.data ?? {}) as Record<string, unknown>;
          if (data.sessionID && data.sessionID !== sid) continue;
          switch (type) {
            case "server.connected": {
              try {
                const pending = await (c as any).permission.list({ sessionID: sid });
                for (const req of pending ?? []) {
                  emit({
                    type: "permission",
                    requestID: String(req.id),
                    action: String(req.action ?? "unknown"),
                    resources: (req.resources ?? []).map(String),
                    message: String(req.message ?? ""),
                  });
                }
              } catch {
                // no pending permissions resync possible; ignore
              }
              break;
            }
            case "session.text.delta":
              emit({ type: "assistant-delta", text: String(data.delta ?? "") });
              break;
            case "session.text.ended":
              emit({ type: "assistant-done" });
              break;
            case "session.idle":
              emit({ type: "assistant-done" });
              break;
            case "session.tool.called":
              // The event payload carries no tool name (verified against the
              // generated SessionToolCalled type), so the status stays generic
              // and honest rather than inventing a name.
              emit({ type: "tool-status", text: "a school tool is running; its result appears in the answer" });
              break;
            case "session.tool.success":
            case "session.tool.failed": {
              // SESSION_EXPIRED friendly message (never raw tool dumps)
              const raw = JSON.stringify(data);
              if (raw.includes("SESSION_EXPIRED")) {
                emit({
                  type: "notice",
                  text: "Your school login has expired. Please run npm run login in the project folder, then ask me again.",
                });
              }
              // A declined permission aborts the whole step (the service ends
              // the turn with "Step interrupted" and never sends session.idle),
              // so without this the box would stay busy forever after Decline.
              if (/declined/i.test(raw)) {
                emit({
                  type: "notice",
                  text: "You declined that tool call, so nothing ran. Ask me again if you change your mind.",
                });
                emit({ type: "assistant-done" }); // re-enable the input box
              }
              break;
            }
            case "permission.asked": {
              emit({
                type: "permission",
                requestID: String(data.id ?? ""),
                action: String(data.action ?? "unknown"),
                resources: ((data.resources as string[] | undefined) ?? []).map(String),
                message: String(data.message ?? ""),
              });
              break;
            }
            case "permission.replied":
              emit({
                type: "permission-resolved",
                requestID: String(data.requestID ?? ""),
                reply: String(data.reply ?? ""),
              });
              break;
            default:
              break;
          }
        }
      } catch {
        // subscription ended (source failure); the docs say subscriptions are
        // live-only with no auto-reconnect, so re-subscribe after a pause.
        emit({ type: "notice", text: "Connection to the assistant was interrupted; reconnecting..." });
        await new Promise((r) => setTimeout(r, 1500));
      }
    }
  } finally {
    pumping = false;
  }
}

// --------------------------------------------------------------------------
// HTTP endpoints (127.0.0.1 only).
// --------------------------------------------------------------------------

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
};

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(scrubJson(body));
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    return {};
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${LOCAL_URL_HOST}:${PORT}`);
  try {
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      res.writeHead(200, { "Content-Type": MIME[".html"] });
      res.end(readFileSync(join(CHAT_DIR, "index.html")));
      return;
    }
    if (req.method === "GET" && (url.pathname === "/style.css" || url.pathname === "/app.js")) {
      const file = url.pathname.slice(1);
      res.writeHead(200, { "Content-Type": MIME[extname(file)] ?? "text/plain" });
      res.end(readFileSync(join(CHAT_DIR, file)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      res.write("data: {\"type\":\"status\",\"text\":\"connected\"}\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      if (BRAIN_MODE === "opencode") void pumpEvents();
      return;
    }
    if (req.method === "POST" && url.pathname === "/message") {
      const body = await readBody(req);
      const text = String(body.text ?? "").trim();
      if (!text) return json(res, 400, { ok: false, error: "empty message" });
      // Optional per-user model key (chat settings): used for THIS message only,
      // forwarded straight to the provider and never stored or echoed back.
      const userKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";
      const userModel = typeof body.model === "string" ? body.model.trim() : "";
      if (BRAIN_MODE === "llm") {
        // Hosted brain: server-side tool loop, same SSE event shapes the
        // browser already renders. Text unchanged (literal-yes protocol).
        void runBrainTurn(brainHistory, text, {
          onTool: (name) =>
            emit({ type: "tool-status", text: `${name} is running; its result appears in the answer` }),
        }, { apiKey: userKey, model: userModel })
          .then((answer) => {
            if (answer) emit({ type: "assistant-delta", text: answer });
            emit({ type: "assistant-done" });
          })
          .catch((err: unknown) => {
            emit({
              type: "notice",
              text: `The assistant could not run that message: ${err instanceof Error ? err.message : String(err)}`,
            });
            emit({ type: "assistant-done" });
          });
        return json(res, 202, { ok: true });
      }
      const { client: c, sessionID: sid } = await ensureSession();
      // The prompt text is passed through UNCHANGED and never altered: the
      // literal-yes protocol depends on the user's own words (the box must
      // never auto-fill or script a yes).
      void (c as any).session.prompt({ sessionID: sid, text }).catch((err: unknown) => {
        emit({ type: "notice", text: `The assistant could not run that message: ${err instanceof Error ? err.message : String(err)}` });
      });
      return json(res, 202, { ok: true });
    }
    if (req.method === "POST" && url.pathname === "/permission") {
      const body = await readBody(req);
      const requestID = String(body.requestID ?? "");
      const decision = String(body.decision ?? "");
      // HARD GATE: only the one-time allow or a rejection can ever be sent.
      // "always" is intentionally unreachable from this UI and this server.
      if (decision !== "once" && decision !== "reject") {
        return json(res, 400, { ok: false, error: "decision must be once or reject" });
      }
      if (BRAIN_MODE === "llm") {
        // No OpenCode permission layer in hosted-brain mode: write gates are
        // the in-chat literal-yes protocol enforced in src/brain/agent.ts.
        return json(res, 200, { ok: false, error: "no pending permission in hosted-brain mode; type yes in chat to confirm" });
      }
      const { client: c, sessionID: sid } = await ensureSession();
      await (c as any).permission.reply({ sessionID: sid, requestID, decision });
      return json(res, 200, { ok: true, decision });
    }
    if (req.method === "GET" && url.pathname === "/status") {
      const text = await runStatusText();
      // Ground truth about which brain is live — a model's self-reported name
      // is unreliable (models misname themselves from training data).
      const brain =
        BRAIN_MODE === "llm"
          ? `brain: hosted LLM (${BRAIN_DESCRIPTION})`
          : "brain: OpenCode fallback (local service; no hosted key)";
      return json(res, 200, { ok: true, text: `${text}\n${brain}` });
    }
    // Attempt questions (M9): the first read follows the site's own
    // start/continue button through the saved session (no browser); pages
    // after that are plain GET reads. Nothing is answered or submitted from
    // here — chat answers live only in the browser's local attempt state.
    // `start=1` posts whatever start/continue button the quiz page offers
    // (used by the chat's "Start new attempt" card); Moodle decides.
    if (req.method === "GET" && url.pathname === "/quiz-attempt") {
      const cmid = Number(url.searchParams.get("cmid"));
      const pageParam = url.searchParams.get("page");
      const start = url.searchParams.get("start") === "1";
      if (!Number.isSafeInteger(cmid) || cmid < 1) {
        return json(res, 400, { ok: false, error: "cmid must be a positive whole number" });
      }
      const release = await acquireSchoolAccountLock("chat-quiz-attempt");
      try {
        let attemptId = openAttempts.get(cmid);
        let page: AttemptPage | undefined;
        if (pageParam === null || !attemptId) {
          page = start ? await openQuizAttempt(cmid, true) : await continueQuizAttempt(cmid);
          attemptId = page.attemptId;
          openAttempts.set(cmid, attemptId);
        }
        if (pageParam !== null) {
          const wanted = Number(pageParam);
          if (!Number.isSafeInteger(wanted) || wanted < 1) {
            return json(res, 400, { ok: false, error: "page must be 1 or more" });
          }
          page = await readAttemptPage(cmid, attemptId, wanted - 1);
        }
        if (!page) throw new Error("No attempt page to show.");
        return json(res, 200, {
          ok: true,
          text: formatAttemptPage(page),
          pageNo: page.pageNo,
          pageCount: page.pageCount,
          // Structured payload for the chat's Continue Attempt box.
          attempt: {
            attemptId: page.attemptId,
            title: page.title,
            pageNo: page.pageNo,
            pageCount: page.pageCount,
            questions: page.questions,
            nav: page.nav,
            // Whole seconds only when the site printed a readable countdown;
            // null (not 0) means "no timer shown".
            timeLeftSeconds: parseTimeLeftSeconds(page.timeLeftText),
          },
        });
      } catch (err) {
        openAttempts.delete(cmid);
        const message = err instanceof Error ? err.message : String(err);
        return json(res, 200, { ok: false, text: `Could not show the questions: ${message}` });
      } finally {
        release();
      }
    }
    // Downloads (M10): only on an explicit /download command from the user.
    // Single file: one URL. Bulk: plan first (nothing downloaded), then run
    // only after the user presses Confirm on that plan.
    if (req.method === "POST" && url.pathname.startsWith("/download")) {
      const body = await readBody(req);
      const release = await acquireSchoolAccountLock("chat-download");
      try {
        if (url.pathname === "/download") {
          const target = String(body.url ?? "").trim();
          // A "(PDF)" lesson page link resolves to the document it embeds.
          const fileUrl = /\/mod\/(page|url)\/view\.php/.test(target) ? await resolveDocumentUrl(target) : target;
          return json(res, 200, { ok: true, text: formatDownload(await downloadMaterial(fileUrl)) });
        }
        if (url.pathname === "/download-plan") {
          const kind = String(body.kind ?? "");
          if (kind !== "pdf" && kind !== "video") return json(res, 400, { ok: false, error: "kind must be pdf or video" });
          const plan = await planBulkDownload(String(body.course ?? ""), kind);
          const planId = randomUUID();
          bulkPlans.set(planId, { at: Date.now(), plan });
          return json(res, 200, { ok: true, text: formatPlan(plan), planId, count: plan.items.length, kind });
        }
        if (url.pathname === "/download-run") {
          const planId = String(body.planId ?? "");
          const entry = bulkPlans.get(planId);
          bulkPlans.delete(planId); // a plan can be confirmed once
          if (!entry || Date.now() - entry.at > PLAN_TTL_MS) {
            return json(res, 200, { ok: false, text: "That download list expired. Ask again to get a fresh list." });
          }
          if (entry.plan.kind === "video") {
            const path = saveVideoLinks(entry.plan);
            return json(res, 200, { ok: true, text: `Saved the video link list: ${path}` });
          }
          return json(res, 200, { ok: true, text: formatRun(await runBulkPdfs(entry.plan)) });
        }
        return json(res, 404, { ok: false, error: "not found" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return json(res, 200, { ok: false, text: `Download failed: ${message}` });
      } finally {
        release();
      }
    }
    // Video download (owner feature 2026-12-07): resolves the activity's real
    // media address (Vimeo config -> HLS -> ffmpeg mux, or a direct school
    // file) and saves it under MIVA_Downloads. The job runs asynchronously
    // and streams progress as `download` SSE events; /video-status reports
    // the current state (also used by the box to restore a running job's
    // progress line after a refresh). GET-only school reads happen inside
    // downloadVideoByCmid under the school-account lock; this route holds
    // NO lock while the download runs.
    if (req.method === "POST" && url.pathname === "/video") {
      const body = await readBody(req);
      const cmid = Number(body.cmid);
      const qualityRaw = body.quality;
      const quality =
        qualityRaw === undefined || qualityRaw === null || qualityRaw === ""
          ? null
          : Number(qualityRaw);
      if (!Number.isSafeInteger(cmid) || cmid < 1) {
        return json(res, 400, { ok: false, error: "cmid must be a positive whole number" });
      }
      if (quality !== null && (!Number.isSafeInteger(quality) || quality < 1)) {
        return json(res, 400, { ok: false, error: "quality must be a positive whole number of pixels (e.g. 720)" });
      }
      if (activeVideoJob && activeVideoJob.status === "running") {
        return json(res, 200, {
          ok: false,
          error: `A video download is already running (activity ${activeVideoJob.cmid}, ${activeVideoJob.percent}%). Wait for it to finish.`,
        });
      }
      const job: VideoJob = {
        jobId: randomUUID(),
        cmid,
        quality,
        status: "running",
        phase: "resolve",
        percent: 0,
        detail: "queued",
        startedAt: Date.now(),
      };
      videoJobs.set(job.jobId, job);
      activeVideoJob = job;
      emit({ type: "download", job: { ...job } });
      void (async () => {
        try {
          const result = await downloadVideoByCmid(String(cmid), {
            quality: quality ?? undefined,
            onProgress: (p) => {
              job.phase = p.phase;
              job.percent = p.percent;
              job.detail = p.detail ?? "";
              emit({ type: "download", job: { ...job } });
            },
          });
          job.status = "done";
          job.phase = "save";
          job.percent = 100;
          job.detail = "saved";
          job.finishedAt = Date.now();
          job.result = {
            path: result.path,
            filename: result.filename,
            bytes: result.bytes,
            quality: result.quality,
            title: result.title,
            sourceUrl: result.sourceUrl,
          };
        } catch (err) {
          job.status = "failed";
          job.finishedAt = Date.now();
          job.error = err instanceof Error ? err.message : String(err);
        } finally {
          emit({ type: "download", job: { ...job } });
          if (activeVideoJob === job) activeVideoJob = null;
        }
      })();
      return json(res, 200, {
        ok: true,
        jobId: job.jobId,
        text: `Downloading the video for activity ${cmid}... progress appears below.`,
      });
    }
    if (req.method === "GET" && url.pathname === "/video-status") {
      const jobs = [...videoJobs.values()].slice(-5).reverse().map((j) => ({ ...j }));
      return json(res, 200, { ok: true, jobs });
    }
    // Local drafts (M9): typed by the student, stored in .data/drafts.json,
    // never sent to MIVA and never passed to the assistant.
    if (req.method === "GET" && url.pathname === "/drafts") {
      return json(res, 200, { ok: true, drafts: listDrafts() });
    }
    if (req.method === "POST" && url.pathname === "/draft") {
      const body = await readBody(req);
      const kind = String(body.kind ?? "");
      if (kind !== "quiz" && kind !== "forum") return json(res, 400, { ok: false, error: "kind must be quiz or forum" });
      const cmid = Number(body.cmid);
      const text = String(body.text ?? "");
      try {
        const draft = saveDraft(kind, cmid, text);
        return json(res, 200, { ok: true, draft: draft ?? null });
      } catch (err) {
        return json(res, 400, { ok: false, error: err instanceof Error ? err.message : String(err) });
      }
    }
    // Read-only school views (M9). The UI sends /quiz <cmid> and /forum <cmid>
    // here directly, so they never reach the model. Both tools only GET pages.
    if (req.method === "GET" && url.pathname === "/school") {
      const kind = url.searchParams.get("kind");
      const cmid = Number(url.searchParams.get("cmid"));
      if (!Number.isSafeInteger(cmid) || cmid < 1) {
        return json(res, 400, { ok: false, error: "cmid must be a positive whole number" });
      }
      const release = await acquireSchoolAccountLock(`chat-${kind}`);
      try {
        if (kind === "quiz") {
          const report = await getQuizStatus(cmid);
          return json(res, 200, {
            ok: true,
            text: formatQuizStatus(report),
            canContinue: report.actionLabel === CONTINUE_LABEL,
            // For the chat's Continue Attempt card: the site's own button label
            // (undefined when the quiz offers no start/continue action) and the
            // quiz title.
            actionLabel: report.actionLabel ?? null,
            title: report.title,
          });
        }
        if (kind === "forum") {
          const limit = Number(url.searchParams.get("limit") ?? DEFAULT_POST_LIMIT);
          return json(res, 200, { ok: true, text: formatForumThread(await getForumThread(cmid, limit)) });
        }
        return json(res, 400, { ok: false, error: "kind must be quiz or forum" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return json(res, 200, { ok: false, text: `Could not load that: ${message}` });
      } finally {
        release();
      }
    }
    json(res, 404, { ok: false, error: "not found" });
  } catch (err) {
    json(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

function openBrowser(url: string): void {
  // Open the default browser through cmd start (Windows). No direct exe
  // path is used, so paths with spaces (this user name has one) cannot
  // break the command.
  try {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
  } catch {
    console.log(`Open ${url} in your browser.`);
  }
}

// EADDRINUSE self-probe uses loopback even when bound to all interfaces.
server.on("error", (err: NodeJS.ErrnoException) => {
  const url = `http://${LOCAL_URL_HOST}:${PORT}`;
  if (err.code === "EADDRINUSE") {
    // Something already listens on the box port. If it IS our own chat box,
    // treat this as "already running": open the browser to the existing box
    // and exit cleanly instead of crashing with a raw stack trace.
    // Probe the front page (instant) rather than /status (which warms up the
    // brain and can take several seconds).
    fetch(url, { signal: AbortSignal.timeout(4000) })
      .then((res) => res.text())
      .then((html) => {
        if (html.includes("<title>MIVA Help</title>")) {
          console.log("The chat box is already running. Opening it...");
          if (process.argv.includes("--open")) openBrowser(url);
          else console.log(url);
          process.exit(0);
        }
        console.log(`Port ${PORT} is used by another program. Close it and run npm run chat again.`);
        process.exit(1);
      })
      .catch(() => {
        console.log(`Port ${PORT} is used by another program. Close it and run npm run chat again.`);
        process.exit(1);
      });
    return;
  }
  console.log("Could not start the chat box:");
  console.log(err.message);
  process.exit(1);
});

server.listen(PORT, BIND, () => {
  const url = `http://${LOCAL_URL_HOST}:${PORT}`;
  console.log(`School help chat box: ${url} (also reachable at http://<LAN-IP>:${PORT})`);
  console.log("LAN-exposed: bound to all interfaces, no authentication — trusted networks only.");
  console.log(
    BRAIN_MODE === "llm"
      ? `Brain: hosted LLM (${BRAIN_DESCRIPTION}); users need no OpenCode or model account.`
      : "The assistant runs in OpenCode with the school-help agent; nothing here talks to the school site directly.",
  );
  if (process.argv.includes("--open")) openBrowser(url);
});
