/**
 * M1 login-once — the ONLY place a browser is used (hard constraint 2).
 *
 * Flow: open a headed browser at the school login page, let the USER complete
 * the login (this program never types or reads passwords), poll until the
 * dashboard is reached, then write the Playwright storageState to a transient
 * file under .data/, import it into .data/app.sqlite (cookies + the SIS JWT),
 * capture the Moodle sesskey into the store, delete the transient file,
 * capture the post-login HTML into fixtures/portal/ for selector verification,
 * capture the exact desktop User-Agent for later fetch reads, and lock the
 * transient file down with icacls while it exists (the approved chmod 600
 * equivalent — PM ruling Q7, 2026-11-22).
 *
 * Dashboard detection (PM fix 2026-11-24, after the first live run showed the
 * title anchor was the PRE-auth login page title and could never prove
 * post-login state):
 *  - GATE: the browser has left the login route AND the VERIFIED auth marker
 *    (auth.logoutLink in src/selectors.ts, PM-verified against the real
 *    post-login HTML) is present in the DOM. Selectors come from the registry
 *    via requireSelector only — never a literal in this file.
 *  - The rendered page title is printed during polling and in the summary as
 *    INFORMATIONAL output only; the gate does not depend on any title.
 *  - The captured post-login HTML is ALWAYS dumped to
 *    fixtures/portal/dashboard-captured.html for selector verification.
 *
 * Hard constraints honored here:
 *  (1) plain-text output only;
 *  (2) browser for login ONLY — later reads use fetch + cheerio;
 *  (5) never log passwords or cookie values (this file never touches the
 *      password field and never prints page HTML or storageState contents);
 *  (7) selectors only from src/selectors.ts / verified config — never invented.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, join } from "node:path";
import { chromium, type Browser, type Page } from "playwright";
import {
  PROJECT_ROOT,
  baseUrl,
  dashboardMarker,
  loginPath,
  originAndPath,
} from "../lib/config.js";
import { ensureDataDir, stateFile, storageStatePath } from "../lib/data.js";
import { importAuthFile, setSesskey } from "./store.js";
import { requireSelector } from "../selectors.js";

const POLL_INTERVAL_MS = 2_000;
const PROGRESS_EVERY_MS = 15_000;
const LOGIN_TIMEOUT_MS = 600_000; // 10 minutes for the user to finish logging in
const SETTLE_MS = 2_000; // let post-login session-ID rotation settle before saving

const userAgentFile = stateFile("user-agent.txt");
const dashboardUrlFile = stateFile("dashboard-url.txt");
const fixturesPortalDir = join(PROJECT_ROOT, "fixtures", "portal");
const dashboardCapturedHtml = join(fixturesPortalDir, "dashboard-captured.html");
const dashboardTimeoutHtml = join(fixturesPortalDir, "dashboard-timeout-captured.html");

function loginUrl(): string {
  const lp = loginPath();
  if (/^https?:\/\//i.test(lp)) return lp;
  return new URL(lp, `${baseUrl()}/`).toString();
}

function normalizeTitle(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Moodle sesskey out of the post-login page HTML. Written to the session
 * store only (Phase 3 write calls need it); the value itself is a SECRET and
 * is never printed or logged (hard constraint 5).
 */
function extractSesskey(html: string): string | undefined {
  const patterns = [
    /["']?sesskey["']?\s*[:=]\s*["']([a-zA-Z0-9]+)["']/i, // M.cfg / JSON-ish
    /[?&]sesskey=([a-zA-Z0-9]+)/i, // link query form
  ];
  for (const re of patterns) {
    const m = re.exec(html);
    if (m?.[1]) return m[1];
  }
  return undefined;
}

/**
 * Is the browser still on a login route? Matched on the URL PATH only (the
 * CAS host "class..." itself contains "cas"). Patterns from docs/site-map.md.
 */
function onLoginRoute(urlLike: string): boolean {
  const u = new URL(urlLike);
  const p = u.pathname.toLowerCase();
  return (
    p === "/login" ||
    p.startsWith("/login/") ||
    p === "/cas" ||
    p.startsWith("/cas/") ||
    u.search.includes("authCASattras")
  );
}

/**
 * Has the authenticated dashboard been reached? (PM fix 2026-11-24.)
 * Gate: left the login route AND the VERIFIED auth marker is in the DOM.
 * The rendered title is returned either way for informational output only.
 */
async function dashboardReached(page: Page): Promise<{ reached: boolean; title: string }> {
  const title = normalizeTitle(await page.title());
  const marker = requireSelector("auth.logoutLink");
  let present = false;
  try {
    present = (await page.$(marker)) !== null;
  } catch {
    present = false;
  }
  return { reached: present && !onLoginRoute(page.url()), title };
}

async function launchHeaded(): Promise<{ browser: Browser; via: string }> {
  // 1) Playwright's pinned Chromium (1.65.1 -> chromium v1255) from the local
  //    cache — the normal path.
  try {
    return {
      browser: await chromium.launch({ headless: false }),
      via: "Playwright Chromium (local cache)",
    };
  } catch (err) {
    const why = err instanceof Error ? err.message.split("\n")[0] : String(err);
    console.error(
      `[login] Playwright Chromium unavailable (${why}); trying system browser channels.`,
    );
  }
  // 2) Fallback: system browsers through Playwright channels — no download
  //    needed (Edge 158.0.4370.33 / Chrome 157.0.8103.79 on this machine).
  for (const channel of ["msedge", "chrome"] as const) {
    try {
      return {
        browser: await chromium.launch({ headless: false, channel }),
        via: `system browser channel "${channel}"`,
      };
    } catch {
      // try the next channel
    }
  }
  throw new Error(
    "No browser could be started (cached Chromium, msedge and chrome all failed).\n" +
      "Install a browser or re-run: npx playwright install chromium — then: npm run login",
  );
}

function restrictToCurrentUser(filePath: string): void {
  const user = userInfo().username;
  // chmod 600 equivalent on Windows (PM ruling Q7, approved 2026-11-22):
  // remove inherited permissions, grant read/write to the current user only.
  execFileSync("icacls", [filePath, "/inheritance:r", "/grant:r", `${user}:(R,W)`], {
    windowsHide: true,
  });
  console.log(` Permissions: ${basename(filePath)} restricted to user "${user}" via icacls.`);
}

let openBrowser: Browser | undefined;

async function main(): Promise<void> {
  ensureDataDir(); // .data/ holds the SQLite store and the transient storageState
  const authPath = storageStatePath();
  const startUrl = loginUrl();
  const expected = normalizeTitle(dashboardMarker()) || "n/a";

  console.log("School Help Agent - one-time login (M1)");
  console.log(`Login page: ${originAndPath(startUrl)}`);
  console.log("A browser window will open. Complete the school login yourself.");
  console.log("This program never reads or logs your password (hard constraint 5).");
  console.log(
    `Waiting for the authenticated dashboard (info: expected landing title "${expected}"; gate: verified logout marker; timeout ${Math.round(LOGIN_TIMEOUT_MS / 1000)} s)...`,
  );

  const { browser, via } = await launchHeaded();
  openBrowser = browser;
  console.log(`Browser started via ${via}.`);

  const context = await browser.newContext(); // desktop User-Agent by default
  const page = await context.newPage();
  await page.goto(startUrl, { waitUntil: "domcontentloaded" });

  const startedAt = Date.now();
  let nextProgressAt = startedAt + PROGRESS_EVERY_MS;
  let dashboardSeen = false;
  let lastTitle = "";
  while (Date.now() - startedAt <= LOGIN_TIMEOUT_MS) {
    const { reached, title } = await dashboardReached(page);
    lastTitle = title;
    if (reached) {
      dashboardSeen = true;
      break;
    }
    if (Date.now() >= nextProgressAt) {
      // origin+path only: CAS URLs can carry one-time ticket tokens (secrets).
      console.log(
        `Still waiting for login to complete (${Math.round((Date.now() - startedAt) / 1000)} s elapsed; page title now: "${title}"; current page: ${originAndPath(page.url())})...`,
      );
      nextProgressAt = Date.now() + PROGRESS_EVERY_MS;
    }
    await page.waitForTimeout(POLL_INTERVAL_MS);
  }

  if (!dashboardSeen) {
    // Diagnostic capture so the user/PM can confirm the criterion against the
    // real page (never printed to the console — only saved to disk).
    let savedNote = "(not saved)";
    try {
      mkdirSync(fixturesPortalDir, { recursive: true });
      writeFileSync(dashboardTimeoutHtml, await page.content(), "utf8");
      savedNote = `fixtures/portal/${basename(dashboardTimeoutHtml)}`;
    } catch {
      savedNote = "(saving failed)";
    }
    console.log("Login was NOT detected in time. Plain-text next steps:");
    console.log(` Rendered page title at timeout: "${lastTitle}" (info only, expected "${expected}")`);
    console.log(` Current page: ${originAndPath(page.url())}`);
    console.log(` Page HTML saved for diagnosis: ${savedNote}`);
    console.log(` 1. Finish the login in the browser window, then re-run: npm run login`);
    console.log(" 2. If you DID reach the dashboard, the auth marker is wrong: send the PM the");
    console.log("    captured HTML above so the selector can be corrected. Never guess selectors.");
    await browser.close();
    openBrowser = undefined;
    process.exit(1);
  }

  // Post-login: allow any session-ID rotation to settle before saving state
  // (docs/decisions.md section 5: save storage state only after login completes
  // and session-ID rotation has occurred).
  await page.waitForTimeout(SETTLE_MS);

  // Query strings are dropped on purpose: CAS URLs can carry one-time ticket
  // tokens, which are secrets and are never persisted or logged.
  const dashboardUrl = originAndPath(page.url());
  const renderedTitle = normalizeTitle(await page.title());
  // Exact desktop UA from the login browser; reused verbatim by fetch reads
  // (never hardcode a moving Chrome version — docs/decisions.md section 5).
  const userAgent = await page.evaluate(() => navigator.userAgent);

  // ALWAYS dump the post-login HTML for selector verification (PM ruling
  // 2026-11-24; permitted by the brief's fixture-auto-capture provision).
  // The file may contain the student's own data — it stays on disk and is
  // never printed or logged (hard constraint 5).
  mkdirSync(fixturesPortalDir, { recursive: true });
  const dashboardHtml = await page.content();
  writeFileSync(dashboardCapturedHtml, dashboardHtml, "utf8");

  await context.storageState({ path: authPath }); // contains cookies — never logged
  restrictToCurrentUser(authPath);
  // V2 Phase 1: import into .data/app.sqlite, then delete the transient file so
  // SQLite is the single session store (user ruling 2026-11-26).
  const imported = importAuthFile(authPath);
  unlinkSync(authPath);
  const sesskey = extractSesskey(dashboardHtml);
  if (sesskey) setSesskey(sesskey);
  writeFileSync(userAgentFile, `${userAgent}\n`, "utf8");
  writeFileSync(dashboardUrlFile, `${dashboardUrl}\n`, "utf8");

  console.log("LOGIN OK - session saved.");
  console.log(` Time:            ${new Date().toISOString()}`);
  console.log(` Dashboard URL:   ${dashboardUrl}`);
  console.log(` Dashboard title: "${renderedTitle}" (info only, expected "${expected}") — please confirm`);
  console.log(` Post-login HTML: fixtures/portal/${basename(dashboardCapturedHtml)} (verify selectors against it)`);
  console.log(
    ` Session store:   .data/app.sqlite (${imported.cookies} cookies, ${imported.localStorage} localStorage entries; auth.json not used)`,
  );
  console.log(` Moodle sesskey:  ${sesskey ? "captured into the session store" : "not found on the dashboard page"}`);
  console.log(` User-Agent:      captured to ${basename(userAgentFile)} for later fetch reads`);
  console.log(" Next: run npm run m1:prove to fetch the dashboard and print its title.");

  await browser.close();
  openBrowser = undefined;
  process.exit(0);
}

main().catch((err: unknown) => {
  if (openBrowser) {
    void openBrowser.close().catch(() => undefined);
    openBrowser = undefined;
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
