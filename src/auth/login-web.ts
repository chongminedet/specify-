/**
 * In-app MIVA login (multi-user): the student types their MIVA email + password
 * ONCE in the chat box; this module drives the real CAS login in a headless
 * browser and keeps ONLY the resulting session (cookies, SIS JWT, sesskey).
 *
 * Hard constraint 5 (secrets): the password is passed straight into the form
 * fill and then dropped — it is NEVER stored, written to disk, or logged, not
 * even hashed. Error messages never echo it. The saved session lives in the
 * per-user session store (.data/app.sqlite, scoped by user-context).
 *
 * Selectors come from src/selectors.ts ONLY (VERIFIED slots: the live CAS
 * form render of 2026-12-16 and the captured SIS verify-code component).
 *
 * Flow (from the real CAS page + captured SIS login component):
 *   1. goto CAS login URL (login-once.ts rules: no query-string logging)
 *   2. fill email/password, click Login
 *   3. if the email verification-code step appears (input[name="code"]),
 *      the caller surfaces a code prompt and completes via submitLoginCode()
 *   4. otherwise wait for the verified logout marker (auth.logoutLink),
 *      settle, then import the storage state into the user's store
 */
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { PROJECT_ROOT, baseUrl, loginPath, originAndPath } from "../lib/config.js";
import { ensureDataDir, stateFile, storageStatePath } from "../lib/data.js";
import { importAuthFile, setSesskey } from "./store.js";
import { requireSelector } from "../selectors.js";

const SETTLE_MS = 2_000;
const STEP_TIMEOUT_MS = 45_000;
// The real CAS -> Moodle chain is several redirects over a slow network. A
// fixed 3 s wait lost that race once (browser already on the dashboard, check
// ran before the page rendered) — poll patiently instead.
const CONFIRM_TIMEOUT_MS = 45_000;
const POLL_MS = 750;
// Post-submit polling (mirrors login-once.ts): the CAS -> LMS redirect chain
// alone takes ~4-5 s live, and the dashboard DOM may not be ready the moment
// the URL changes. A single fixed 3 s check here produced false failures with
// the browser already sitting on the logged-in courses page (seen live
// 2026-12-17) — the session was valid but got thrown away.
const POLL_INTERVAL_MS = 1_000;
const LOGIN_POLL_MS = 25_000;

const fixturesPortalDir = join(PROJECT_ROOT, "fixtures", "portal");

function loginUrl(): string {
  const lp = loginPath();
  if (/^https?:\/\//i.test(lp)) return lp;
  return new URL(lp, `${baseUrl()}/`).toString();
}

function extractSesskey(html: string): string | undefined {
  const patterns = [
    /["']?sesskey["']?\s*[:=]\s*["']([a-zA-Z0-9]+)["']/i,
    /[?&]sesskey=([a-zA-Z0-9]+)/i,
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

function onLoginRoute(urlLike: string): boolean {
  const u = new URL(urlLike);
  const p = u.pathname.toLowerCase();
  return p === "/login" || p.startsWith("/login/") || p === "/cas" || p.startsWith("/cas/") || u.search.includes("authCASattras");
}

async function dashboardReached(page: Page): Promise<boolean> {
  if (onLoginRoute(page.url())) return false;
  // Two VERIFIED signals (src/selectors.ts): the body page class is
  // server-rendered and present early; the logout link can lag behind in a
  // JS-rendered user menu — that lag once made a SUCCESSFUL login look
  // failed (page was /my/courses.php but the message said "check your
  // password"). Either confirmed marker counts; never invent selectors.
  for (const slot of ["auth.logoutLink", "SEL.dashboard.marker"]) {
    try {
      if ((await page.$(requireSelector(slot))) !== null) return true;
    } catch {
      // try the next marker
    }
  }
  return false;
}

/**
 * Poll until the login resolves: confirmed dashboard, the email-code step,
 * or (last resort) budget exhausted. A final re-check closes the gap where
 * the marker appears between the last poll and the timeout.
 */
async function waitForOutcome(page: Page): Promise<"dashboard" | "code" | "timeout"> {
  const codeSel = requireSelector("login.verifyCodeInput");
  const started = Date.now();
  while (Date.now() - started <= CONFIRM_TIMEOUT_MS) {
    try {
      if (await dashboardReached(page)) return "dashboard";
      if ((await page.$(codeSel)) !== null) return "code";
    } catch {
      // navigation raced the check (or the browser blinked); keep polling
    }
    await page.waitForTimeout(POLL_MS);
  }
  try {
    if (await dashboardReached(page)) return "dashboard";
  } catch {
    // fall through
  }
  return "timeout";
}

function safeUrl(page: Page): string {
  try {
    return page.url();
  } catch {
    return "about:blank";
  }
}

/**
 * Diagnostic capture of a failed attempt: the page exactly as the browser
 * left it, saved under fixtures/portal/ (same rule as the CLI's timeout
 * capture — on disk only, never printed; hard constraint 5: fill() sets the
 * password as a DOM property, which page.content() does not serialize).
 */
async function captureFailure(page: Page, name: string): Promise<void> {
  try {
    mkdirSync(fixturesPortalDir, { recursive: true });
    writeFileSync(join(fixturesPortalDir, name), await page.content(), "utf8");
  } catch {
    // best-effort: a broken page must not mask the real error message
  }
}

/** One pending login per user; holds the browser until the code step finishes. */
interface PendingLogin {
  browser: Browser;
  context: BrowserContext;
  page: Page;
}
const pendingLogins = new Map<string, PendingLogin>();

async function launch(): Promise<Browser> {
  // Container-safe flags (Render/Docker): /dev/shm is tiny inside containers,
  // which makes Chromium render BLANK pages so the login form never appears
  // (the waitForSelector timeout of 2026-12-19). --no-sandbox because the
  // container runs as root. Harmless on Windows/local.
  const args = ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"];
  try {
    return await chromium.launch({ headless: true, args });
  } catch {
    // fall through to system channels (same order as login-once.ts)
  }
  for (const channel of ["msedge", "chrome"] as const) {
    try {
      return await chromium.launch({ headless: true, channel, args });
    } catch {
      // try the next channel
    }
  }
  throw new Error("No browser could be started (install Chromium: npx playwright install chromium)");
}

export type LoginOutcome =
  | { status: "ok"; cookies: number; localStorage: number }
  | { status: "need_code" } // email verification code sent; call submitLoginCode
  | { status: "failed"; message: string };

/**
 * Step 1: credentials in, session (or a code prompt) out. The password never
 * leaves this function's scope. Output is plain text; nothing is logged.
 */
export async function startMivaLogin(userId: string, email: string, password: string): Promise<LoginOutcome> {
  const browser = await launch();
  let context: BrowserContext | undefined;
  try {
    context = await browser.newContext();
    const page = await context.newPage();
    // The CAS chain (LMS -> CAS gateway -> form) can bounce several times on
    // slow networks. page.fill() waits for navigation to FINISH first and
    // times out mid-chain ("3x waiting for navigation to finish" - the error
    // of 2026-12-18). Fix: don't wait for the chain to settle; wait for the
    // FORM ITSELF to appear (a polled DOM check), then fill it.
    await page.goto(loginUrl(), { waitUntil: "commit", timeout: STEP_TIMEOUT_MS });

    const emailSel = requireSelector("login.usernameInput");
    const passSel = requireSelector("login.passwordInput");
    const submitSel = requireSelector("login.submit");

    try {
      await page.waitForSelector(emailSel, { timeout: 60_000 });
    } catch {
      // Say exactly what the browser SAW, so the next failure is diagnosed
      // instead of guessed at: a bot-check / "access denied" title means the
      // school site is rejecting this server's network; a near-blank page
      // means the browser is starving (small container).
      const title = await page.title().catch(() => "unknown");
      throw new Error(
        `the login form never appeared (page: ${originAndPath(page.url())}, title: "${title}"). ` +
          "If the title is a bot-check or 'access denied', the school site is blocking this server's network.",
      );
    }
    await page.fill(emailSel, email);
    await page.fill(passSel, password); // used once; never stored or logged
    await page.click(submitSel);

    // Poll: either the verification-code step appears, or we land on the
    // dashboard. Both are checked every second until the window closes —
    // the code step can also arrive later than a single fixed wait sees.
    const codeSel = requireSelector("login.verifyCodeInput");
    const deadline = Date.now() + LOGIN_POLL_MS;
    for (;;) {
      if (await dashboardReached(page)) {
        return await finishLogin(browser, context, page);
      }
      const codeInput = await page.$(codeSel).catch(() => null);
      if (codeInput) {
        pendingLogins.set(userId, { browser, context, page });
        return { status: "need_code" };
      }
      if (Date.now() >= deadline) break;
      await page.waitForTimeout(POLL_INTERVAL_MS);
    }
    // Nothing recognized happened; report honestly (never echo credentials).
    // Capture the page first so a repeat failure can be diagnosed instead of
    // guessed at (saved to disk only, never printed — login-once.ts rules).
    await captureFailure(page, "login-failed-captured.html");
    // Honest failure text: only blame the password when we are still on the
    // login page. If the LMS responded but confirmation failed, say that.
    const where = page.url();
    const message = onLoginRoute(where)
      ? `Login did not complete (page: ${originAndPath(where)}). Check the email and password and try again.`
      : `The school page responded (page: ${originAndPath(where)}) but the login could not be confirmed. Nothing was saved — please try again.`;
    await context.close();
    await browser.close();
    return { status: "failed", message };
  } catch (err) {
    if (context) await context.close().catch(() => undefined);
    await browser.close().catch(() => undefined);
    const detail = err instanceof Error ? err.message : String(err);
    return {
      status: "failed",
      message:
        "Could not reach the school login page (it may be slow, busy, or blocking this server's network). " +
        "Try again in a minute. Details: " +
        detail.split("\n")[0],
    };
  }
}

/**
 * Step 2 (only when startMivaLogin said need_code): submit the emailed code.
 */
export async function submitLoginCode(userId: string, code: string): Promise<LoginOutcome> {
  const pending = pendingLogins.get(userId);
  if (!pending) {
    return { status: "failed", message: "No login is waiting for a code. Start the login again." };
  }
  try {
    const codeSel = requireSelector("login.verifyCodeInput");
    const submitSel = requireSelector("login.verifySubmit");
    await pending.page.fill(codeSel, code);
    await pending.page.click(submitSel);
    // Same polling as step 1: the redirect after Verify can outlast a single
    // fixed wait (CAS -> LMS chain is ~4-5 s live).
    const deadline = Date.now() + LOGIN_POLL_MS;
    while (!(await dashboardReached(pending.page)) && Date.now() < deadline) {
      await pending.page.waitForTimeout(POLL_INTERVAL_MS);
    }
    if (await dashboardReached(pending.page)) {
      return await finishLogin(pending.browser, pending.context, pending.page);
    }
    pendingLogins.delete(userId);
    await captureFailure(pending.page, "login-failed-captured.html");
    await pending.context.close();
    await pending.browser.close();
    return { status: "failed", message: "That code was not accepted. Start the login again." };
  } catch (err) {
    pendingLogins.delete(userId);
    await pending.context.close().catch(() => undefined);
    await pending.browser.close().catch(() => undefined);
    return { status: "failed", message: err instanceof Error ? err.message : String(err) };
  }
}

/** Shared tail: settle, capture state, import into the per-user store. */
async function finishLogin(browser: Browser, context: BrowserContext, page: Page): Promise<LoginOutcome> {
  await page.waitForTimeout(SETTLE_MS); // session-ID rotation settles (decisions.md §5)
  const dashboardHtml = await page.content();
  // Diagnostic capture only; stays on disk, never printed (login-once.ts rules).
  try {
    mkdirSync(fixturesPortalDir, { recursive: true });
    writeFileSync(join(fixturesPortalDir, "dashboard-captured.html"), dashboardHtml, "utf8");
  } catch {
    // best-effort
  }
  const authPath = storageStatePath();
  await context.storageState({ path: authPath });
  const imported = importAuthFile(authPath); // per-user via currentUserId()
  unlinkSync(authPath);
  const sesskey = extractSesskey(dashboardHtml);
  if (sesskey) setSesskey(sesskey);
  // The User-Agent captured from THIS browser session is what every later
  // fetch read reuses verbatim (login-once.ts rule). Without this file the
  // school reads fail on a fresh server — the web login must write it too.
  try {
    const userAgent = await page.evaluate(() => navigator.userAgent);
    writeFileSync(stateFile("user-agent.txt"), `${userAgent}\n`, "utf8");
  } catch {
    // best-effort; reads will fail with a clear "no captured User-Agent" error
  }
  // The dashboard URL reached after login — every school tool reads this
  // (dashboard-url.txt). The web login must write it exactly like
  // login-once.ts does; without it tools say "no dashboard URL recorded"
  // and the AI told web students to run `npm run login` (bug of 2026-12-19).
  // originAndPath strips query strings (secrets rule).
  try {
    writeFileSync(stateFile("dashboard-url.txt"), `${originAndPath(page.url())}\n`, "utf8");
  } catch {
    // best-effort; reads will fail with a clear "no dashboard URL" error
  }
  await context.close();
  await browser.close();
  return { status: "ok", cookies: imported.cookies, localStorage: imported.localStorage };
}

/** Cleanup for shutdown paths. */
export async function closePendingLogins(): Promise<void> {
  for (const [id, p] of pendingLogins) {
    pendingLogins.delete(id);
    await p.context.close().catch(() => undefined);
    await p.browser.close().catch(() => undefined);
  }
}

/** For CLI parity with login-once: the fixtures dir name in messages. */
export function fixturesNote(): string {
  return `fixtures/portal/${basename("dashboard-captured.html")}`;
}

void ensureDataDir;
