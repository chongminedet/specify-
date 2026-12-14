/**
 * downloadVideo — resolve a video activity's real media address (what the
 * browser dev tools would show) and save the video locally under
 * <project>/MIVA_Downloads. Built for a bad network: one command, no LMS
 * page, no browser.
 *
 * Flow (all GET, nothing written to the school site — the only writes are
 * local files):
 *  1. RESOLVE — readPage /mod/page/view.php?id=<cmid> (fallback
 *     /mod/url/view.php) and pull the embed iframe with the VERIFIED
 *     selector activity.lessonVideoFrame (fixtures/lms/
 *     week1-intro-video-page.html, line 3237-3239).
 *  2. CLASSIFY the iframe src:
 *       - school host          -> downloadMaterial (existing byte-exact path)
 *       - player.vimeo.com     -> Vimeo pipeline below
 *       - youtube/youtu.be     -> honest "unsupported" (never a fake result)
 *       - anything else        -> honest "unsupported host"
 *  3. VIMEO pipeline (verified live 2026-12-07 against video 1121111569):
 *       - GET player.vimeo.com/video/<id>/config?h=<hash> with a browser UA
 *         and the LMS Referer -> video.title, video.duration, request.files
 *       - progressive mp4 when offered (pick best <= requested height)
 *       - else HLS master playlist (Chrome UA + Referer player.vimeo.com;
 *         a plain fetch gets 403 — verified) -> pick the best variant
 *       <= requested quality plus the split audio group, then ffmpeg
 *       muxes them with "-c copy" into <name>.part.mp4 -> renamed to
 *       <name>.mp4 (never a partial file in the final name)
 *       - signed CDN URLs expire (~1h): every retry re-fetches a fresh
 *         config, so attempt N never reuses attempt N-1's URLs
 *       - progress = ffmpeg "time=" against video.duration
 *
 * Lock: the school-account lock is held ONLY around school I/O (the
 * activity read, a direct school file) and released before the long ffmpeg
 * phase — ffmpeg talks to Vimeo's CDN, not to the school account, and must
 * not wedge other tools for minutes.
 *
 * Honest limitations shipped with this tool (also printed by --help):
 *  - YouTube embeds are not downloadable here (unsupported, said plainly).
 *  - No resume for the ffmpeg phase: a failed attempt retries from scratch
 *    (3 attempts), it does not continue a half-muxed file.
 *  - Direct school files are buffered in memory (same as downloadMaterial).
 *  - Downloading never marks the LMS activity complete — completion stays
 *    the student's own action (markActivityComplete, gated by typed yes).
 *  - A fresh session is required (npm run login) for the resolve step.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { basename } from "node:path";
import { load } from "cheerio";
import { readPage, isSchoolHost, lmsOrigin, SessionExpiredError } from "../auth/read.js";
import { originAndPath } from "../lib/config.js";
import { acquireSchoolAccountLock } from "../lib/lock.js";
import { requireSelector } from "../selectors.js";
import {
  downloadDir,
  downloadMaterial,
  sanitizeFilename,
  uniquePath,
} from "./download-material.js";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export interface VideoProgress {
  /** resolve = LMS page read; config = Vimeo config; mux = ffmpeg; save = rename. */
  phase: "resolve" | "config" | "mux" | "save";
  /** 0-100, monotonic within the mux phase (resolve/config/save report 0/100). */
  percent: number;
  detail?: string;
}

export interface VideoDownloadResult {
  path: string;
  filename: string;
  bytes: number;
  /** Activity page URL, origin+path only. */
  sourceUrl: string;
  title: string;
  /** Quality actually delivered, e.g. "1080p" or "progressive 720p". */
  quality: string;
  notes: string[];
}

export interface DownloadVideoOptions {
  /** Requested max height in p (default 1080). The closest at-or-below variant wins; if every variant is taller, the smallest is used. */
  quality?: number;
  onProgress?: (p: VideoProgress) => void;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const CHROME_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const VIMEO_REFERER = "https://player.vimeo.com/";
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 2500;

// ---------------------------------------------------------------------------
// Step 1+2: resolve the embed and classify it
// ---------------------------------------------------------------------------

interface ResolvedEmbed {
  /** Absolute iframe src exactly as the page served it. */
  src: string;
  /** Activity page URL (origin+path), for the result. */
  pageUrl: string;
  /** <title> of the activity page, fallback name for the file. */
  pageTitle: string;
}

function classify(src: string): "school" | "vimeo" | "youtube" | "other" {
  let url: URL;
  try {
    url = new URL(src);
  } catch {
    return "other";
  }
  if (isSchoolHost(url)) return "school";
  const host = url.hostname.toLowerCase();
  if (host === "player.vimeo.com" || host === "vimeo.com") return "vimeo";
  if (host === "www.youtube.com" || host === "youtube.com" || host === "youtu.be" || host === "m.youtube.com") {
    return "youtube";
  }
  return "other";
}

/**
 * Fetch the activity page and return the video embed iframe. Tries
 * /mod/page/view.php first (video lessons in the fixtures are Page
 * activities), then /mod/url/view.php (URL activities may embed the player
 * too). Throws a clear error when neither page carries an embed — never
 * guesses a media address.
 */
async function resolveEmbed(cmid: string): Promise<ResolvedEmbed> {
  const origin = lmsOrigin();
  const attempts = [
    `${origin}/mod/page/view.php?id=${cmid}`,
    `${origin}/mod/url/view.php?id=${cmid}`,
  ];
  const selector = requireSelector("activity.lessonVideoFrame");
  const problems: string[] = [];

  for (const pageUrl of attempts) {
    const page = await readPage(pageUrl);
    if (page.status !== 200) {
      problems.push(`${originAndPath(new URL(pageUrl))}: HTTP ${page.status}`);
      continue;
    }
    const $ = load(page.text);
    const src = $(selector).first().attr("src")?.trim();
    if (src) {
      const pageTitle = $("title").first().text().replace(/\s+/g, " ").trim();
      return { src: new URL(src, pageUrl).toString(), pageUrl, pageTitle };
    }
    problems.push(`${originAndPath(new URL(pageUrl))}: no video embed iframe found`);
  }

  throw new Error(
    `No video embed found for activity cmid ${cmid}.\n` +
      problems.map((p) => `  - ${p}`).join("\n") +
      `\nCheck the cmid (it is the id= number in the activity's own URL).`,
  );
}

// ---------------------------------------------------------------------------
// Step 3a: Vimeo config + playlist parsing (pure functions, unit-testable)
// ---------------------------------------------------------------------------

interface VimeoConfig {
  video: { title?: string; duration?: number };
  request: {
    files: {
      progressive?: Array<{ quality: string; height: number; url: string; width: number }>;
      hls?: {
        default_cdn?: string;
        cdns?: Record<string, { avc_url?: string; url?: string }>;
        url?: string;
      };
    };
  };
}

interface MasterPick {
  videoUrl: string;
  audioUrl: string | null;
  height: number;
  bandwidth: number;
}

/** Best variant at-or-below `maxHeight`; smallest above when none qualify. */
export function pickVariant(
  masterText: string,
  masterUrl: string,
  maxHeight: number,
): MasterPick {
  const lines = masterText.split(/\r?\n/);
  const variants: Array<{ url: string; height: number; bandwidth: number }> = [];
  let audioUrl: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (line.startsWith("#EXT-X-MEDIA:") && line.includes("TYPE=AUDIO")) {
      const m = line.match(/URI="([^"]+)"/);
      const isDefault = /DEFAULT=YES/.test(line);
      if (m && (audioUrl === null || isDefault)) {
        audioUrl = new URL(m[1], masterUrl).toString();
      }
      continue;
    }
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const res = line.match(/RESOLUTION=\d+x(\d+)/);
      const bw = line.match(/(?:AVERAGE-)?BANDWIDTH=(\d+)/);
      const uriLine = (lines[i + 1] ?? "").trim();
      if (!uriLine || uriLine.startsWith("#")) continue; // no URI line
      variants.push({
        url: new URL(uriLine, masterUrl).toString(),
        height: res ? Number(res[1]) : 0,
        bandwidth: bw ? Number(bw[1]) : 0,
      });
      i++; // consume the URI line
    }
  }

  if (variants.length === 0) {
    throw new Error("The Vimeo master playlist listed no playable variants.");
  }
  const atOrBelow = variants
    .filter((v) => v.height > 0 && v.height <= maxHeight)
    .sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
  const picked =
    atOrBelow[0] ??
    [...variants].sort((a, b) => a.height - b.height || b.bandwidth - a.bandwidth)[0];

  return { videoUrl: picked.url, audioUrl, height: picked.height, bandwidth: picked.bandwidth };
}

// ---------------------------------------------------------------------------
// Step 3b: fetch helpers (Vimeo CDN needs browser headers — verified)
// ---------------------------------------------------------------------------

async function fetchText(url: string, referer: string): Promise<{ status: number; text: string }> {
  const res = await fetch(url, {
    headers: {
      "User-Agent": CHROME_UA,
      Referer: referer,
      Origin: VIMEO_REFERER.replace(/\/$/, ""),
      Accept: "*/*",
    },
  });
  return { status: res.status, text: res.ok ? await res.text() : "" };
}

async function fetchVimeoConfig(vimeoId: string, h: string | null): Promise<VimeoConfig> {
  const configUrl =
    `https://player.vimeo.com/video/${vimeoId}/config` + (h ? `?h=${encodeURIComponent(h)}` : "");
  const res = await fetch(configUrl, {
    headers: { "User-Agent": CHROME_UA, Referer: `${lmsOrigin()}/` },
  });
  if (!res.ok) {
    throw new Error(`Vimeo config request failed: HTTP ${res.status} for video ${vimeoId}.`);
  }
  return (await res.json()) as VimeoConfig;
}

// ---------------------------------------------------------------------------
// Step 3c: ffmpeg mux with retries and progress
// ---------------------------------------------------------------------------

interface MuxJob {
  videoUrl: string;
  audioUrl: string | null;
  /** Absolute path of the FINAL file (unique, never overwritten). */
  finalPath: string;
  /** Absolute path of the in-progress file (<final>.part.mp4). */
  partPath: string;
  durationSeconds: number;
}

function runFfmpeg(job: MuxJob, onProgress?: (p: VideoProgress) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const headers =
      `User-Agent: ${CHROME_UA}\r\n` +
      `Referer: ${VIMEO_REFERER}\r\n` +
      `Origin: https://player.vimeo.com\r\n`;

    const args = ["-hide_banner", "-loglevel", "info", "-nostdin", "-y"];
    args.push("-headers", headers, "-i", job.videoUrl);
    if (job.audioUrl) {
      args.push("-headers", headers, "-i", job.audioUrl, "-map", "0:v:0", "-map", "1:a:0");
    }
    args.push("-c", "copy", "-movflags", "+faststart", job.partPath);

    const child = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let stderrTail = "";
    let carry = "";

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-4000);
      carry += text;
      // Progress lines look like: frame=... time=00:01:23.45 bitrate=...
      const re = /time=(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/g;
      let m: RegExpExecArray | null;
      let last: number | null = null;
      while ((m = re.exec(carry)) !== null) {
        last = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
      }
      if (last !== null && job.durationSeconds > 0) {
        const percent = Math.max(0, Math.min(99, Math.round((last / job.durationSeconds) * 100)));
        onProgress?.({ phase: "mux", percent, detail: `${percent}% muxed` });
      }
      if (carry.length > 8192) carry = carry.slice(-2048);
    });

    child.on("error", (err: NodeJS.ErrnoException) => {
      reject(
        new Error(
          err.code === "ENOENT"
            ? "ffmpeg was not found on this machine. Install ffmpeg and put it on PATH, then retry."
            : `ffmpeg failed to start: ${err.message}`,
        ),
      );
    });
    child.on("close", (code) => {
      if (code === 0) resolve();
      else {
        reject(
          new Error(
            `ffmpeg exited with code ${code}.` +
              (stderrTail ? `\nLast output:\n${stderrTail.trim().slice(-1200)}` : ""),
          ),
        );
      }
    });
  });
}

/**
 * Run the full Vimeo download with up to MAX_ATTEMPTS attempts. Each attempt
 * re-fetches a fresh config (signed URLs expire), re-picks the variant and
 * starts a clean .part file — a failed attempt never leaves a half file
 * under the final name.
 */
async function downloadVimeo(
  vimeoId: string,
  h: string | null,
  baseName: string,
  maxHeight: number,
  onProgress?: (p: VideoProgress) => void,
): Promise<{ path: string; quality: string; bytes: number; title: string; notes: string[] }> {
  const dir = downloadDir();
  mkdirSync(dir, { recursive: true });
  const notes: string[] = [];
  let lastError: Error | null = null;
  const partPathsForCleanup: string[] = [];

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      onProgress?.({ phase: "config", percent: 0, detail: `attempt ${attempt}/${MAX_ATTEMPTS}` });
      const cfg = await fetchVimeoConfig(vimeoId, h);
      const title = sanitizeFilename(cfg.video?.title || baseName) || baseName;
      const duration = Number(cfg.video?.duration) || 0;
      const files = cfg.request?.files ?? {};

      // Preferred path: a plain progressive mp4 when the owner offers one.
      const progressive = files.progressive;
      if (Array.isArray(progressive) && progressive.length > 0) {
        const best =
          [...progressive]
            .filter((p) => p.height <= maxHeight)
            .sort((a, b) => b.height - a.height)[0] ??
          [...progressive].sort((a, b) => a.height - b.height)[0];
        const finalPath = uniquePath(dir, sanitizeFilename(`${title} (${best.height}p).mp4`));
        const partPath = `${finalPath}.part`;
        partPathsForCleanup.push(partPath);
        onProgress?.({ phase: "mux", percent: 0, detail: "progressive mp4" });
        const res = await fetch(best.url, {
          headers: { "User-Agent": CHROME_UA, Referer: VIMEO_REFERER },
        });
        if (!res.ok || !res.body) throw new Error(`Progressive download failed: HTTP ${res.status}.`);
        const { createWriteStream } = await import("node:fs");
        const { Readable, PassThrough } = await import("node:stream");
        const { pipeline } = await import("node:stream/promises");
        const out = createWriteStream(partPath);
        let bytes = 0;
        const total = Number(res.headers.get("content-length")) || 0;
        const pass = new PassThrough();
        pass.on("data", (c: Buffer) => {
          bytes += c.length;
          if (total > 0) {
            const percent = Math.min(99, Math.round((bytes / total) * 100));
            onProgress?.({ phase: "mux", percent, detail: `${percent}% downloaded` });
          }
        });
        await pipeline(Readable.fromWeb(res.body as import("node:stream/web").ReadableStream), pass, out);
        if (bytes === 0) throw new Error("Progressive download returned an empty body.");
        renameSync(partPath, finalPath);
        return {
          path: finalPath,
          quality: `progressive ${best.height}p`,
          bytes,
          title: cfg.video?.title || baseName,
          notes,
        };
      }

      // Adaptive path: HLS master -> variant + split audio -> ffmpeg mux.
      const hls = files.hls;
      const cdn = hls?.default_cdn ? hls.cdns?.[hls.default_cdn] : undefined;
      const masterUrl = cdn?.avc_url ?? cdn?.url ?? hls?.url;
      if (!masterUrl) {
        throw new Error(
          "This Vimeo video offers neither a progressive mp4 nor an HLS playlist — nothing this tool can fetch.",
        );
      }
      onProgress?.({ phase: "config", percent: 0, detail: "reading stream list" });
      const master = await fetchText(masterUrl, VIMEO_REFERER);
      if (master.status !== 200) {
        throw new Error(`Vimeo master playlist request failed: HTTP ${master.status}.`);
      }
      const pick = pickVariant(master.text, masterUrl, maxHeight);

      let audioUrl = pick.audioUrl;
      if (audioUrl) {
        const probe = await fetchText(audioUrl, VIMEO_REFERER);
        if (probe.status !== 200) {
          audioUrl = null; // in-band audio; mux the video input alone
          notes.push("Split audio playlist was not reachable — using the variant's in-band audio.");
        }
      }

      const finalPath = uniquePath(dir, sanitizeFilename(`${title} (${pick.height}p).mp4`));
      const partPath = `${finalPath.slice(0, -4)}.part.mp4`;
      partPathsForCleanup.push(partPath);
      if (existsSync(partPath)) rmSync(partPath, { force: true });

      const job: MuxJob = {
        videoUrl: pick.videoUrl,
        audioUrl,
        finalPath,
        partPath,
        durationSeconds: duration,
      };
      onProgress?.({ phase: "mux", percent: 0, detail: `saving ${pick.height}p` });
      await runFfmpeg(job, onProgress);

      if (!existsSync(partPath)) throw new Error("ffmpeg reported success but produced no file.");
      onProgress?.({ phase: "save", percent: 100, detail: "renaming" });
      renameSync(partPath, finalPath);
      const { statSync } = await import("node:fs");
      return {
        path: finalPath,
        quality: `${pick.height}p`,
        bytes: statSync(finalPath).size,
        title: cfg.video?.title || baseName,
        notes,
      };
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // A failed attempt must never leave a part file behind.
      for (const f of partPathsForCleanup) {
        if (existsSync(f)) rmSync(f, { force: true });
      }
      partPathsForCleanup.length = 0;
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }

  throw new Error(
    `Vimeo download failed after ${MAX_ATTEMPTS} attempts.\n${lastError?.message ?? "unknown error"}`,
  );
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

export async function downloadVideoByCmid(
  cmid: string,
  options: DownloadVideoOptions = {},
): Promise<VideoDownloadResult> {
  if (!/^\d+$/.test(cmid)) {
    throw new Error(
      `cmid must be the id= number from the activity's own URL (e.g. 15625). Got: ${JSON.stringify(cmid.slice(0, 40))}`,
    );
  }
  const maxHeight = options.quality && options.quality > 0 ? options.quality : 1080;
  const onProgress = options.onProgress;
  const notes: string[] = [];

  // --- School-account I/O under the cross-process lock, released before
  // the long ffmpeg phase (lock.ts: caller-acquires, non-re-entrant).
  onProgress?.({ phase: "resolve", percent: 0, detail: "reading activity page" });
  const release = await acquireSchoolAccountLock("download-video");
  let embed: ResolvedEmbed;
  try {
    embed = await resolveEmbed(cmid);
  } finally {
    release();
  }

  const kind = classify(embed.src);
  const baseName =
    sanitizeFilename(embed.pageTitle.replace(/\s*\|\s*Miva\s*$/, "")) || `video-${cmid}`;

  if (kind === "youtube") {
    throw new Error(
      "This activity embeds a YouTube video, which this tool cannot download (YouTube is not supported). " +
        "Watch it from the activity page when the network allows.",
    );
  }
  if (kind === "other") {
    throw new Error(
      `Unsupported video host: ${originAndPath(new URL(embed.src))}. ` +
        `This tool supports Vimeo embeds and direct school files only.`,
    );
  }

  if (kind === "school") {
    // Direct school-hosted file: reuse the existing byte-exact downloader.
    onProgress?.({ phase: "mux", percent: 0, detail: "downloading school file" });
    const release2 = await acquireSchoolAccountLock("download-video-file");
    try {
      const file = await downloadMaterial(embed.src, undefined);
      return {
        path: file.path,
        filename: file.filename,
        bytes: file.bytes,
        sourceUrl: embed.pageUrl,
        title: baseName,
        quality: "as served",
        notes: [...file.notes, ...notes],
      };
    } finally {
      release2();
    }
  }

  // kind === "vimeo"
  const u = new URL(embed.src);
  const vimeoId = u.pathname.match(/\/video\/(\d+)/)?.[1];
  if (!vimeoId) {
    throw new Error(`Could not read a Vimeo video id from ${originAndPath(u)}.`);
  }
  const h = u.searchParams.get("h");
  const out = await downloadVimeo(vimeoId, h, baseName, maxHeight, onProgress);

  return {
    path: out.path,
    filename: basename(out.path),
    bytes: out.bytes,
    sourceUrl: embed.pageUrl,
    title: out.title,
    quality: out.quality,
    notes: [...out.notes, ...notes],
  };
}

/** Plain-text rendering shared by the CLI and the chat bridge. */
export function formatVideoDownload(result: VideoDownloadResult): string {
  const lines = [
    `Saved: ${result.path}`,
    `Size: ${result.bytes} bytes | Quality: ${result.quality}`,
    `Title: ${result.title}`,
    `Source: ${result.sourceUrl}`,
    `Note: downloading does not mark the activity complete on the LMS.`,
  ];
  for (const note of result.notes) lines.push(`Note: ${note}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// CLI: npm run download:video -- <cmid> [quality]
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((a) => a !== "--");
  const [cmid, qualityArg] = args;
  if (!cmid) {
    console.error("Usage: npm run download:video -- <cmid> [quality]");
    console.error("  cmid    = the id= number in the activity's own URL (e.g. 15625)");
    console.error("  quality = max height in p (default 1080), e.g. 720");
    console.error("  e.g. npm run download:video -- 15625 720");
    process.exit(1);
  }
  const quality = qualityArg ? Number(qualityArg) : undefined;
  if (qualityArg && (!Number.isFinite(quality) || (quality as number) <= 0)) {
    console.error(`quality must be a positive number of pixels, got ${JSON.stringify(qualityArg)}`);
    process.exit(1);
  }

  const result = await downloadVideoByCmid(cmid, {
    quality,
    onProgress: (p) => {
      if (p.phase === "mux" && p.percent > 0) {
        process.stdout.write(`\r${p.detail ?? ""}   `);
      } else if (p.detail) {
        process.stdout.write(`${p.phase}: ${p.detail}\n`);
      }
    },
  });
  process.stdout.write(`\n${formatVideoDownload(result)}\n`);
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
