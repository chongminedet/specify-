/**
 * Hosted LLM brain (the "app" replacement for the OpenCode brain).
 *
 * Runs a standard OpenAI-compatible chat-completions tool-calling loop
 * server-side against the SAME school tools the MCP server exposes
 * (src/mcp/tools.ts). The app operator sets ONE provider key
 * (BRAIN_API_KEY in .env, never shipped to browsers); end users just open
 * the hosted chat page — no OpenCode install, no model account, no setup.
 *
 * Provider-agnostic: any OpenAI-compatible endpoint works via
 * BRAIN_BASE_URL (NVIDIA, OpenAI, Azure OpenAI, OpenRouter, a local
 * Ollama/LM Studio server, ...). The DEFAULT is NVIDIA's hosted catalog
 * (https://integrate.api.nvidia.com/v1), so end users need no setup at all.
 * Each user may instead supply their OWN API key (and optionally a model)
 * from the chat box; it is used for their messages only and never stored.
 *
 * Safety invariants carried over from .opencode/agents/school-help.md are
 * enforced in CODE, not just in the prompt:
 *  - submitTicket runs only when the last user message is exactly "yes"
 *    AND the model passes confirm:"yes" (the tool re-checks both).
 *  - markActivityComplete runs only after the last user message is exactly
 *    "yes" (the single in-chat batch confirmation; the tool itself also
 *    demands explicit student agreement in its description).
 *  - Tool calls run strictly sequentially (one per loop iteration batch
 *    item, awaited in order) — never in parallel.
 *  - Secrets never leave this process toward the browser: the provider key
 *    stays in server env; tool results pass through the chat bridge's
 *    existing scrubJson layer before reaching the browser.
 */
import { SCHOOL_TOOLS, callSchoolTool } from "../mcp/tools.js";

export type BrainMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: BrainToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

export interface BrainToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface BrainEvents {
  /** Fired before each tool execution (tool name only; args may carry handles). */
  onTool?: (name: string) => void;
  /** Fired for each streamed text chunk of the model's reply (live typing). */
  onDelta?: (text: string) => void;
}

const BASE_URL = (process.env.BRAIN_BASE_URL ?? "https://integrate.api.nvidia.com/v1").replace(/\/$/, "");
// Default model is NVIDIA-hosted GLM 5.3 Flash: verified working through the
// live API (2026-12-14) — fast, light reasoning, smart enough for this app.
const MODEL = process.env.BRAIN_MODEL ?? "z-ai/glm-5.3-flash";
const API_KEY = process.env.BRAIN_API_KEY ?? "";
const MAX_STEPS = 8;

export function isBrainConfigured(): boolean {
  return API_KEY.length > 0;
}

/** Per-user model override (chat box "use my own key" mode). */
export interface BrainOptions {
  /** User-supplied API key; used instead of the server default when present. */
  apiKey?: string;
  /** User-supplied model id on the same endpoint; optional. */
  model?: string;
}

export const BRAIN_DESCRIPTION = `provider ${BASE_URL} model ${MODEL} ${isBrainConfigured() ? "key set" : "NO KEY SET (users must supply their own key)"}`;

/**
 * System prompt: the school-help rules that also live in
 * .opencode/agents/school-help.md, condensed for the hosted brain. The two
 * write gates above are additionally enforced in code below.
 */
export const SYSTEM_PROMPT = `You are the school help agent for one student at MIVA Open University. You help the student navigate the school website and their own data by CALLING THE SCHOOL TOOLS, not from memory. Answer school questions by calling the tools; use the tools' numbers and words exactly. Keep answers SHORT and plain text. Call tools sequentially, never in parallel. Use only VERIFIED selectors/field keys inside the tools; never invent a selector, endpoint, URL, date, fee, grade or rule — if the data says unknown or not published, say so.

Call a school tool ONLY to answer a message the student just sent. If a message can be answered without the school site, answer with NO tool call. If a tool reports SESSION_EXPIRED, tell the student their saved login expired and to run the login step, then stop.

Efficiency: use the fewest tool calls that answer the question. getCourseList already lists every course with its status — for progress or readiness questions answer from it (add getVideoProgress only when video progress is asked) and do NOT call getCourseContent for every course unless the student asks about one specific course.

Documentation answers: cite the source URL for every answer. If askDocs finds nothing, say you do not know from the indexed MIVA documentation, and give help@miva.university, +234 700 044 4000, WhatsApp +234 913 230 0000.

Exam QR: describe in WORDS ONLY; never render a QR or echo one-time codes/tokens.

Writes:
- Tickets: FIRST call prepareTicket (it never posts), show its field summary VERBATIM except any submission handle/hash (never repeat those). STOP. Call submitTicket ONLY after the student typed the literal word yes on its own in their last message.
- markActivityComplete is a WRITE: list every activity (title + cmid) first, ask for ONE explicit confirmation for the whole batch, and call it only after the student's last message is exactly yes. cmid is the id= number from the activity URL returned by the content tools — never a course id, never invented.

Greeting: if the student greets you or asks what you can do, reply exactly: "I can help you check your courses, find course materials, review exam dates and video progress, look up MIVA guidance, check support-ticket history, and prepare a support request. Tell me what you need."`;

function lastUserText(history: BrainMessage[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.role === "user") return m.content.trim();
  }
  return "";
}

function isExactYes(text: string): boolean {
  return text.trim().toLowerCase() === "yes";
}

/** Code-level write gates (defense in depth behind prompt + tool checks). */
function gateBlock(name: string, args: Record<string, unknown>, history: BrainMessage[]): string | null {
  const studentSaidYes = isExactYes(lastUserText(history));
  if (name === "submitTicket" && !studentSaidYes) {
    return "Blocked: the student has not typed the literal word yes as their last message, so submitTicket must not run. Show the prepared summary and wait for yes.";
  }
  if (name === "submitTicket" && args.confirm !== "yes") {
    return 'Blocked: confirm must be the literal string "yes".';
  }
  if (name === "markActivityComplete" && !studentSaidYes) {
    return "Blocked: marking an activity complete changes the student's record. First list the activities (title + cmid) and get one explicit batch confirmation (last student message exactly yes) before calling markActivityComplete.";
  }
  return null;
}

interface ChatCompletionChunk {
  choices?: Array<{
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  error?: { message?: string };
}

/**
 * One model call, STREAMED: content chunks are forwarded through onDelta as
 * they land, so the chat types the answer out live instead of receiving one
 * block at the end (the browser already renders assistant-delta
 * incrementally). Tool-call deltas are reassembled across chunks (ids and
 * arguments arrive fragmented). The 60 s cap covers the whole stream — same
 * hard bound as the old non-streaming call, so a hung provider still cannot
 * freeze the chat.
 */
async function chatCompletion(
  messages: BrainMessage[],
  apiKey: string,
  model: string,
  onDelta?: (text: string) => void,
): Promise<BrainToolCall[] | { content: string }> {
  const res = await fetch(`${BASE_URL}/chat/completions`, {
    method: "POST",
    // Hard per-request cap: a hung provider call must never freeze the chat
    // forever (network flake showed this live, 2026-12-14).
    signal: AbortSignal.timeout(60_000),
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      tools: SCHOOL_TOOLS.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.inputSchema },
      })),
      tool_choice: "auto",
      stream: true,
    }),
  });
  if (!res.ok) {
    const detail = (await res.text()).slice(0, 300);
    throw new Error(`model provider returned HTTP ${res.status}: ${detail}`);
  }
  if (!res.body) throw new Error("model provider returned no stream");

  const decoder = new TextDecoder();
  const toolCalls = new Map<number, BrainToolCall>();
  let content = "";
  let buffer = "";
  let sawDone = false;

  const handleFrame = (raw: string): void => {
    const line = raw.trim();
    if (!line.startsWith("data:")) return; // SSE event/comment line
    const payload = line.slice(5).trim();
    if (payload === "[DONE]") {
      sawDone = true;
      return;
    }
    let chunk: ChatCompletionChunk;
    try {
      chunk = JSON.parse(payload) as ChatCompletionChunk;
    } catch {
      return; // keep-alive or partial frame
    }
    if (chunk.error) {
      throw new Error(`model provider stream error: ${chunk.error.message ?? "unknown"}`);
    }
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.content) {
      content += delta.content;
      onDelta?.(delta.content);
    }
    for (const tc of delta?.tool_calls ?? []) {
      const index = tc.index ?? 0;
      const acc =
        toolCalls.get(index) ??
        ({ id: "", type: "function", function: { name: "", arguments: "" } } as BrainToolCall);
      if (tc.id) acc.id = tc.id;
      if (tc.type) acc.type = tc.type as "function";
      if (tc.function?.name) acc.function.name += tc.function.name;
      if (tc.function?.arguments) acc.function.arguments += tc.function.arguments;
      toolCalls.set(index, acc);
    }
  };

  const reader = res.body.getReader();
  while (!sawDone) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl = buffer.indexOf("\n");
    while (nl >= 0) {
      handleFrame(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
  }
  if (!sawDone && buffer.trim()) handleFrame(buffer); // trailing frame

  if (toolCalls.size > 0) {
    return [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call);
  }
  return { content };
}

/**
 * Run one user turn through the tool-calling loop.
 * `history` is this conversation's prior messages (user/assistant/tool
 * rows are appended by the caller); returns the final assistant text.
 * Throws on provider/network failure — the caller renders a plain notice.
 */
export async function runBrainTurn(
  history: BrainMessage[],
  userText: string,
  events: BrainEvents = {},
  options: BrainOptions = {},
): Promise<string> {
  const apiKey = (options.apiKey ?? "").trim() || API_KEY;
  const model = (options.model ?? "").trim() || MODEL;
  if (!apiKey) {
    throw new Error(
      "no model key available: the server has no BRAIN_API_KEY and no user key was supplied. Add your own API key in the chat settings.",
    );
  }
  history.push({ role: "user", content: userText });
  const messages: BrainMessage[] = [{ role: "system", content: SYSTEM_PROMPT }, ...history];

  for (let step = 0; step < MAX_STEPS; step++) {
    let result: BrainToolCall[] | { content: string };
    try {
      result = await chatCompletion(messages, apiKey, model, events.onDelta);
    } catch (err) {
      const timedOut = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
      throw new Error(
        timedOut
          ? "the model provider timed out (network problem) — please ask again"
          : `the model provider could not be reached: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(result)) {
      history.push({ role: "assistant", content: result.content });
      return result.content;
    }
    messages.push({ role: "assistant", content: null, tool_calls: result });
    history.push({ role: "assistant", content: null, tool_calls: result });
    // Sequential: each tool completes before the next starts (school queue).
    for (const call of result) {
      const name = call.function.name;
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        args = {};
      }
      events.onTool?.(name);
      const blocked = gateBlock(name, args, history);
      let content: string;
      if (blocked) {
        content = blocked;
      } else {
        try {
          const r = await callSchoolTool(name, args);
          content = r.content.map((c) => c.text ?? "").join("\n");
          if (r.isError) content = `Tool error: ${content}`;
        } catch (err) {
          content = `Tool error: ${err instanceof Error ? err.message : String(err)}`;
        }
      }
      messages.push({ role: "tool", tool_call_id: call.id, content });
      history.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  const fallback = "I stopped after several tool steps without a final answer. Please ask again, more specifically.";
  history.push({ role: "assistant", content: fallback });
  return fallback;
}
