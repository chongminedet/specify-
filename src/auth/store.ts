/**
 * Session store — School Help Agent V2, Phase 1.
 *
 * The student's session (cookies, the SIS localStorage JWT, the Moodle
 * sesskey) lives in .data/app.sqlite instead of the raw auth.json file.
 * Nothing in this module ever logs a cookie value, a token or a sesskey:
 * they are secrets (hard constraint 5), read and written only.
 *
 * The legacy auth.json produced by earlier milestones is imported ONCE by
 * migrateLegacyAuthFile() and then deleted, so there is a single session
 * store to reason about (user ruling 2026-11-26).
 */
import { existsSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { authStatePath } from "../lib/config.js";
import { openDataDb } from "../lib/data.js";
import { currentUserId } from "../lib/user-context.js";

/** One cookie as stored by Playwright storageState (values are secrets). */
export interface StoredCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  /** Unix seconds; -1 = session cookie. */
  expires: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

const SIS_ORIGIN = "https://sis.miva.university";
const AUTH_STORAGE_KEY = "auth-storage";

function nowIso(): string {
  return new Date().toISOString();
}

/** Cookies held by the store (empty = never logged in on this machine). */
export function loadCookies(): StoredCookie[] {
  const rows = openDataDb()
    .prepare(
      "SELECT domain, path, name, value, expires, httpOnly, secure, sameSite FROM cookies WHERE user_id = ? ORDER BY rowid",
    )
    .all(currentUserId()) as Array<{
    domain: string;
    path: string;
    name: string;
    value: string;
    expires: number;
    httpOnly: number;
    secure: number;
    sameSite: string | null;
  }>;
  return rows.map((r) => ({
    domain: r.domain,
    path: r.path,
    name: r.name,
    value: r.value,
    expires: r.expires,
    httpOnly: r.httpOnly === 1,
    secure: r.secure === 1,
    ...(r.sameSite ? { sameSite: r.sameSite } : {}),
  }));
}

/** Replace the whole jar in one transaction (the rotation write-back). */
export function saveCookies(jar: StoredCookie[]): void {
  const db = openDataDb();
  const del = db.prepare("DELETE FROM cookies WHERE user_id = ?");
  const ins = db.prepare(
    `INSERT INTO cookies (user_id, domain, path, name, value, expires, httpOnly, secure, sameSite)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.transaction(() => {
    del.run(currentUserId());
    for (const c of jar) {
      ins.run(
        currentUserId(),
        c.domain,
        c.path,
        c.name,
        c.value,
        typeof c.expires === "number" ? c.expires : -1,
        c.httpOnly ? 1 : 0,
        c.secure ? 1 : 0,
        c.sameSite ?? null,
      );
    }
  })();
}

export function hasSession(): boolean {
  const row = openDataDb().prepare("SELECT COUNT(*) AS n FROM cookies WHERE user_id = ?").get(currentUserId()) as { n: number };
  return row.n > 0;
}

export function getLocalStorage(origin: string, name: string): string | undefined {
  const row = openDataDb()
    .prepare("SELECT value FROM local_storage WHERE user_id = ? AND origin = ? AND name = ?")
    .get(currentUserId(), origin, name) as { value: string } | undefined;
  return row?.value;
}

export function setLocalStorage(origin: string, name: string, value: string): void {
  openDataDb()
    .prepare(
      `INSERT INTO local_storage (user_id, origin, name, value) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, origin, name) DO UPDATE SET value = excluded.value`,
    )
    .run(currentUserId(), origin, name, value);
}

export function setMeta(key: string, value: string): void {
  openDataDb()
    .prepare(
      `INSERT INTO session_meta (user_id, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .run(currentUserId(), key, value, nowIso());
}

export function getMeta(key: string): string | undefined {
  const row = openDataDb().prepare("SELECT value FROM session_meta WHERE user_id = ? AND key = ?").get(currentUserId(), key) as
    | { value: string }
    | undefined;
  return row?.value;
}

/** Moodle sesskey captured at login (Phase 3 writes need it). Never logged. */
export function getSesskey(): string | undefined {
  return getMeta("sesskey");
}

export function setSesskey(sesskey: string): void {
  setMeta("sesskey", sesskey);
}

/**
 * Import a Playwright storageState file (cookies + origins[].localStorage)
 * into SQLite. Returns how many cookies and localStorage entries went in.
 * The file itself is NOT touched here — the caller deletes it after import.
 */
export function importAuthFile(authPath: string): { cookies: number; localStorage: number } {
  const raw = JSON.parse(readFileSync(authPath, "utf8")) as {
    cookies?: StoredCookie[];
    origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>;
  };
  if (!Array.isArray(raw.cookies)) {
    throw new Error(
      `${authPath} does not look like Playwright storage state (no cookies array).\n` +
        `Delete it, then run: npm run login`,
    );
  }
  const db = openDataDb();
  const insCookie = db.prepare(
    `INSERT INTO cookies (user_id, domain, path, name, value, expires, httpOnly, secure, sameSite)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_id, domain, path, name) DO UPDATE SET
       value = excluded.value, expires = excluded.expires,
       httpOnly = excluded.httpOnly, secure = excluded.secure, sameSite = excluded.sameSite`,
  );
  const insLs = db.prepare(
    `INSERT INTO local_storage (user_id, origin, name, value) VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id, origin, name) DO UPDATE SET value = excluded.value`,
  );
  let cookieCount = 0;
  let lsCount = 0;
  db.transaction(() => {
    for (const c of raw.cookies ?? []) {
      if (!c?.name || !c?.domain) continue;
      insCookie.run(
        currentUserId(),
        c.domain.toLowerCase(),
        c.path || "/",
        c.name,
        c.value,
        typeof c.expires === "number" ? c.expires : -1,
        c.httpOnly ? 1 : 0,
        c.secure ? 1 : 0,
        c.sameSite ?? null,
      );
      cookieCount += 1;
    }
    for (const origin of raw.origins ?? []) {
      for (const entry of origin.localStorage ?? []) {
        if (!entry?.name) continue;
        insLs.run(currentUserId(), origin.origin, entry.name, entry.value);
        lsCount += 1;
      }
    }
    // Fresh login: cached pages describe the OLD session's view of the site —
    // drop them (performance item 1). NOTE: deliberately NOT done in
    // saveCookies, which also runs on every mid-session cookie rotation and
    // would flush the cache on each request.
    db.prepare("DELETE FROM http_cache WHERE user_id = ?").run(currentUserId());
  })();
  return { cookies: cookieCount, localStorage: lsCount };
}

/**
 * One-time migration from the legacy auth.json: import it when the store is
 * still empty, then delete the file so only SQLite holds the session.
 * Returns what happened ("imported" = the session moved in, "removed" = the
 * store already had one and the stray file was cleaned up); never logs a value.
 */
export function migrateLegacyAuthFile(): "imported" | "absent" | "removed" {
  const legacy = authStatePath();
  if (!existsSync(legacy)) return "absent";
  if (statSync(legacy).size === 0) {
    unlinkSync(legacy);
    return "absent";
  }
  if (hasSession()) {
    // The store already owns the session; the stray file must not linger.
    unlinkSync(legacy);
    return "removed";
  }
  importAuthFile(legacy);
  unlinkSync(legacy);
  return "imported";
}
