/**
 * Shared school tool registry + dispatch (extracted from server.ts so both
 * the MCP stdio server and the hosted LLM brain in src/brain/agent.ts call
 * the SAME tool implementations with the SAME descriptions/schemas).
 * Tool code lives in src/tools/* and src/kb/*; this file only dispatches.
 * Secrets are never returned: tool results are the print-based tools' output.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PROJECT_ROOT } from "../lib/config.js";
import { requireAuthState } from "../lib/guard.js";
import { pendingTicketPath } from "../lib/user-context.js";

export function textResult(text: string, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  return isError ? { content: [{ type: "text", text }], isError: true } : { content: [{ type: "text", text }] };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run a print-based tool function while capturing its console.log output
 * (the MCP transport owns stdout; the captured text becomes the tool result).
 */
export async function captureOut<T>(fn: () => Promise<T>): Promise<{ value: T; out: string }> {
  const lines: string[] = [];
  const originalLog = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(" "));
  };
  try {
    const value = await fn();
    return { value, out: lines.join("\n") };
  } finally {
    console.log = originalLog;
  }
}

/** sessionStatus: non-secret state only (PM final-build task). */
export async function sessionStatusText(): Promise<string> {
  // Lazy imports (see the module note): these pull the cheerio stack.
  const { apiUrl, endpoints, sisGetJson } = await import("../lib/sis-api.js");
  const { SessionExpiredError } = await import("../auth/read.js");
  const lines: string[] = [];
  let loggedIn = false;
  try {
    requireAuthState();
    loggedIn = true;
  } catch {
    loggedIn = false;
  }
  lines.push(`logged in: ${loggedIn ? "yes (session stored in .data/app.sqlite)" : "no (run: npm run login)"}`);

  if (!loggedIn) {
    lines.push("session valid: no (not logged in)");
  } else {
    try {
      // Read-only GET, same endpoint the ticket flow itself uses for
      // revalidation; allowed to run while a ticket is pending.
      await sisGetJson(apiUrl(endpoints.studentGet), true);
      lines.push("session valid: yes");
    } catch (err) {
      if (err instanceof SessionExpiredError) {
        lines.push("session valid: no (expired or rejected; run: npm run login)");
      } else {
        lines.push(`session valid: unknown (${errText(err).split("\n")[0]})`);
      }
    }
  }

  let pending = "no";
  const pendingPath = pendingTicketPath();
  if (existsSync(pendingPath)) {
    try {
      const p = JSON.parse(readFileSync(pendingPath, "utf8")) as { expires_at?: string };
      pending =
        p.expires_at && Date.parse(p.expires_at) > Date.now()
          ? `yes (prepared ticket awaiting submitTicket until ${p.expires_at})`
          : "no (an expired pending file exists)";
    } catch {
      pending = "yes (an unreadable pending file exists)";
    }
  }
  lines.push(`pending ticket: ${pending}`);

  let kb = "no index yet (run: npm run data:setup then npm run kb:index)";
  try {
    const { countChunks } = await import("../kb/db.js");
    const chunks = await countChunks();
    kb =
      chunks > 0
        ? `yes (${chunks} chunks in .data/vectors.lance)`
        : "no index yet (run: npm run data:setup then npm run kb:index)";
  } catch (err) {
    kb = `no (${errText(err).split("\n")[0]})`;
  }
  lines.push(`local KB: ${kb}`);
  return lines.join("\n");
}

export const SCHOOL_TOOLS = [
  {
    name: "getVideoProgress",
    description:
      "Video activity progress for the student's courses (LMS). Returns per-course rows with activity name and state " +
      "(completed, not_started or unknown) plus source URLs. Each activity row also carries cmid when its URL provides " +
      "one — the activity's course-module id (the id= number of its /mod/.../view.php link), which is exactly what " +
      "markActivityComplete takes; pass that cmid, never a course id. Report unknown rather than guessing: if the real " +
      "data does not show a value, print unknown; never invent a state or a number. Keep the answer short and plain text.",
    inputSchema: {
      type: "object",
      properties: {
        courseId: { type: "string", description: "Optional course id; omit for all courses." },
      },
    },
  },
  {
    name: "getCourseList",
    description:
      "The student's registered courses from the SIS: code, title, level, semester, credits, status. " +
      "Fields absent in the real data appear as unknown and must not be guessed.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "getCourseContent",
    description:
      "Returns plain-text course material rows containing item title, item type, and the href URL seen in the LMS HTML; " +
      "omit courseCode for all enrolled courses, or pass a course code (exact, e.g. \"COS 101\") or a keyword like " +
      "\"computing\" that matches a course code or a case-insensitive part of its title — if the keyword matches " +
      "several courses the error lists the candidates instead of guessing. FAST DEFAULT: only the dashboard and the " +
      "course index pages are fetched; pass deepScanPages: true to also open the lesson pages (up to 25 page-content " +
      "fetches per run) and list PDF/file links embedded inside them one level deep with their parent title (the " +
      "output says when the cap is reached). Activity rows also carry cmid (the id= number of their " +
      "/mod/.../view.php URL) when present — that is the cmid markActivityComplete takes. " +
      "Links only: never returns assignments, due dates, grades, or submissions. " +
      "Missing fields are unknown; never guess and never invent a URL—every URL must be an href actually seen in fetched HTML.",
    inputSchema: {
      type: "object",
      properties: {
        courseCode: {
          type: "string",
          description:
            "Optional course code (\"COS 101\") or keyword matching a course code/title (\"computing\"); omit for all enrolled courses.",
        },
        deepScanPages: {
          type: "boolean",
          description:
            "false (default): fast — only dashboard + course index pages. true: also open lesson pages to list embedded PDF/file links (up to 25 fetches).",
        },
      },
    },
  },
  {
    name: "getExamSchedule",
    description:
      "Upcoming and past exams from the exam portal: course code, title, date, time, mode, status. " +
      "Dates and deadlines are printed exactly as the real data carries them; never invent a date or deadline; " +
      "an absent field prints as not published.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "getExamQr",
    description:
      "Exam check-in QR information DESCRIBED IN WORDS ONLY. Words only, never an image: do not render, save or " +
      "print any QR image or ASCII art, and never echo one-time codes or tokens (describe their presence and type " +
      "instead). Returns exam identity, what the QR is for, where and when it is valid, and the failure states.",
    inputSchema: {
      type: "object",
      properties: {
        examIdOrCourseCode: { type: "string", description: "An exam id or a course code such as MTH 101." },
      },
      required: ["examIdOrCourseCode"],
    },
  },
  {
    name: "getTicketHistory",
    description:
      "Student support tickets and service requests from the SIS. Report unknown rather than guessing: when the real " +
      "data has no value for a field, print unknown; never invent ticket content.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "askDocs",
    description:
      "Ask the MIVA public documentation knowledge base. Cite the source URL for every answer. Below the similarity " +
      "threshold nothing is returned: say I do not know from the indexed MIVA documentation, link the relevant page " +
      "and give the MIVA support contacts (help@miva.university, +234 700 044 4000, WhatsApp +234 913 230 0000). " +
      "Never invent a deadline, fee or rule.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "The student's question in plain words." },
      },
      required: ["question"],
    },
  },
  {
    name: "scrapePage",
    description:
      "Fetch ANY school page (LMS or SIS) as Markdown: strips scripts, navigation and other boilerplate, then " +
      "returns the page's core content with its Source URL (origin and path only) and title. Read-only GET through " +
      "the student's session; the URL must be on the school domain. Secret query values (sesskey, ticket, token) " +
      "are printed as [withheld]. Use this for open-ended questions about a specific page when the registered tools " +
      "do not cover it; cite the Source line in the answer.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Absolute school URL, e.g. https://lms.miva.university/my/courses.php",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "markActivityComplete",
    description:
      "MARK one LMS activity as complete — a WRITE to the school site (completed=false undoes it). " +
      "THIS CHANGES THE STUDENT'S RECORD: before calling this tool you MUST ask the user for explicit " +
      "confirmation in chat and call it ONLY after they clearly agree; never on your own initiative. " +
      "cmid is the activity's course-module id — the id= number in its URL (e.g. " +
      "https://lms.miva.university/mod/page/view.php?id=20510). Uses the Moodle sesskey stored at login; " +
      "if it is missing the error tells the user to run npm run login. If the manual toggle is refused " +
      "(activities configured for view-based auto-completion) and completed=true, the tool automatically " +
      "opens the activity's view URL once — pass viewUrl for quiz/url/forum activities; it defaults to " +
      "mod/page/view.php?id=<cmid> — and reports whether the change was applied via manual toggle or the " +
      "view trigger; a view does NOT satisfy attempt/reply/feedback conditions. Returns plain text: what " +
      "changed, the HTTP status and the server's response. Refuses non-integer cmids before any request.",
    inputSchema: {
      type: "object",
      properties: {
        cmid: {
          type: "string",
          description: "The activity's course-module id (the id= value in its URL), e.g. \"20510\".",
        },
        completed: {
          type: "boolean",
          description: "true (default) marks complete; false undoes a previous marking.",
        },
        viewUrl: {
          type: "string",
          description:
            "Optional activity view URL for the view-trigger fallback (used only if the manual toggle is refused). " +
            "Absolute school URL, e.g. https://lms.miva.university/mod/quiz/view.php?id=22968. " +
            "Defaults to mod/page/view.php?id=<cmid>.",
        },
      },
      required: ["cmid"],
    },
  },
  {
    name: "downloadMaterial",
    description:
      "Fetch a school file (PDF, Office file, image) through the student's session and save it to the MIVA_Downloads " +
      "folder in the project; returns the absolute local path, size, HTTP status and content type. READ-ONLY on the " +
      "school site — a GET that never changes anything in the LMS; the only write is the local file. School-host URLs " +
      "only: a URL or redirect leaving the school domain is refused. filename is optional (sanitized; collisions get " +
      "' (1)' suffixes; a missing extension is added from the Content-Type). If the URL returns an HTML page instead of " +
      "a file it is saved as .html and the output says so. Printed source URLs are origin+path only.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Absolute school URL of the file, e.g. https://lms.miva.university/mod/url/view.php?id=166070.",
        },
        filename: {
          type: "string",
          description: "Optional local filename (sanitized); defaults to the server/URL name.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "sessionStatus",
    description:
      "Non-secret session and environment status: logged in or not, session valid or not, pending ticket or not, " +
      "local knowledge base indexed or not. Never returns cookies, tokens or other secrets.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "prepareTicket",
    description:
      "Prepare a support ticket (letter request) WITHOUT posting anything: this tool never posts. It performs GET " +
      "only, validates the fields against the real form vocabularies, and returns the exact field summary that would " +
      "be submitted plus a ONE-TIME submission handle. Show the summary to the user verbatim and treat the handle as " +
      "a one-time secret: show it once, never log it.",
    inputSchema: {
      type: "object",
      properties: {
        subject: { type: "string" },
        message: { type: "string" },
        category: {
          type: "string",
          description: "letter_type value, e.g. introduction_letter (the real form vocabulary).",
        },
        requestType: { type: "string", description: "official or unofficial." },
        purposes: { type: "array", items: { type: "string" }, description: "At least one purpose value." },
        recipientEmail: { type: "string" },
        otherPurpose: { type: "string", description: "Required only when purposes includes other." },
      },
      required: ["subject", "message", "category", "requestType", "purposes", "recipientEmail"],
    },
  },
  {
    name: "submitTicket",
    description:
      "Submit the prepared ticket. It only proceeds when confirm is the literal string yes; anything else cancels " +
      "cleanly with the pending state deleted and nothing posted. On the literal yes it revalidates the submission " +
      "handle, the TTL, the session and the field hash before the single POST, then re-reads the list and only claims " +
      "success when the new record actually appears. Only ever call this AFTER the user has typed the literal word " +
      "yes in the conversation.",
    inputSchema: {
      type: "object",
      properties: {
        submissionHandle: { type: "string", description: "The one-time handle printed by prepareTicket." },
        confirm: { type: "string", description: 'Must be the literal string "yes" to proceed.' },
      },
      required: ["submissionHandle", "confirm"],
    },
  },
] as const;

export type ToolResult = { content: Array<{ type: "text"; text: string }>; isError?: boolean };

export async function callSchoolTool(name: string, args: Record<string, unknown>): Promise<ToolResult> {
  switch (name) {
    case "getVideoProgress": {
      const { getVideoProgress } = await import("../tools/get-video-progress.js");
      const reports = await getVideoProgress(args.courseId ? String(args.courseId) : undefined);
      return textResult(JSON.stringify(reports, null, 2));
    }
    case "getCourseList": {
      const { getCourseList } = await import("../tools/get-course-list.js");
      return textResult(JSON.stringify(await getCourseList(), null, 2));
    }
    case "getCourseContent": {
      const { getCourseContent, formatCourseContent } = await import("../tools/get-course-content.js");
      const courseCode = args.courseCode ? String(args.courseCode) : undefined;
      const deepScanPages = args.deepScanPages === true;
      return textResult(formatCourseContent(await getCourseContent(courseCode, deepScanPages)));
    }
    case "getExamSchedule": {
      const { getExamSchedule } = await import("../tools/get-exam-schedule.js");
      return textResult(JSON.stringify(await getExamSchedule(), null, 2));
    }
    case "getExamQr": {
      const { getExamQr } = await import("../tools/get-exam-qr.js");
      const r = await getExamQr(String(args.examIdOrCourseCode ?? ""));
      return textResult([...r.lines, "", "Sources:", ...r.sourceUrls.map((u) => `  ${u}`)].join("\n"));
    }
    case "getTicketHistory": {
      const { getTicketHistory } = await import("../tools/get-ticket-history.js");
      return textResult(JSON.stringify(await getTicketHistory(), null, 2));
    }
    case "askDocs": {
      const { askDocs } = await import("../kb/ask.js");
      const hits = await askDocs(String(args.question ?? ""));
      if (hits.length === 0) {
        return textResult(
          "No answer found in the indexed MIVA documentation (similarity below threshold).\n" +
            "Say: I do not know from the indexed MIVA documentation. For help, use the public support routes:\n" +
            "  Contact page: https://miva.edu.ng/contact/\n" +
            "  Email: help@miva.university\n" +
            "  Phone: +234 700 044 4000\n" +
            "  WhatsApp: +234 913 230 0000",
        );
      }
      return textResult(
        hits
          .map((h) => `score: ${h.score.toFixed(4)} | source: ${h.source_url}\n${h.content}`)
          .join("\n\n"),
      );
    }
    case "scrapePage": {
      const { scrapePage, formatScrape } = await import("../tools/scrape-page.js");
      return textResult(formatScrape(await scrapePage(String(args.url ?? ""))));
    }
    case "markActivityComplete": {
      const { markActivityComplete, formatCompletion } = await import(
        "../tools/mark-activity-complete.js"
      );
      const completed = args.completed === undefined ? true : Boolean(args.completed);
      const viewUrl = args.viewUrl === undefined ? undefined : String(args.viewUrl);
      return textResult(formatCompletion(await markActivityComplete(args.cmid, completed, viewUrl)));
    }
    case "downloadMaterial": {
      const { downloadMaterial, formatDownload } = await import("../tools/download-material.js");
      const filename = args.filename === undefined ? undefined : String(args.filename);
      return textResult(formatDownload(await downloadMaterial(String(args.url ?? ""), filename)));
    }
    case "sessionStatus": {
      return textResult(await sessionStatusText());
    }
    case "prepareTicket": {
      const { prepareTicket } = await import("../tools/prepare-ticket.js");
      const { out } = await captureOut(() =>
        prepareTicket({
          subject: String(args.subject ?? ""),
          message: String(args.message ?? ""),
          category: String(args.category ?? ""),
          requestType: String(args.requestType ?? ""),
          purposes: Array.isArray(args.purposes) ? args.purposes.map(String) : [],
          recipientEmail: String(args.recipientEmail ?? ""),
          otherPurpose: String(args.otherPurpose ?? ""),
        }),
      );
      return textResult(out || "prepared (no output captured)");
    }
    case "submitTicket": {
      // The exact-literal "yes" comparison and the full revalidation chain
      // live in the existing gate; confirm is passed through as the tool
      // argument. Anything else cancels with nothing posted.
      const { submitTicket } = await import("../tools/submit-ticket.js");
      const { out } = await captureOut(() =>
        submitTicket(String(args.submissionHandle ?? ""), false, String(args.confirm ?? "")),
      );
      return textResult(out || "finished (no output captured)");
    }
    default:
      return textResult(`Unknown tool: ${name}`, true);
  }
}
