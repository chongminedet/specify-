/**
 * M9 getForumThread — read-only view of a forum activity's posts.
 *
 * GET of /mod/forum/view.php?id=<cmid> through the shared session reader.
 * Nothing is posted, replied to, or marked read. Selectors come from the
 * VERIFIED `activity.forum*` entries in src/selectors.ts (captured from
 * fixtures/lms/forum-a.html on 2026-12-03).
 *
 * Usage:
 *   npm run forum -- <cmid> [limit]
 *   e.g. npm run forum -- 14033 20   (cmid = the id= in the activity URL)
 */
import { pathToFileURL } from "node:url";
import { load, type CheerioAPI } from "cheerio";
import { lmsOrigin, readPage } from "../auth/read.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { requireSelector } from "../selectors.js";

export const DEFAULT_POST_LIMIT = 20;
const MAX_POST_LIMIT = 200;

export interface ForumPost {
  subject: string;
  author: string;
  time: string;
  body: string;
  isReply: boolean;
}

export interface ForumThreadReport {
  title: string;
  /** Posts present in the page HTML (replies may be lazy-loaded and absent). */
  totalPostsOnPage: number;
  posts: ForumPost[];
  notes: string[];
  /** Link to the forum page on MIVA (id= only, no session data). */
  openUrl?: string;
}

function normalize(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

export function parseForumPage(html: string, limit: number): ForumThreadReport {
  const $: CheerioAPI = load(html);
  const postEls = $(requireSelector("activity.forumPost"));
  const title = normalize($("h1").first().text()) || "unknown";
  const notes: string[] = [];

  if (postEls.length === 0) {
    const noDiscuss = $(".forumnodiscuss").text().trim();
    if (noDiscuss) return { title, totalPostsOnPage: 0, posts: [], notes: [normalize(noDiscuss)] };
    throw new Error("Unexpected forum page shape: no posts and no empty-forum notice. Refusing to guess.");
  }

  // Only the first `limit` posts are read: the loop stops there instead of
  // walking every post on a long thread (2,500+ on the captured page).
  const sSubject = requireSelector("activity.forumPostSubject");
  const sAuthor = requireSelector("activity.forumPostAuthorImg");
  const sTime = requireSelector("activity.forumPostTime");
  const sBody = requireSelector("activity.forumPostBody");
  const posts: ForumPost[] = [];
  const count = Math.min(postEls.length, limit);
  for (let i = 0; i < count; i++) {
    const post = postEls.eq(i);
    const subject = normalize(post.find(sSubject).first().text()) || "unknown";
    const alt = post.find(sAuthor).first().attr("alt") ?? "";
    const author = normalize(alt.replace(/^Picture of\s*/, "")) || "unknown";
    const time = normalize(post.find(sTime).first().text()) || "unknown";
    const body = normalize(post.find(sBody).first().text()) || "unknown";
    posts.push({ subject, author, time, body, isReply: /^Re:/i.test(subject) });
  }

  if (postEls.length > posts.length) {
    notes.push(`Showing the first ${posts.length} of ${postEls.length} posts on the page (raise the limit to see more).`);
  }
  return { title, totalPostsOnPage: postEls.length, posts, notes };
}

/**
 * Parsed results kept for a few minutes. Parsing a 430 KB thread takes seconds,
 * so a repeat request for the same forum returns from memory. Never persisted.
 */
const FORUM_RESULT_TTL_MS = 5 * 60 * 1000;
const forumResultCache = new Map<string, { at: number; report: ForumThreadReport }>();

export async function getForumThread(cmid: number, limit = DEFAULT_POST_LIMIT): Promise<ForumThreadReport> {
  if (!Number.isSafeInteger(cmid) || cmid < 1) throw new Error("cmid must be a positive integer.");
  const capped = Math.min(Math.max(1, Math.floor(limit)), MAX_POST_LIMIT);
  const key = `${cmid}:${capped}`;
  const hit = forumResultCache.get(key);
  if (hit && Date.now() - hit.at < FORUM_RESULT_TTL_MS) return hit.report;

  const openUrl = `${lmsOrigin()}/mod/forum/view.php?id=${cmid}`;
  const page = await readPage(openUrl);
  if (page.status >= 400) throw new Error(`Forum unavailable (HTTP ${page.status}).`);
  const report = { ...parseForumPage(page.text, capped), openUrl };
  forumResultCache.set(key, { at: Date.now(), report });
  return report;
}

export function formatForumThread(report: ForumThreadReport): string {
  const lines = [`Forum: ${report.title}`, `Posts on page: ${report.totalPostsOnPage}`];
  for (const post of report.posts) {
    lines.push("", `${post.isReply ? "  ↳ " : ""}${post.subject}`, `  by ${post.author} | ${post.time}`, `  ${post.body}`);
  }
  for (const note of report.notes) lines.push("", note);
  if (report.openUrl) lines.push("", `Open on MIVA: ${report.openUrl}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((arg) => arg !== "--");
  const cmid = Number(argv[0]);
  const limit = argv[1] ? Number(argv[1]) : DEFAULT_POST_LIMIT;
  if (!Number.isSafeInteger(cmid) || cmid < 1) {
    throw new Error("Usage: npm run forum -- <cmid> [limit]");
  }
  const release = await acquireSchoolAccountLock("forum");
  try {
    console.log(formatForumThread(await getForumThread(cmid, limit)));
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
