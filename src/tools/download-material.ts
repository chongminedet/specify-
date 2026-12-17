/**
 * V2 Phase 4 — downloadMaterial: fetch a school file through the session and
 * save it under <project>/MIVA_Downloads.
 *
 * Contract:
 *  - READ-ONLY on the school site: a single GET through
 *    fetchBytesWithSession (same single queue, manual redirects, login hop ->
 *    SESSION_EXPIRED and school-host-only rules as every other read). Nothing
 *    is ever written to the LMS; the only write is the local file.
 *  - The body arrives as BYTES, never res.text(): UTF-8 decoding corrupts
 *    PDFs and Office files. The read cache is bypassed by design — a cached
 *    TEXT body would be lossy for binary data — so every download is a fresh
 *    network read.
 *  - filename is optional and always sanitized: path separators and
 *    Windows-invalid characters are replaced, ".." cannot survive, the length
 *    is capped, and collisions get " (1)", " (2)", ... . When omitted, the
 *    name comes from Content-Disposition, then the URL path (a generic
 *    view.php becomes <module>-<id>), and a missing extension is completed
 *    from the Content-Type.
 *  - Printed URLs are origin+path only (originAndPath): a query string may
 *    carry one-time values (hard constraint 5).
 *
 * Honest reporting: an HTML response is saved with a .html extension and
 * flagged — that URL was a page, not the file itself. A URL (or redirect)
 * leaving the school domain is refused, same rule as scrapePage.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { fetchBytesWithSession, isSchoolHost, SessionExpiredError } from "../auth/read.js";
import { PROJECT_ROOT, baseUrl, originAndPath } from "../lib/config.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { userFolderName } from "../lib/user-context.js";

/** Where downloads land (created on first use). DOWNLOADS_DIR overrides the
 *  root so hosting can point it at a persistent volume. */
export function downloadDir(): string {
  const root = (process.env.DOWNLOADS_DIR ?? "").trim();
  return root ? resolve(root, userFolderName()) : join(PROJECT_ROOT, "MIVA_Downloads", userFolderName());
}

export interface DownloadResult {
  /** Absolute path of the saved file. */
  path: string;
  filename: string;
  bytes: number;
  status: number;
  contentType: string | null;
  /** origin+path only — never a query string. */
  sourceUrl: string;
  notes: string[];
}

/** Windows-invalid filename characters and control codes. */
const WINDOWS_INVALID = /[<>:"/\\|?*\x00-\x1f]/g;

/** Generic endpoint names that say nothing about the file. */
const GENERIC_ENDPOINT = /^(view|index|default)\.php$/i;

/** Content-Type -> extension, for names that arrive without one. */
const EXT_BY_CONTENT_TYPE: Record<string, string> = {
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "application/x-zip-compressed": ".zip",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "application/msword": ".doc",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": ".docx",
  "application/vnd.ms-powerpoint": ".ppt",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": ".pptx",
  "text/html": ".html",
  "text/plain": ".txt",
};

/** Fail closed BEFORE any request leaves the process. */
function schoolUrl(rawUrl: string): URL {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error(
      "downloadMaterial needs a URL, e.g. https://lms.miva.university/mod/url/view.php?id=166070",
    );
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`Not a valid absolute URL: ${trimmed.slice(0, 120)}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http(s) URLs can be downloaded (got ${url.protocol}).`);
  }
  if (!isSchoolHost(url)) {
    const baseHost = new URL(baseUrl()).hostname.toLowerCase();
    const schoolDomain = baseHost.split(".").slice(-2).join(".");
    throw new Error(
      `Refusing to fetch off the school domain: ${originAndPath(url)}\n` +
        `School pages live under ${schoolDomain} (e.g. lms., sis., class.${schoolDomain}).`,
    );
  }
  return url;
}

/**
 * Make a string safe as a single filename on Windows: separators and invalid
 * characters replaced, trailing dots/spaces removed (a name of only dots
 * becomes empty, so ".." cannot escape the folder), length capped with the
 * extension preserved. Returns "" when nothing usable is left.
 */
export function sanitizeFilename(raw: string): string {
  let name = raw.replace(WINDOWS_INVALID, "_").trim().replace(/[. ]+$/, "");
  if (!name) return "";
  if (name.length > 180) {
    const ext = extname(name).slice(0, 12);
    name = name.slice(0, 180 - ext.length) + ext;
  }
  return name;
}

/** filename from Content-Disposition: filename*=UTF-8''.. first, then filename=.. */
function fromContentDisposition(cd: string | null): string | undefined {
  if (!cd) return undefined;
  const star = cd.match(/filename\*\s*=\s*UTF-8''([^;]+)/i);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch {
      // fall through to the plain form
    }
  }
  const plain = cd.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i);
  const value = plain?.[1] ?? plain?.[2];
  return value?.trim() || undefined;
}

/**
 * Fallback name from the URL path: the last segment when it is meaningful,
 * otherwise <module>-<id> for /mod/<module>/view.php?id=<id>, else "material".
 */
function fromUrlPath(url: URL): string {
  const segment = basename(url.pathname);
  if (segment && !GENERIC_ENDPOINT.test(segment)) return segment;
  const mod = url.pathname.match(/^\/mod\/([^/]+)\//)?.[1];
  const id = url.searchParams.get("id");
  if (mod) return `${mod}${id ? `-${id}` : ""}`;
  return "material";
}

export function withExtension(name: string, contentType: string | null): string {
  if (extname(name)) return name;
  const ct = (contentType ?? "").toLowerCase().split(";")[0].trim();
  const ext = EXT_BY_CONTENT_TYPE[ct];
  return ext ? name + ext : name;
}

/** Never overwrite silently: "name (1).ext", "name (2).ext", ... */
export function uniquePath(dir: string, filename: string): string {
  const first = join(dir, filename);
  if (!existsSync(first)) return first;
  const ext = extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  for (let n = 1; n < 1000; n++) {
    const candidate = join(dir, `${stem} (${n})${ext}`);
    if (!existsSync(candidate)) return candidate;
  }
  throw new Error(`Could not find a free filename for ${filename} in ${dir}.`);
}

/**
 * Download one school file and save it locally. Throws SESSION_EXPIRED (same
 * class as the read tools) when the session is gone; throws a clear error for
 * a bad/off-school URL, a non-200 response, or an empty body — never saves a
 * partial file, never writes outside MIVA_Downloads.
 */
export async function downloadMaterial(
  rawUrl: string,
  rawFilename?: string,
): Promise<DownloadResult> {
  const target = schoolUrl(rawUrl); // fails closed BEFORE any request
  const file = await fetchBytesWithSession(target.toString());
  const notes: string[] = [];

  if (file.status !== 200) {
    throw new Error(
      `Download failed: HTTP ${file.status} at ${file.url}` +
        (file.bytes.length ? ` (${file.bytes.length} bytes returned)` : "") +
        `.`,
    );
  }
  if (file.bytes.length === 0) {
    throw new Error(`Download failed: the server returned an empty body at ${file.url}.`);
  }

  // Pick the name: caller's filename first, then Content-Disposition, then URL.
  let filename = "";
  if (rawFilename?.trim()) {
    filename = sanitizeFilename(rawFilename.trim());
    if (!filename) {
      throw new Error(
        `filename ${JSON.stringify(rawFilename.trim().slice(0, 60))} is empty after sanitizing — give a plain name like week1.pdf`,
      );
    }
    filename = withExtension(filename, file.contentType);
  } else {
    const fromCd = fromContentDisposition(file.contentDisposition);
    filename = sanitizeFilename(fromCd ?? "") || sanitizeFilename(fromUrlPath(target));
    filename = withExtension(filename, file.contentType);
  }

  // An HTML answer is a PAGE, not the file — never keep a .pdf name on it,
  // and always say so in the output.
  const contentType = (file.contentType ?? "").toLowerCase();
  if (contentType.includes("text/html")) {
    if (extname(filename).toLowerCase() !== ".html") {
      const ext = extname(filename);
      filename = (ext ? filename.slice(0, -ext.length) : filename) + ".html";
    }
    notes.push(
      "The URL returned an HTML page, not a file — saved as .html. This is likely a lesson page that embeds the document; open it to find the real file link.",
    );
  }
  if (!extname(filename)) {
    notes.push("The server declared no file type, so the file was saved without an extension.");
  }

  const dir = downloadDir();
  mkdirSync(dir, { recursive: true });
  const path = uniquePath(dir, filename);
  writeFileSync(path, file.bytes);

  return {
    path,
    filename: basename(path),
    bytes: file.bytes.length,
    status: file.status,
    contentType: file.contentType,
    sourceUrl: file.url,
    notes,
  };
}

/** Plain-text rendering shared by the MCP tool and the CLI. */
export function formatDownload(result: DownloadResult): string {
  const lines = [
    `Saved: ${result.path}`,
    `Size: ${result.bytes} bytes | Status: HTTP ${result.status} | Content-Type: ${result.contentType ?? "unknown"}`,
    `Source: ${result.sourceUrl}`,
  ];
  for (const note of result.notes) lines.push(`Note: ${note}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI: npm run download -- <url> [filename]
// (a download is read-only on the school site; running the CLI just writes
// the local file)
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const [url, filename] = args;
  if (!url) {
    console.error("Usage: npm run download -- <url> [filename]");
    console.error('  e.g. npm run download -- "https://lms.miva.university/mod/url/view.php?id=166070" week1.pdf');
    process.exit(1);
  }
  // Cross-process school-account lock, same as every other interactive CLI.
  const release = await acquireSchoolAccountLock("download");
  try {
    process.stdout.write(`${formatDownload(await downloadMaterial(url, filename))}\n`);
  } finally {
    release();
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((err: unknown) => {
    if (err instanceof SessionExpiredError) {
      console.error(err.message);
      process.exit(3);
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
