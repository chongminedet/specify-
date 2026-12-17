/**
 * Current-user context (multi-user).
 *
 * Every school read/write and every session-store call resolves its owner
 * through currentUserId(). The HTTP layer wraps each request in runAsUser()
 * (AsyncLocalStorage, so queued school requests keep their owner even when
 * user A's request sits in the queue behind user B's). CLI tools and the MCP
 * server run outside any context and get DEFAULT_USER, preserving the
 * original single-user behavior exactly.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { join } from "node:path";
import { PROJECT_ROOT } from "./config.js";

/** The legacy single-user identity: CLI tools and pre-multi-user data. */
export const DEFAULT_USER = "default";

const als = new AsyncLocalStorage<string>();

export function currentUserId(): string {
  return als.getStore() ?? DEFAULT_USER;
}

export function runAsUser<T>(userId: string, fn: () => T): T {
  return als.run(userId, fn);
}

/**
 * Bind the current async execution (one HTTP request handler) to a user.
 * enterWith scopes every later await in this request without wrapping the
 * whole handler body in runAsUser.
 */
export function enterUser(userId: string): void {
  als.enterWith(userId);
}

/**
 * Per-user pending-ticket state file. The legacy name stays for DEFAULT_USER
 * so existing CLI flows and the queue's cross-process reservation keep
 * working; web users each get their own file (their own school account).
 */
export function pendingTicketPath(): string {
  const uid = currentUserId();
  return uid === DEFAULT_USER
    ? join(PROJECT_ROOT, "pending-ticket.json")
    : join(PROJECT_ROOT, `pending-ticket-${uid}.json`);
}

/** Per-user download folder: MIVA_Downloads/<user>/ (downloadsDir below). */
export function userFolderName(): string {
  return currentUserId();
}
