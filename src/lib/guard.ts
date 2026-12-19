/**
 * M1 guard: no read may happen before a login session exists.
 *
 * V2 (Phase 1): the session lives in .data/app.sqlite (cookies table), not in
 * a raw auth.json file. A legacy auth.json left over from earlier milestones
 * is imported once and deleted on the way through. Cookie values are never
 * read or logged here — only their existence counts (hard constraint 5).
 */
import { sessionDbPath } from "./data.js";
import { hasSession, migrateLegacyAuthFile } from "../auth/store.js";

export function requireAuthState(): string {
  migrateLegacyAuthFile();
  if (!hasSession()) {
    throw new Error(
      `M1 guard: no login session found in ${sessionDbPath()}\n` +
        `Nothing can be read from the school site before you log in once.\n` +
        `Sign in again in the app (account panel, person icon), or run: npm run login\n` +
        `(then run: npm run m1:prove to verify the dashboard read)`,
    );
  }
  return sessionDbPath();
}
