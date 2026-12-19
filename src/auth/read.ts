/**
 * M1 read — authenticated fetch + cheerio reads with the session saved by
 * login-once. The browser is NEVER used here (hard constraint 2): reads go
 * out as plain HTTP with redirect:"manual", the exact login User-Agent, and a
 * Cookie header rebuilt per target URL from the SQLite session store
 * (.data/app.sqlite, RFC 6265).
 *
 * V2 Phase 1: cookies, the SIS JWT (localStorage) and the Moodle sesskey are
 * read from src/auth/store.ts; auth.json no longer exists after migration.
 *
 * Hard constraints honored here:
 *  (1) plain text only;
 *  (2) fetch + cheerio reads; SESSION_EXPIRED on 302/401 to a login path;
 *  (4) every request goes through the single promise-tail queue (queue.ts);
 *  (5) never log passwords, cookie values, or session-store contents;
 *  (7) selectors only from src/selectors.ts.
 *
 * CLI: `tsx src/auth/read.ts --prove` fetches the dashboard reached at login
 * and prints ONLY its <title> (package.json script "m1:prove").
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "cheerio";
import {
  PROJECT_ROOT,
  baseUrl,
  loginPath,
  originAndPath,
  readCacheTtlSeconds,
} from "../lib/config.js";
import { requireAuthState } from "../lib/guard.js";
import { openDataDb, readStateFile, stateFile } from "../lib/data.js";
import { enqueue } from "../lib/queue.js";
import { currentUserId } from "../lib/user-context.js";
import { requireSelector } from "../selectors.js";
import {
  getLocalStorage,
  getSesskey,
  loadCookies,
  saveCookies,
  type StoredCookie,
} from "./store.js";

const MAX_HOPS = 5; // redirect chain limit
const userAgentFile = stateFile("user-agent.txt");
const dashboardUrlFile = stateFile("dashboard-url.txt");
/** SIS API origin proven in the fixtures (M4/M5 auth-header hardening). */
const SIS_ORIGIN = "https://sis.miva.university";

export type { StoredCookie };
export { loadCookies };

/** Typed session-expiry error (docs/test-plan.md T-M1-03). */
export class SessionExpiredError extends Error {
  constructor(detail: string) {
    super(`SESSION_EXPIRED: ${detail}. Sign in again in the app (account panel, person icon), or run "npm run login" in a terminal, to refresh the session.`);
    this.name = "SESSION_EXPIRED";
  }
}

export interface SessionPage {
  status: number;
  /** Final URL after allowed hops (origin+path safe to display). */
  url: string;
  text: string;
}

// ---------------------------------------------------------------------------
// RFC 6265 Cookie header serialization over the SQLite session store
// (docs/decisions.md section 5 and binding rules 5-6; V2 Phase 1 store)
// ---------------------------------------------------------------------------

/** RFC 6265 5.1.4 path-match. */
function pathMatches(requestPath: string, cookiePath: string): boolean {
  if (requestPath === cookiePath) return true;
  if (requestPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith("/")) return true;
    if (requestPath[cookiePath.length] === "/") return true;
  }
  return false;
}

/**
 * Build the Cookie header for ONE target URL (binding rule 5):
 *  - host-only cookies (domain without leading dot) match the exact host only;
 *  - only domain cookies (leading dot) may match subdomains;
 *  - RFC 6265 path-match, Secure cookies only over https, expiry checks;
 *  - same-name cookies with distinct domain/path scopes are ALL kept — never
 *    deduplicated by name (binding rule 6);
 *  - serialize longer paths first (RFC 6265 5.4; stable sort keeps creation
 *    order for ties), sending only "name=value" pairs.
 */
export function buildCookieHeader(cookies: StoredCookie[], targetUrl: string): string {
  const url = new URL(targetUrl);
  const host = url.hostname.toLowerCase();
  const requestPath = url.pathname || "/";
  const nowSec = Date.now() / 1000;

  const applicable = cookies.filter((c) => {
    const rawDomain = c.domain;
    if (!rawDomain || !c.name) return false;
    const isDomainCookie = rawDomain.startsWith(".");
    const d = isDomainCookie ? rawDomain.slice(1) : rawDomain;
    const hostOk = isDomainCookie ? host === d || host.endsWith(`.${d}`) : host === d;
    if (!hostOk) return false;
    if (c.secure && url.protocol !== "https:") return false;
    if (c.expires !== -1 && c.expires <= nowSec) return false;
    return pathMatches(requestPath, c.path);
  });

  const ordered = [...applicable].sort((a, b) => b.path.length - a.path.length);
  return ordered.map((c) => `${c.name}=${c.value}`).join("; ");
}

// ---------------------------------------------------------------------------
// Session rotation: absorb Set-Cookie (e.g. a replacement PHPSESSID) without
// ever logging values, and write the jar back to the SQLite store
// (decisions.md 5; V2 Phase 1).
// ---------------------------------------------------------------------------

function defaultCookiePath(pathname: string): string {
  if (!pathname.startsWith("/")) return "/";
  const i = pathname.lastIndexOf("/");
  return i <= 0 ? "/" : pathname.slice(0, i);
}

function absorbSetCookie(jar: StoredCookie[], lines: string[], fromUrl: URL): boolean {
  let changed = false;
  for (const line of lines) {
    const parts = line.split(";").map((p) => p.trim());
    const pair = parts[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim(); // secret — never logged
    if (!name) continue;

    // No Domain attribute => host-only; with Domain attribute => domain cookie
    // (normalized to a leading dot so the matcher's inference stays consistent).
    let domain = fromUrl.hostname.toLowerCase();
    let path = defaultCookiePath(fromUrl.pathname);
    let expires = -1;
    let secure = false;
    for (const attr of parts.slice(1)) {
      const [rawKey, ...rest] = attr.split("=");
      const key = (rawKey ?? "").trim().toLowerCase();
      const val = rest.join("=").trim();
      if (key === "domain" && val) {
        domain = val.toLowerCase();
        if (!domain.startsWith(".")) domain = `.${domain}`;
      } else if (key === "path" && val) {
        path = val;
      } else if (key === "max-age" && val && Number.isFinite(Number(val))) {
        expires = Date.now() / 1000 + Number(val);
      } else if (key === "expires" && val && expires === -1) {
        const t = Date.parse(val);
        if (Number.isFinite(t)) expires = t / 1000;
      } else if (key === "secure") {
        secure = true;
      }
    }

    const idx = jar.findIndex((c) => c.name === name && c.domain === domain && c.path === path);
    const entry: StoredCookie = { name, value, domain, path, expires, secure };
    if (idx >= 0) {
      jar[idx] = { ...jar[idx], ...entry };
    } else {
      jar.push(entry);
    }
    changed = true;
  }
  return changed;
}

// ---------------------------------------------------------------------------
// Fetch layer
// ---------------------------------------------------------------------------

function loadUserAgent(): string {
  try {
    const ua = readStateFile("user-agent.txt").trim();
    if (ua) return ua;
  } catch {
    // fall through to the error below
  }
  throw new Error(
    `No captured User-Agent found at ${userAgentFile}.\n` +
      `Sign in again in the app (account panel, person icon) or run npm run login in a terminal (it captures the exact desktop UA from the login browser).`,
  );
}

function loadDashboardUrl(): string {
  try {
    const u = readStateFile("dashboard-url.txt").trim();
    if (u) return u;
  } catch {
    // fall through to the error below
  }
  throw new Error(
    `No dashboard URL recorded at ${dashboardUrlFile}.\n` +
      `Sign in again in the app (account panel, person icon) or run npm run login in a terminal (it records the dashboard URL reached after login).`,
  );
}

/**
 * "Known login path" (SESSION_EXPIRED target). Matched on the URL PATH only —
 * never on hostnames (the CAS host "class..." itself contains "cas").
 * Patterns are documented in docs/site-map.md (Moodle /login/index.php, the
 * CAS gateway, the authCASattras plugin).
 */
function isLoginUrl(u: URL): boolean {
  const p = u.pathname.toLowerCase();
  const configured = loginPath().toLowerCase();
  const configuredPath = /^https?:\/\//i.test(configured)
    ? new URL(configured).pathname.toLowerCase()
    : configured;
  if (configuredPath && p === configuredPath) return true;
  return p.startsWith("/login") || p === "/cas" || p.startsWith("/cas/") || u.search.includes("authCASattras");
}

/**
 * Allowed redirect hop: same host, or another host under the same
 * registrable domain (school hosts like sis./lms./class.miva.university).
 * Naive eTLD+1 extraction (last two labels) — revisit if BASE_URL's domain
 * structure needs a public-suffix list. Cookies are re-scoped per hop, so
 * school credentials are never forwarded to another host.
 */
export function isSchoolHost(u: URL): boolean {
  const base = new URL(baseUrl()).hostname.toLowerCase();
  const host = u.hostname.toLowerCase();
  if (host === base || host.endsWith(`.${base}`) || base.endsWith(`.${host}`)) return true;
  const tld1 = (h: string) => h.split(".").slice(-2).join(".");
  return tld1(host) === tld1(base);
}

/**
 * SIS API headers for sis-be.miva.university: the saved session's localStorage
 * "auth-storage" (zustand) holds the JWT access_token issued at CAS login.
 * The token value is a SECRET (hard constraint 5): it is used in the
 * Authorization header and NEVER logged, printed, or written to fixtures.
 * Provenance: fixtures/sis/scripts/_next_static_chunks_2zjkxf3h6-bjh.js.txt
 * (module 182734, API base "l") and _next_static_chunks_06g6xm6xkdikn.js.txt
 * (axios interceptor: "Authorization: Bearer <access_token>" and
 * "X-Origin-Portal: student").
 */
export function sisAuthHeaders(): Record<string, string> {
  requireAuthState();
  const raw = getLocalStorage(SIS_ORIGIN, "auth-storage");
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as {
        state?: { access_token?: string };
        access_token?: string;
      };
      const token = parsed.state?.access_token ?? parsed.access_token;
      if (token) {
        return { Authorization: `Bearer ${token}`, "X-Origin-Portal": "student" };
      }
    } catch {
      // fall through to the error below
    }
  }
  throw new Error(
    "No SIS access token found in the saved session (localStorage auth-storage).\n" +
      "Sign in again in the app (account panel, person icon) or run npm run login in a terminal (the token is saved by the browser at login and is never logged).",
  );
}

/**
 * Moodle sesskey captured at login and held in the session store (V2 Phase 3
 * writes authenticate with it). The value is a SECRET: returned, never logged.
 */
export function moodleSesskey(): string {
  requireAuthState();
  const sesskey = getSesskey();
  if (!sesskey) {
    throw new Error(
      "No Moodle sesskey in the session store.\n" +
        "Sign in again in the app (account panel, person icon) or run npm run login in a terminal (it captures the sesskey from the post-login page).",
    );
  }
  return sesskey;
}

/**
 * Origin of the LMS the session actually landed on (from dashboard-url.txt),
 * e.g. "https://lms.miva.university". Used by Phase 3 to build the completion
 * service URL without hardcoding a hostname. Throws the usual
 * "run npm run login" message when the file is missing.
 */
export function lmsOrigin(): string {
  return new URL(loadDashboardUrl()).origin;
}

async function doFetch(
  url: URL,
  jar: StoredCookie[],
  userAgent: string,
  extraHeaders?: Record<string, string>,
  method: "GET" | "POST" = "GET",
  body?: string,
): Promise<{ status: number; location: string | null; text: string; setCookies: string[] }> {
  // AUTH HEADER HARDENING (Kimi M4 review, PM M5 task 2026-11-24): the SIS
  // Authorization (Bearer) and X-Origin-Portal values must NEVER travel to a
  // host other than the API origins proven in the fixtures
  // (sis-be.miva.university, exam-portal-be.miva.university). They are applied
  // per request target only — so a redirect hop to any other host (LMS, CAS,
  // the public site) automatically goes out WITHOUT them. Nothing is
  // forwarded across hosts.
  const AUTH_SCOPED_HEADERS = ["authorization", "x-origin-portal"];
  const allowedApiHosts = new Set(["sis-be.miva.university", "exam-portal-be.miva.university"]);
  const headers: Record<string, string> = {
    "User-Agent": userAgent,
    Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
  };
  for (const [k, v] of Object.entries(extraHeaders ?? {})) {
    if (AUTH_SCOPED_HEADERS.includes(k.toLowerCase()) && !allowedApiHosts.has(url.hostname.toLowerCase())) {
      continue; // never forwarded off the proven API origins
    }
    headers[k] = v;
  }
  const cookieHeader = buildCookieHeader(jar, url.toString());
  if (cookieHeader) headers.Cookie = cookieHeader;

  // redirect:"manual" — undici returns the real 3xx so Location is readable
  // (docs/decisions.md section 5). The body (Phase 3: carries the sesskey) is
  // never logged — it travels on the wire only.
  const res = await fetch(url, {
    method,
    redirect: "manual",
    headers,
    ...(method === "POST" ? { body } : {}),
  });
  const setCookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return {
    status: res.status,
    location: res.headers.get("location"),
    text: await res.text(),
    setCookies,
  };
}

/**
 * Fetch a school page with session cookies. Redirects are handled MANUALLY:
 * a hop to a login path throws SESSION_EXPIRED; other allowed school hops
 * proceed serially through the single queue with freshly scoped cookies.
 */
export async function fetchWithSession(
  startUrl: string,
  extraHeaders?: Record<string, string>,
  duringReservation = false,
): Promise<SessionPage> {
  requireAuthState();
  const jar = loadCookies();
  const userAgent = loadUserAgent();
  let current = new URL(startUrl);
  let jarChanged = false;

  try {
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const target = current;
      const res = await enqueue(
        `GET ${originAndPath(target)}`,
        () => doFetch(target, jar, userAgent, extraHeaders),
        { duringReservation },
      );
      jarChanged = absorbSetCookie(jar, res.setCookies, target) || jarChanged;

      if (res.status === 401) {
        throw new SessionExpiredError(`server returned 401 at ${originAndPath(target)}`);
      }

      const isRedirect = res.status >= 300 && res.status < 400;
      if (isRedirect && res.location) {
        const next = new URL(res.location, target);
        if (isLoginUrl(next)) {
          throw new SessionExpiredError(
            `${originAndPath(target)} redirected to a login path (${originAndPath(next)})`,
          );
        }
        if (!isSchoolHost(next)) {
          throw new Error(
            `Refusing redirect off the school domain: ${originAndPath(target)} -> ${originAndPath(next)}`,
          );
        }
        if (hop === MAX_HOPS) {
          throw new Error(`Too many redirects (>${MAX_HOPS}) starting at ${originAndPath(startUrl)}`);
        }
        current = next;
        continue; // next hop: cookies re-scoped for the new URL
      }
      if (isRedirect && !res.location) {
        throw new Error(`Redirect ${res.status} without a Location header at ${originAndPath(target)}`);
      }

      return { status: res.status, url: originAndPath(target), text: res.text };
    }
    throw new Error(`Too many redirects (>${MAX_HOPS}) starting at ${originAndPath(startUrl)}`);
  } finally {
    if (jarChanged) {
      // Persist a rotated session id (e.g. PHPSESSID) without logging it.
      saveCookies(jar);
    }
  }
}

/**
 * POST a school URL with session cookies (V2 Phase 3: LMS writes such as the
 * completion toggle). Same rules as fetchWithSession: single queue, manual
 * redirects, a hop to a login path throws SESSION_EXPIRED, cookies rotated
 * in-place. The body is never logged (it carries the sesskey — a SECRET).
 */
export async function postWithSession(
  startUrl: string,
  body: string,
  contentType: string,
  duringReservation = false,
): Promise<SessionPage> {
  requireAuthState();
  const jar = loadCookies();
  const userAgent = loadUserAgent();
  let current = new URL(startUrl);
  let jarChanged = false;

  try {
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const target = current;
      const res = await enqueue(
        `POST ${originAndPath(target)}`,
        () =>
          doFetch(target, jar, userAgent, { "Content-Type": contentType }, "POST", body),
        { duringReservation },
      );
      jarChanged = absorbSetCookie(jar, res.setCookies, target) || jarChanged;

      if (res.status === 401) {
        throw new SessionExpiredError(`server returned 401 at ${originAndPath(target)}`);
      }

      const isRedirect = res.status >= 300 && res.status < 400;
      if (isRedirect && res.location) {
        const next = new URL(res.location, target);
        if (isLoginUrl(next)) {
          throw new SessionExpiredError(
            `${originAndPath(target)} redirected to a login path (${originAndPath(next)})`,
          );
        }
        if (!isSchoolHost(next)) {
          throw new Error(
            `Refusing redirect off the school domain: ${originAndPath(target)} -> ${originAndPath(next)}`,
          );
        }
        if (hop === MAX_HOPS) {
          throw new Error(`Too many redirects (>${MAX_HOPS}) starting at ${originAndPath(startUrl)}`);
        }
        current = next;
        continue; // next hop: cookies re-scoped for the new URL
      }
      if (isRedirect && !res.location) {
        throw new Error(`Redirect ${res.status} without a Location header at ${originAndPath(target)}`);
      }

      return { status: res.status, url: originAndPath(target), text: res.text };
    }
    throw new Error(`Too many redirects (>${MAX_HOPS}) starting at ${originAndPath(startUrl)}`);
  } finally {
    if (jarChanged) {
      // Persist a rotated session id (e.g. PHPSESSID) without logging it.
      saveCookies(jar);
    }
  }
}

// ---------------------------------------------------------------------------
// Binary reads (V2 Phase 4): SAME session rules as fetchWithSession — single
// queue, manual redirects, login hop -> SESSION_EXPIRED, refuses hops off the
// school domain, cookies re-scoped per hop — but the body arrives as BYTES.
// res.text() decodes as UTF-8, which CORRUPTS a PDF/zip/Office file, so
// downloads must never go through the text path. Also bypasses the read
// cache entirely: cached TEXT bodies would be lossy for binary files.
// ---------------------------------------------------------------------------

export interface SessionFile {
  status: number;
  /** Final URL after allowed hops (origin+path, safe to display). */
  url: string;
  bytes: Uint8Array;
  contentType: string | null;
  contentDisposition: string | null;
}

async function doFetchBytes(
  url: URL,
  jar: StoredCookie[],
  userAgent: string,
  extraHeaders?: Record<string, string>,
): Promise<{
  status: number;
  location: string | null;
  bytes: Uint8Array;
  contentType: string | null;
  contentDisposition: string | null;
  setCookies: string[];
}> {
  // Same per-request header scoping as doFetch (Kimi M4 review): the SIS
  // Authorization values never travel to a host other than the proven API
  // origins; the Cookie header is rebuilt per target (binding rules 5-6).
  const AUTH_SCOPED_HEADERS = ["authorization", "x-origin-portal"];
  const allowedApiHosts = new Set(["sis-be.miva.university", "exam-portal-be.miva.university"]);
  const headers: Record<string, string> = {
    "User-Agent": userAgent,
    Accept: "*/*",
    "Accept-Language": "en-US,en;q=0.9",
  };
  for (const [k, v] of Object.entries(extraHeaders ?? {})) {
    if (AUTH_SCOPED_HEADERS.includes(k.toLowerCase()) && !allowedApiHosts.has(url.hostname.toLowerCase())) {
      continue; // never forwarded off the proven API origins
    }
    headers[k] = v;
  }
  const cookieHeader = buildCookieHeader(jar, url.toString());
  if (cookieHeader) headers.Cookie = cookieHeader;

  const res = await fetch(url, { method: "GET", redirect: "manual", headers });
  const setCookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
  return {
    status: res.status,
    location: res.headers.get("location"),
    bytes: new Uint8Array(await res.arrayBuffer()),
    contentType: res.headers.get("content-type"),
    contentDisposition: res.headers.get("content-disposition"),
    setCookies,
  };
}

/**
 * Fetch a school FILE with the session (Phase 4 downloadMaterial). The
 * redirect loop mirrors fetchWithSession exactly: hops stay on the school
 * domain, a login hop throws SESSION_EXPIRED, every request goes through the
 * single queue. Never logged — only origin+path labels enter the queue trace.
 */
export async function fetchBytesWithSession(
  startUrl: string,
  extraHeaders?: Record<string, string>,
  duringReservation = false,
): Promise<SessionFile> {
  requireAuthState();
  const jar = loadCookies();
  const userAgent = loadUserAgent();
  let current = new URL(startUrl);
  let jarChanged = false;

  try {
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const target = current;
      const res = await enqueue(
        `GET ${originAndPath(target)}`,
        () => doFetchBytes(target, jar, userAgent, extraHeaders),
        { duringReservation },
      );
      jarChanged = absorbSetCookie(jar, res.setCookies, target) || jarChanged;

      if (res.status === 401) {
        throw new SessionExpiredError(`server returned 401 at ${originAndPath(target)}`);
      }

      const isRedirect = res.status >= 300 && res.status < 400;
      if (isRedirect && res.location) {
        const next = new URL(res.location, target);
        if (isLoginUrl(next)) {
          throw new SessionExpiredError(
            `${originAndPath(target)} redirected to a login path (${originAndPath(next)})`,
          );
        }
        if (!isSchoolHost(next)) {
          throw new Error(
            `Refusing redirect off the school domain: ${originAndPath(target)} -> ${originAndPath(next)}`,
          );
        }
        if (hop === MAX_HOPS) {
          throw new Error(`Too many redirects (>${MAX_HOPS}) starting at ${originAndPath(startUrl)}`);
        }
        current = next;
        continue; // next hop: cookies re-scoped for the new URL
      }
      if (isRedirect && !res.location) {
        throw new Error(`Redirect ${res.status} without a Location header at ${originAndPath(target)}`);
      }

      return {
        status: res.status,
        url: originAndPath(target),
        bytes: res.bytes,
        contentType: res.contentType,
        contentDisposition: res.contentDisposition,
      };
    }
    throw new Error(`Too many redirects (>${MAX_HOPS}) starting at ${originAndPath(startUrl)}`);
  } finally {
    if (jarChanged) {
      // Persist a rotated session id (e.g. PHPSESSID) without logging it.
      saveCookies(jar);
    }
  }
}

// ---------------------------------------------------------------------------
// Read cache in FRONT of the queue (docs/decisions.md section 7).
// Performance item 1: two tiers — the in-process Map (unchanged semantics)
// and the persistent http_cache table in .data/app.sqlite, so a warm read
// survives MCP/chat-bridge restarts and returns in <50ms. Only HTTP 200
// bodies are persisted; a URL whose query string carries a secret name is
// never written to disk.
// ---------------------------------------------------------------------------

const readCache = new Map<string, { at: number; page: SessionPage }>();

/** Cache key is user-scoped: cached pages are session data (multi-user). */
function cacheKey(url: string): string {
  return `${currentUserId()}|${url}`;
}

/** Query-string keys whose values must never be persisted to http_cache. */
const SECRET_QUERY_KEYS = /[?&](sesskey|token|ticket|password|secret|key)=/i;

function httpCacheGet(url: string): { status: number; finalUrl: string; body: string; at: number } | undefined {
  try {
    const row = openDataDb()
      .prepare("SELECT status, final_url, body, fetched_at FROM http_cache WHERE user_id = ? AND url = ?")
      .get(currentUserId(), url) as { status: number; final_url: string | null; body: string; fetched_at: number } | undefined;
    if (!row) return undefined;
    return { status: row.status, finalUrl: row.final_url ?? originAndPath(url), body: row.body, at: row.fetched_at };
  } catch {
    return undefined; // a cache problem must never break a read
  }
}

function httpCacheSet(url: string, page: SessionPage, at: number): void {
  if (SECRET_QUERY_KEYS.test(url)) return; // hard constraint 5: no secrets on disk
  try {
    openDataDb()
      .prepare(
        `INSERT INTO http_cache (user_id, url, status, final_url, body, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, url) DO UPDATE SET
           status = excluded.status, final_url = excluded.final_url,
           body = excluded.body, fetched_at = excluded.fetched_at`,
      )
      .run(currentUserId(), url, page.status, page.url, page.text, at);
  } catch {
    // persistence is best-effort; the network read already succeeded
  }
}

/**
 * Drop every cached page (both tiers). Called after any LMS write
 * (markActivityComplete) so the next read — getVideoProgress, course pages —
 * reflects the change immediately instead of a stale cached copy.
 */
export function invalidateReadCache(): void {
  readCache.clear();
  try {
    openDataDb().prepare("DELETE FROM http_cache WHERE user_id = ?").run(currentUserId());
  } catch {
    // best-effort; the in-memory tier is already gone
  }
}

export async function readPage(
  url: string,
  extraHeaders?: Record<string, string>,
  duringReservation = false,
  bypassCache = false,
): Promise<SessionPage> {
  // bypassCache (Kimi M5 review note 2): when true the cache is skipped in
  // BOTH tiers so the caller always sees fresh state. Used by the submit
  // ticket session revalidation and by markActivityComplete's view trigger;
  // every other caller keeps the cache.
  const ttlMs = readCacheTtlSeconds() * 1000;
  if (!bypassCache) {
    const ck = cacheKey(url);
    const hit = readCache.get(ck);
    if (hit && Date.now() - hit.at < ttlMs) {
      traceCache(`hit   ${originAndPath(url)}`);
      return hit.page;
    }
    const row = httpCacheGet(url);
    if (row && Date.now() - row.at < ttlMs) {
      const page: SessionPage = { status: row.status, url: row.finalUrl, text: row.body };
      readCache.set(ck, { at: row.at, page }); // repopulate the memory tier
      traceCache(`hit-db ${originAndPath(url)}`);
      return page;
    }
  }
  traceCache(`${bypassCache ? "bypass" : "miss "} ${originAndPath(url)}`);
  const page = await fetchWithSession(url, extraHeaders, duringReservation);
  readCache.set(cacheKey(url), { at: Date.now(), page });
  if (page.status === 200) httpCacheSet(url, page, Date.now()); // persist successes only
  return page;
}

function traceCache(message: string): void {
  if (process.env.TRACE_CACHE === "1") {
    console.error(`[cache] ${message}`);
  }
}

// ---------------------------------------------------------------------------
// CLI: --prove — fetch the dashboard and print ONLY its <title>.
// ---------------------------------------------------------------------------

async function prove(): Promise<void> {
  requireAuthState(); // M1 guard runs first (docs/test-plan.md: clear failure before login)
  const dashboard = loadDashboardUrl();
  const page = await readPage(dashboard);
  const $ = load(page.text);
  const title = $(requireSelector("doc.title")).first().text().replace(/\s+/g, " ").trim();
  if (!title) {
    throw new Error(
      `No <title> element found at ${dashboard} (status ${page.status}).\n` +
        `If the page looks wrong, your session may be stale — run: npm run login`,
    );
  }
  process.stdout.write(`${title}\n`); // ONLY the title
}

if (process.argv.includes("--prove")) {
  prove().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
