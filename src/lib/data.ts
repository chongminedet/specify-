/**
 * Local data root — School Help Agent V2, Phase 1 (zero-setup embedded stores).
 *
 * Everything the app persists now lives under <project>/.data, which is
 * gitignored. No Docker, no Postgres, no external services:
 *
 *   .data/app.sqlite         relational store: session cookies, localStorage
 *                            (the SIS JWT), the Moodle sesskey and the KB
 *                            index metadata (better-sqlite3, synchronous)
 *   .data/vectors.lance      LanceDB vector store for KB doc embeddings
 *   .data/storage-state.json transient Playwright storageState written by
 *                            `npm run login`, imported into SQLite, then deleted
 *
 * Secrets live in this folder: it must never be committed (see .gitignore) and
 * nothing here is ever logged or printed (hard constraint 5).
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { PROJECT_ROOT } from "./config.js";

/** `.data` folder (override with DATA_DIR for tests). */
export function dataDir(): string {
  const raw = (process.env.DATA_DIR ?? "./.data").trim() || "./.data";
  return resolve(PROJECT_ROOT, raw);
}

export function ensureDataDir(): string {
  const dir = dataDir();
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function sessionDbPath(): string {
  return join(dataDir(), "app.sqlite");
}

export function vectorDbPath(): string {
  return join(dataDir(), "vectors.lance");
}

/** Playwright storageState landing spot for `npm run login` (transient). */
export function storageStatePath(): string {
  return join(dataDir(), "storage-state.json");
}

/**
 * Runtime state that must SURVIVE container redeploys (user-agent.txt,
 * dashboard-url.txt): lives under DATA_DIR (the mounted volume when hosted),
 * never on the ephemeral container filesystem.
 */
export function stateFile(name: string): string {
  return join(dataDir(), name);
}

/**
 * Read a state file: DATA_DIR first (hosted volume), then the legacy
 * project-root location (existing single-user setups keep working).
 */
export function readStateFile(name: string): string {
  const primary = stateFile(name);
  if (existsSync(primary)) return readFileSync(primary, "utf8");
  return readFileSync(join(PROJECT_ROOT, name), "utf8");
}

let db: Database.Database | null = null;

/**
 * One process-wide connection to .data/app.sqlite. better-sqlite3 is fully
 * synchronous, so no queue entry and no await point is involved. WAL keeps
 * the chat bridge, the MCP server and the CLIs from blocking each other.
 * All tables are created here so every caller sees the same schema.
 */
export function openDataDb(): Database.Database {
  if (db) return db;
  ensureDataDir();
  db = new Database(sessionDbPath());
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS cookies (
      user_id  TEXT NOT NULL DEFAULT 'default',
      domain    TEXT NOT NULL,
      path      TEXT NOT NULL,
      name      TEXT NOT NULL,
      value     TEXT NOT NULL,
      expires   INTEGER NOT NULL,
      httpOnly  INTEGER NOT NULL DEFAULT 0,
      secure    INTEGER NOT NULL DEFAULT 0,
      sameSite  TEXT,
      PRIMARY KEY (user_id, domain, path, name)
    );
    CREATE TABLE IF NOT EXISTS local_storage (
      user_id TEXT NOT NULL DEFAULT 'default',
      origin TEXT NOT NULL,
      name   TEXT NOT NULL,
      value  TEXT NOT NULL,
      PRIMARY KEY (user_id, origin, name)
    );
    CREATE TABLE IF NOT EXISTS session_meta (
      user_id     TEXT NOT NULL DEFAULT 'default',
      key        TEXT NOT NULL,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );
    CREATE TABLE IF NOT EXISTS kb_index_meta (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    -- Multi-user app accounts (src/lib/accounts.ts). Password hashes are
    -- scrypt; session tokens are stored ONLY as sha256 hashes.
    CREATE TABLE IF NOT EXISTS app_users (
      id            TEXT PRIMARY KEY,
      username      TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at    TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS app_sessions (
      token_hash TEXT PRIMARY KEY,
      user_id    TEXT NOT NULL,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );
    -- Pilot invite codes (single-use per student, src/lib/pilot.ts).
    -- A code is BOUND to the school email on first successful sign-in, so it
    -- cannot be shared: a second student with the same code is refused. The
    -- raw code is never stored — only its sha256 hash.
    CREATE TABLE IF NOT EXISTS invite_codes (
      code_hash TEXT PRIMARY KEY,
      email     TEXT NOT NULL,
      used_at   TEXT NOT NULL
    );
    -- Traffic log (aggregate counters only, no page URLs, no personal data).
    -- kind: visit | signin | message
    CREATE TABLE IF NOT EXISTS traffic (
      at     TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      kind   TEXT NOT NULL
    );
    -- Performance item 1: persistent HTTP read cache. Makes readPage results
    -- survive process restarts (keyed by the exact request URL, TTL enforced
    -- by the caller with readCacheTtlSeconds). Bodies live in .data/ next to
    -- the cookies (gitignored, never logged). Cleared on a fresh login
    -- (store.importAuthFile) and after any LMS write (read.invalidateReadCache).
    CREATE TABLE IF NOT EXISTS http_cache (
      user_id    TEXT NOT NULL DEFAULT 'default',
      url        TEXT NOT NULL,
      status     INTEGER NOT NULL,
      final_url  TEXT,
      body       TEXT NOT NULL,
      fetched_at INTEGER NOT NULL,
      PRIMARY KEY (user_id, url)
    );
  `);
  migrateMultiUser(db);
  return db;
}

/**
 * One-time migration: tables created before multi-user have no user_id column.
 * Existing rows belong to the legacy single-user identity and move to
 * 'default' (src/lib/user-context.ts), so nothing is lost and the CLI keeps
 * working unchanged. Runs synchronously on first open after the upgrade.
 */
export function migrateMultiUser(db: Database.Database): void {
  const tables = ["cookies", "local_storage", "session_meta", "http_cache"];
  for (const t of tables) {
    const info = db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; type: string; notnull: number }>;
    if (info.length === 0) continue; // fresh table already has user_id
    if (info.some((c) => c.name === "user_id")) continue; // already migrated
    // Re-key: session_meta/http_cache had single-column PKs; the new shape
    // needs user_id in the key. Copy rows to 'default', then drop the old.
    const cols = info.map((c) => c.name).filter((n) => n !== "user_id");
    db.exec("BEGIN");
    try {
      db.exec(`ALTER TABLE ${t} RENAME TO ${t}_premultiuser`);
      const isCookies = t === "cookies";
      const isLocalStorage = t === "local_storage";
      const pk =
        isCookies
          ? "PRIMARY KEY (user_id, domain, path, name)"
          : isLocalStorage
            ? "PRIMARY KEY (user_id, origin, name)"
            : t === "session_meta"
              ? "PRIMARY KEY (user_id, key)"
              : "PRIMARY KEY (user_id, url)";
      const colDefs = info
        .map((c) => {
          const notNull = (c as unknown as { notnull: number }).notnull ? " NOT NULL" : "";
          return `${c.name} ${c.type || "TEXT"}${notNull}`;
        })
        .join(", ");
      db.exec(`CREATE TABLE ${t} (user_id TEXT NOT NULL DEFAULT 'default', ${colDefs}, ${pk})`);
      db.exec(`INSERT INTO ${t} (user_id, ${cols.join(", ")}) SELECT 'default', ${cols.join(", ")} FROM ${t}_premultiuser`);
      db.exec(`DROP TABLE ${t}_premultiuser`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

/** Close the shared connection (tests and short-lived CLIs). */
export function closeDataDb(): void {
  db?.close();
  db = null;
}
