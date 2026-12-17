/**
 * Local drafts for quiz and forum work (M9).
 *
 * Drafts are typed by the student and kept in .data/drafts.json (gitignored).
 * They are never sent to MIVA and never passed to the assistant. The store is
 * a plain JSON file written atomically, one entry per quiz or forum.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PROJECT_ROOT } from "./config.js";
import { currentUserId } from "./user-context.js";

export type DraftKind = "quiz" | "forum";

export interface DraftEntry {
  kind: DraftKind;
  cmid: number;
  text: string;
  updatedAt: string;
}

export const MAX_DRAFT_CHARS = 20_000;

/** Per-user drafts file (multi-user): each account keeps its own drafts. */
function draftsFile(): string {
  return join(PROJECT_ROOT, ".data", `drafts-${currentUserId()}.json`);
}

function keyOf(kind: DraftKind, cmid: number): string {
  return `${kind}:${cmid}`;
}

function readAll(file = draftsFile()): Record<string, DraftEntry> {
  if (!existsSync(file)) return {};
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, DraftEntry>) : {};
  } catch {
    // A corrupt file is not silently overwritten with an empty store.
    throw new Error("Drafts file is unreadable; fix or move .data/drafts.json before saving again.");
  }
}

function writeAll(entries: Record<string, DraftEntry>, file = draftsFile()): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2), "utf8");
  renameSync(tmp, file);
}

export function getDraft(kind: DraftKind, cmid: number, file?: string): DraftEntry | undefined {
  return readAll(file)[keyOf(kind, cmid)];
}

export function listDrafts(file?: string): DraftEntry[] {
  return Object.values(readAll(file)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Save text as the draft for this quiz or forum. Empty text clears it. */
export function saveDraft(kind: DraftKind, cmid: number, text: string, file?: string): DraftEntry | undefined {
  if (!Number.isSafeInteger(cmid) || cmid < 1) throw new Error("cmid must be a positive whole number.");
  if (text.length > MAX_DRAFT_CHARS) throw new Error(`Draft is longer than ${MAX_DRAFT_CHARS} characters.`);
  const entries = readAll(file);
  const key = keyOf(kind, cmid);
  if (text.trim() === "") {
    delete entries[key];
    writeAll(entries, file);
    return undefined;
  }
  const entry: DraftEntry = { kind, cmid, text, updatedAt: new Date().toISOString() };
  entries[key] = entry;
  writeAll(entries, file);
  return entry;
}
