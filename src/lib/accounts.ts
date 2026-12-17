/**
 * App accounts (multi-user): registration, login, session cookies.
 *
 * Passwords are hashed with node's built-in scrypt and NEVER stored or
 * logged in any other form (hard constraint 5). Session tokens are random
 * 32-byte values; only a SHA-256 hash of the token is stored, so a leaked
 * database cannot be replayed as a login. This is the APP account — the
 * student's MIVA credentials are handled separately and never touch this
 * module.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";
import { openDataDb } from "./data.js";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
const MIN_PASSWORD_LEN = 8;

export interface AppUser {
  id: string;
  username: string;
}

function hashPassword(password: string, salt?: Buffer): string {
  const s = salt ?? randomBytes(16);
  const h = scryptSync(password, s, 64);
  return `scrypt:${s.toString("hex")}:${h.toString("hex")}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[1] ?? "", "hex");
  const expected = Buffer.from(parts[2] ?? "", "hex");
  const actual = scryptSync(password, salt, expected.length || 64);
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

function tokenHash(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * School-email login (the ONLY login students need): the account is keyed to
 * the student's school email. No separate app password is ever created or
 * asked for — the school password, used once at login, is the credential.
 * A random unusable hash stands in as the password column filler.
 */
export function ensureUserForSchoolEmail(email: string): AppUser {
  const name = email.trim().toLowerCase();
  const db = openDataDb();
  const row = db.prepare("SELECT id FROM app_users WHERE username = ?").get(name) as { id: string } | undefined;
  if (row) return { id: row.id, username: name };
  const id = randomBytes(8).toString("hex");
  db.prepare("INSERT INTO app_users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    name,
    hashPassword(randomBytes(32).toString("hex")), // unusable filler; school login is the credential
    new Date().toISOString(),
  );
  return { id, username: name };
}

export function registerUser(username: string, password: string): { ok: true; user: AppUser } | { ok: false; error: string } {
  const name = username.trim().toLowerCase();
  // Email-style usernames allowed (students type their email first — the
  // original [a-z0-9._-] rule rejected "ada@miva.university" and made every
  // later sign-in look like a wrong password).
  if (!/^[a-z0-9._@+-]{3,64}$/.test(name)) {
    return { ok: false, error: "Username must be 3-64 characters (letters, numbers, and . _ @ + -)." };
  }
  if (password.length < MIN_PASSWORD_LEN) {
    return { ok: false, error: `Password must be at least ${MIN_PASSWORD_LEN} characters.` };
  }
  const db = openDataDb();
  const existing = db.prepare("SELECT id FROM app_users WHERE username = ?").get(name) as { id: string } | undefined;
  if (existing) return { ok: false, error: "That username is already taken." };
  const id = randomBytes(8).toString("hex");
  db.prepare("INSERT INTO app_users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    name,
    hashPassword(password),
    new Date().toISOString(),
  );
  return { ok: true, user: { id, username: name } };
}

export function loginUser(username: string, password: string): { ok: true; user: AppUser } | { ok: false; error: string } {
  const name = username.trim().toLowerCase();
  const row = openDataDb().prepare("SELECT id, password_hash FROM app_users WHERE username = ?").get(name) as
    | { id: string; password_hash: string }
    | undefined;
  // Honest, actionable errors (pilot app): say WHICH half failed so users are
  // not sent chasing the wrong field. Wrong-password responses are uniform
  // enough to not leak password values.
  if (!row) {
    return {
      ok: false,
      error: `No account found for "${name}". Click "Create account" to make one first.`,
    };
  }
  if (!verifyPassword(password, row.password_hash)) {
    return {
      ok: false,
      error: "Wrong password for this account. Note: this is your app password, not your MIVA password.",
    };
  }
  return { ok: true, user: { id: row.id, username: name } };
}

/** Issue a session token (returned raw once; only its hash is stored). */
export function createSession(userId: string): string {
  const token = randomBytes(32).toString("hex");
  openDataDb()
    .prepare("INSERT INTO app_sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)")
    .run(tokenHash(token), userId, new Date().toISOString(), new Date(Date.now() + SESSION_TTL_MS).toISOString());
  return token;
}

/** Resolve a session token to its user; expires and unknown tokens yield null. */
export function resolveSession(token: string): AppUser | null {
  if (!token) return null;
  const row = openDataDb()
    .prepare(
      `SELECT u.id AS id, u.username AS username, s.expires_at AS expires_at
       FROM app_sessions s JOIN app_users u ON u.id = s.user_id
       WHERE s.token_hash = ?`,
    )
    .get(tokenHash(token)) as { id: string; username: string; expires_at: string } | undefined;
  if (!row) return null;
  if (Date.parse(row.expires_at) < Date.now()) {
    openDataDb().prepare("DELETE FROM app_sessions WHERE token_hash = ?").run(tokenHash(token));
    return null;
  }
  return { id: row.id, username: row.username };
}

export function deleteSession(token: string): void {
  if (token) openDataDb().prepare("DELETE FROM app_sessions WHERE token_hash = ?").run(tokenHash(token));
}
