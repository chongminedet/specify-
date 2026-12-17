/**
 * M3 crawler for the public MIVA documentation (PM M3 task 2026-11-24).
 *
 * Scope and politeness:
 *  - seed list: docs/kb-seed-list.md (the fifteen-page table; URLs are taken
 *    from that table only — nothing is guessed);
 *  - fetches go through the SINGLE promise-tail queue (one request at a time),
 *    unauthenticated (public pages), with a fixed 1.5 s delay between requests
 *    matching the acquisition rate documented in the seed list;
 *  - NEVER leaves miva.edu.ng (redirect hops included). Anything else throws.
 *
 * Output per page: fixtures/kb/<slug>.txt (plain text) plus a <slug>.meta.txt
 * sidecar with url, title, fetch date and content hash ONLY. No cookies, no
 * HTML dumps, no secrets.
 *
 * PDF handling (PM M3 task): docs/kb-seed-list.md reports NO PDF links on the
 * fifteen seed pages (verified case-insensitively over fixtures/public on
 * 2026-11-22) and instructs that no PDF corpus entries be manufactured.
 * TODO: when a real PDF URL appears in the seed list, add the unpdf@2.2.1
 * extraction path here (text/metadata/links only, no OCR) and install unpdf
 * at that time. unpdf is intentionally NOT installed yet.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { load } from "cheerio";
import { PROJECT_ROOT, originAndPath } from "../lib/config.js";
import { readStateFile } from "../lib/data.js";
import { enqueue } from "../lib/queue.js";
import { requireSelector } from "../selectors.js";

const SITE_HOST = "miva.edu.ng";
const REQUEST_DELAY_MS = 1500; // fixed polite delay between requests
const MAX_HOPS = 5;

const seedListFile = join(PROJECT_ROOT, "docs", "kb-seed-list.md");
const outDir = join(PROJECT_ROOT, "fixtures", "kb");
const userAgentFile = join(PROJECT_ROOT, "user-agent.txt");

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function normalize(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

function slugOf(url: string): string {
  const path = new URL(url).pathname.replace(/\/+$/, "");
  return path === "" ? "home" : path.split("/").filter(Boolean).join("-") || "home";
}

function onSite(u: URL): boolean {
  const h = u.hostname.toLowerCase();
  return h === SITE_HOST || h.endsWith(`.${SITE_HOST}`);
}

/** Parse ONLY the fifteen-seed-pages table in docs/kb-seed-list.md. */
export function parseSeeds(): Array<{ label: string; url: string }> {
  const md = readFileSync(seedListFile, "utf8");
  const start = md.indexOf("## Fifteen seed pages");
  const end = md.indexOf("\n## ", start + 1);
  const table = start >= 0 ? md.slice(start, end > 0 ? end : undefined) : md;
  const seeds: Array<{ label: string; url: string }> = [];
  const seen = new Set<string>();
  for (const row of table.split("\n")) {
    if (!row.trim().startsWith("|")) continue;
    const m = /\[([^\]]+)\]\((https:\/\/miva\.edu\.ng[^)\s]+)\)/.exec(row);
    if (!m) continue;
    const url = m[2];
    if (seen.has(url)) continue;
    seen.add(url);
    seeds.push({ label: normalize(m[1]), url });
  }
  return seeds;
}

/**
 * Plain-text extraction. Navigation, footer, headers, cookie-consent and form
 * markup are dropped where possible (docs/kb-seed-list.md ingestion notes) so
 * site-wide boilerplate does not dominate retrieval.
 */
function extractText(html: string): { title: string; text: string } {
  const $ = load(html);
  $("script, style, noscript, svg, iframe, form, nav, footer, header, aside").remove();
  $("*").each((_i, el) => {
    const marks = `${$(el).attr("class") ?? ""} ${$(el).attr("id") ?? ""}`;
    if (/cookie|consent/i.test(marks)) $(el).remove();
  });
  const title = normalize($(requireSelector("doc.title")).first().text());
  const lines: string[] = [];
  const seen = new Set<string>();
  $("body")
    .find("h1, h2, h3, h4, h5, h6, p, li, td, blockquote")
    .each((_i, el) => {
      const t = normalize($(el).text());
      if (t && !seen.has(t)) {
        seen.add(t);
        lines.push(t);
      }
    });
  return { title, text: lines.join("\n") };
}

/**
 * One unauthenticated GET through the single queue. Redirects are followed
 * MANUALLY and only inside miva.edu.ng; anything off-site throws.
 */
async function fetchPublic(startUrl: string): Promise<{ status: number; url: string; text: string }> {
  let current = new URL(startUrl);
  // Guard (m3-review must-fix 2026-11-24): the seed regex is a prefix match
  // (https://miva.edu.ng...), so a crafted seed like miva.edu.ng.evil.com
  // would pass parseSeeds. onSite() is exact-host or subdomain-suffix, so it
  // rejects that. Applied to the INITIAL url too, not only redirect hops.
  if (!onSite(current)) {
    throw new Error(`Refusing to crawl outside ${SITE_HOST}: ${originAndPath(current)}`);
  }
  for (let hop = 0; hop <= MAX_HOPS; hop++) {
    const target = current;
    const res = await enqueue(`GET ${originAndPath(target)}`, () =>
      fetch(target, {
        redirect: "manual",
        headers: { "User-Agent": userAgent(), Accept: "text/html,application/xhtml+xml" },
      }),
    );
    const isRedirect = res.status >= 300 && res.status < 400;
    if (isRedirect && res.headers.get("location")) {
      const next = new URL(res.headers.get("location") as string, target);
      if (!onSite(next)) {
        throw new Error(
          `Refusing to crawl outside ${SITE_HOST}: ${originAndPath(target)} -> ${originAndPath(next)}`,
        );
      }
      current = next;
      continue;
    }
    return { status: res.status, url: originAndPath(target), text: await res.text() };
  }
  throw new Error(`Too many redirects (>${MAX_HOPS}) starting at ${originAndPath(startUrl)}`);
}

function userAgent(): string {
  // Reuse the exact desktop UA captured at login when available (same read
  // path); otherwise a stable crawler UA with NO browser version number
  // (decisions.md section 5: never hardcode a moving Chrome version).
  try {
    const ua = readStateFile("user-agent.txt").trim();
    if (ua) return ua;
  } catch {
    // fall through
  }
  return "school-help-agent-kb-crawler/0.1";
}

async function crawlOne(seed: { label: string; url: string }): Promise<void> {
  console.log(`Fetching ${seed.url} ...`);
  const page = await fetchPublic(seed.url);
  if (page.status !== 200) {
    throw new Error(`Unexpected HTTP ${page.status} for ${seed.url} (seed list recorded 200 for every page).`);
  }
  const { title, text } = extractText(page.text);
  const contentHash = createHash("sha256").update(text, "utf8").digest("hex");
  const slug = slugOf(seed.url);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, `${slug}.txt`), text, "utf8");
  writeFileSync(
    join(outDir, `${slug}.meta.txt`),
    `url: ${seed.url}\ntitle: ${title}\nfetched: ${new Date().toISOString()}\ncontent_hash: ${contentHash}\n`,
    "utf8",
  );
  console.log(`Saved fixtures/kb/${slug}.txt (${text.length} chars, title: ${title})`);
}

async function main(): Promise<void> {
  const seeds = parseSeeds();
  if (seeds.length === 0) {
    throw new Error(`No seed URLs found in ${seedListFile} (expected the fifteen-page table).`);
  }
  console.log(`Crawling ${seeds.length} seed pages on ${SITE_HOST} (one request at a time, ${REQUEST_DELAY_MS} ms delay)...`);
  for (const seed of seeds) {
    await crawlOne(seed); // sequential on purpose: single queue + polite delay
    await sleep(REQUEST_DELAY_MS);
  }
  console.log(`Done. Crawled ${seeds.length} pages into fixtures/kb.`);
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
