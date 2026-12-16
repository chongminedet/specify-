// Miva School Help chat box — minimal vanilla JS, plain text only.
// Rendering rule (hard constraint 1): all assistant and tool text is inserted
// with textContent (never innerHTML), so no HTML or markdown image can ever
// render. URLs become plain anchor elements. There is NO auto-fill anywhere:
// the user types every word themselves, including the literal yes.

const messages = document.getElementById("messages");
const form = document.getElementById("sendForm");
const input = document.getElementById("input");

// The wireframe has no theme control, so dark mode follows the saved choice,
// then the operating-system preference.
function applyTheme(theme) {
  const dark = theme === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.querySelector('meta[name="theme-color"]').content = dark ? "#111521" : "#f4f6fa";
}

const savedTheme = localStorage.getItem("school-help-theme");
const initialTheme = savedTheme === "light" || savedTheme === "dark"
  ? savedTheme
  : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
applyTheme(initialTheme);

function addBubble(kind, text) {
  const div = document.createElement("div");
  div.className = `bubble ${kind}`;
  div.textContent = text;
  messages.appendChild(div);
  messages.scrollTop = messages.scrollHeight;
  return div;
}

// URLs become plain links; everything else stays literal text.
function addAssistant(text) {
  const div = document.createElement("div");
  div.className = "bubble assistant";
  const parts = String(text).split(/(https?:\/\/[^\s<>"')\]]+)/g);
  for (const part of parts) {
    if (/^https?:\/\//.test(part)) {
      const a = document.createElement("a");
      a.href = part;
      a.textContent = part;
      a.target = "_blank";
      a.rel = "noreferrer noopener";
      div.appendChild(a);
    } else {
      div.appendChild(document.createTextNode(part));
    }
  }
  messages.appendChild(div);
  messages.scrollTop = messages.scrollHeight;
  return div;
}

function addPermission(payload) {
  const card = document.createElement("div");
  card.className = "permission";
  const h = document.createElement("h2");
  h.textContent = "Permission needed";
  card.appendChild(h);
  const p1 = document.createElement("p");
  p1.textContent = `The assistant wants to run: ${payload.action}`;
  card.appendChild(p1);
  const p2 = document.createElement("p");
  p2.textContent = `On: ${payload.resources.join(", ") || "*"}`;
  card.appendChild(p2);
  if (payload.message) {
    const p3 = document.createElement("p");
    p3.textContent = payload.message;
    card.appendChild(p3);
  }
  const actions = document.createElement("div");
  actions.className = "actions";

  const approve = document.createElement("button");
  approve.className = "approve";
  approve.textContent = "Approve once";
  const decline = document.createElement("button");
  decline.textContent = "Decline";

  const resolve = (decision) => {
    approve.disabled = true;
    decline.disabled = true;
    fetch("/permission", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ requestID: payload.requestID, decision }),
    }).catch(() => {
      addBubble("note", "Could not reach the bridge to send your choice.");
    });
    card.classList.add("resolved");
  };
  // Approve once: the one-time allow for THIS request only. Decline: reject.
  // There is deliberately no "always allow" control anywhere in this UI.
  approve.addEventListener("click", () => resolve("once"));
  decline.addEventListener("click", () => resolve("reject"));

  actions.appendChild(approve);
  actions.appendChild(decline);
  card.appendChild(actions);
  messages.appendChild(card);
  messages.scrollTop = messages.scrollHeight;
}

let streamBubble = null;

// Video downloads (/video <cmid> [quality]): one live progress line that is
// updated in place, then replaced by the saved-file report or the error.
// Plain text only (textContent) — no HTML from any download field.
let downloadBubble = null;
function renderDownloadJob(job) {
  if (job.status === "running") {
    if (!downloadBubble) downloadBubble = addBubble("note", "");
    const detail = job.detail ? ` — ${job.detail}` : "";
    downloadBubble.textContent = `Downloading video (activity ${job.cmid}): ${job.phase} ${job.percent}%${detail}`;
    messages.scrollTop = messages.scrollHeight;
    return;
  }
  if (downloadBubble) {
    downloadBubble.remove();
    downloadBubble = null;
  }
  if (job.status === "done" && job.result) {
    addAssistant(
      `Saved: ${job.result.path}\n` +
        `Size: ${job.result.bytes} bytes | Quality: ${job.result.quality}\n` +
        `Title: ${job.result.title}\n` +
        `Source: ${job.result.sourceUrl}\n` +
        `Note: downloading does not mark the activity complete on the LMS.`,
    );
  } else {
    addBubble("note", `Video download failed: ${job.error || "unknown error"}`);
  }
}

function handleEvent(msg) {
  switch (msg.type) {
    case "assistant-delta":
      if (!streamBubble) streamBubble = addAssistant("");
      streamBubble.textContent += msg.text;
      messages.scrollTop = messages.scrollHeight;
      break;
    case "assistant-done":
      streamBubble = null;
      setBusy(false);
      break;
    case "tool-status":
      addBubble("tool", msg.text);
      break;
    case "permission":
      addPermission(msg);
      break;
    case "permission-resolved":
      addBubble(
        "note",
        msg.reply === "reject"
          ? "You declined the tool call; nothing ran."
          : msg.reply === "once"
            ? "Approved once for that request only."
            : `Permission request resolved: ${msg.reply}`,
      );
      break;
    case "notice":
      streamBubble = null;
      setBusy(false);
      addBubble("note", msg.text);
      break;
    case "download":
      renderDownloadJob(msg.job);
      break;
    case "status":
      // No status line in the wireframe; connection state is visual only.
      break;
    default:
      break;
  }
}

function setBusy(busy) {
  input.disabled = busy;
  if (!busy) input.focus();
}

const source = new EventSource("/events");
source.onmessage = (e) => {
  try {
    handleEvent(JSON.parse(e.data));
  } catch {
    // ignore malformed frames
  }
};
source.onerror = () => {
  // EventSource reconnects on its own; the wireframe has no status line.
};

// ---------- Continue Attempt card — the chat is the assessment client ----------
// Attempt state lives ONLY in this browser (localStorage). The bridge only
// reads question pages; nothing here is submitted to MIVA, and no quiz ever
// opens the school site — the timer runs from a stored deadline timestamp, so
// a refresh or Back keeps the question and the remaining time.
const attemptCard = document.getElementById("attemptCard");
const attemptSubtitle = document.getElementById("attemptSubtitle");
const attemptName = document.getElementById("attemptName");
const attemptCount = document.getElementById("attemptCount");
const attemptTime = document.getElementById("attemptTime");
const attemptPrimary = document.getElementById("attemptPrimary");
const quizSection = document.getElementById("quiz");
const quizBack = document.getElementById("quizBack");
const quizTitleEl = document.getElementById("quizTitle");
const quizPosition = document.getElementById("quizPosition");
const quizTimer = document.getElementById("quizTimer");
const quizBody = document.getElementById("quizBody");
const quizPrev = document.getElementById("quizPrev");
const quizNext = document.getElementById("quizNext");
const quizFinish = document.getElementById("quizFinish");

const ATTEMPT_KEY = "school-help-attempt";
let attempt = null;
try {
  attempt = JSON.parse(localStorage.getItem(ATTEMPT_KEY) || "null");
} catch {
  attempt = null;
}
if (attempt && typeof attempt.cmid !== "number") attempt = null;
let timerHandle = null;

function saveAttempt() {
  try {
    if (attempt) localStorage.setItem(ATTEMPT_KEY, JSON.stringify(attempt));
    else localStorage.removeItem(ATTEMPT_KEY);
  } catch {
    // storage full/blocked — state then only lives for this session
  }
}

function fmtClock(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

// A question counts as answered when we hold a local answer for it, or when
// the site already had it answered before this chat session.
function answeredNumbers() {
  const set = new Set();
  if (!attempt) return set;
  for (const [num, letters] of Object.entries(attempt.answers || {})) {
    if (Array.isArray(letters) && letters.length) set.add(num);
  }
  for (const entry of attempt.nav || []) {
    if (entry.state && entry.state !== "Not yet answered") set.add(entry.number);
  }
  return set;
}

function nextUnanswered() {
  if (!attempt) return null;
  const done = answeredNumbers();
  for (const entry of attempt.nav || []) if (!done.has(entry.number)) return entry;
  return null;
}

function tickTimer() {
  if (!attempt || !attempt.deadlineAt || attempt.finished) return;
  const left = attempt.deadlineAt - Date.now();
  const text = `Time left ${left <= 0 ? "0:00" : fmtClock(left)}`;
  const low = left <= 60000;
  attemptTime.textContent = text;
  attemptTime.classList.toggle("low", low);
  quizTimer.textContent = text;
  quizTimer.classList.toggle("low", low);
  if (left <= 0) finishAttempt("time");
}

function startTimer() {
  if (timerHandle || !attempt || !attempt.deadlineAt || attempt.finished) return;
  tickTimer();
  timerHandle = setInterval(tickTimer, 1000);
}

function stopTimer() {
  if (timerHandle) {
    clearInterval(timerHandle);
    timerHandle = null;
  }
}

function renderCard() {
  if (!attempt || !attempt.cmid) {
    attemptCard.hidden = true;
    stopTimer();
    return;
  }
  if (!attempt.active && attempt.canStart === false) {
    attemptCard.hidden = true;
    stopTimer();
    return;
  }
  attemptCard.hidden = false;
  const active = !!attempt.active;
  attemptSubtitle.textContent = active
    ? "Resume your in-progress quiz"
    : "No attempt in progress";
  attemptPrimary.textContent = active ? "Continue" : "Start new attempt";
  attemptName.textContent = attempt.title || "";
  if (active) {
    const total = (attempt.nav || []).length;
    attemptCount.textContent = total
      ? `${answeredNumbers().size}/${total} answered`
      : "";
    if (attempt.deadlineAt) {
      attemptTime.hidden = false;
      startTimer();
    } else {
      attemptTime.hidden = true;
      attemptTime.classList.remove("low");
    }
  } else {
    attemptCount.textContent = "";
    attemptTime.hidden = true;
    stopTimer();
  }
}

// Called after /quiz <cmid>: remembers the quiz and whether the site offers a
// continue or a start button, so the card can pick the right action.
function setCardFromQuiz(cmid, data) {
  const title = data.title || (attempt && attempt.cmid === cmid ? attempt.title : "") || "";
  if (attempt && attempt.cmid === cmid && attempt.active && !attempt.finished) {
    attempt.title = title || attempt.title;
    attempt.canStart = data.actionLabel != null;
    saveAttempt();
  } else {
    attempt = {
      cmid,
      title,
      nav: [],
      answers: {},
      pageNo: 0,
      pageCount: 0,
      questions: [],
      currentQ: null,
      deadlineAt: null,
      startedAt: null,
      active: !!data.canContinue,
      canStart: data.actionLabel != null,
      finished: false,
      view: "chat",
      results: null,
    };
    saveAttempt();
  }
  if (attempt.view === "quiz" && attempt.currentQ && attempt.active) {
    showQuiz();
    renderQuestion();
  } else {
    showChat();
  }
  renderCard();
}

function showQuiz() {
  messages.hidden = true;
  quizSection.hidden = false;
}

function showChat() {
  quizSection.hidden = true;
  messages.hidden = false;
  renderCard();
}

async function fetchAttempt(params) {
  const res = await fetch(`/quiz-attempt?${params}`);
  return await res.json();
}

function adoptAttempt(cmid, a, fresh) {
  const sameAttempt = !fresh && attempt && attempt.cmid === cmid && attempt.attemptId === a.attemptId;
  attempt = {
    cmid,
    attemptId: a.attemptId,
    title: a.title || (sameAttempt && attempt.title) || "",
    nav: a.nav || [],
    answers: sameAttempt ? attempt.answers || {} : {},
    pageNo: (a.pageNo || 1) - 1,
    pageCount: a.pageCount || 0,
    questions: a.questions || [],
    currentQ: sameAttempt ? attempt.currentQ : null,
    deadlineAt: sameAttempt && attempt.deadlineAt
      ? attempt.deadlineAt
      : a.timeLeftSeconds != null
        ? Date.now() + a.timeLeftSeconds * 1000
        : null,
    startedAt: (sameAttempt && attempt.startedAt) || Date.now(),
    active: true,
    canStart: true,
    finished: false,
    view: "quiz",
    results: null,
  };
  saveAttempt();
}

// Opens the attempt through the bridge (its own saved session — no browser,
// no new tab). start=true posts the site's own start/continue button.
async function openAttempt(start) {
  const params = new URLSearchParams({ cmid: String(attempt.cmid) });
  if (start) params.set("start", "1");
  let data;
  try {
    data = await fetchAttempt(params);
  } catch {
    addBubble("note", "Could not reach the bridge.");
    return;
  }
  if (!data.ok || !data.attempt) {
    addBubble("note", data.text || data.error || "Could not open the attempt.");
    return;
  }
  adoptAttempt(attempt.cmid, data.attempt, start);
  await enterQuiz();
}

async function enterQuiz() {
  const done = answeredNumbers();
  const target =
    (attempt.currentQ && !done.has(attempt.currentQ) && attempt.currentQ) ||
    (nextUnanswered() || {}).number ||
    (attempt.nav[0] || {}).number;
  if (!target) {
    addBubble("note", "This attempt has no questions to show.");
    return;
  }
  await showQuestion(target);
}

// Moves to one question by its site number, fetching its page when it lives
// on a different page of the attempt.
async function showQuestion(num) {
  const entry = (attempt.nav || []).find((n) => n.number === num);
  if (!entry) return;
  if (entry.page !== attempt.pageNo) {
    let data;
    try {
      data = await fetchAttempt(
        new URLSearchParams({ cmid: String(attempt.cmid), page: String(entry.page + 1) }),
      );
    } catch {
      addBubble("note", "Could not load that question.");
      return;
    }
    if (!data.ok || !data.attempt) {
      addBubble("note", data.text || data.error || "Could not load that question.");
      return;
    }
    const a = data.attempt;
    attempt.attemptId = a.attemptId;
    attempt.pageNo = (a.pageNo || 1) - 1;
    attempt.pageCount = a.pageCount || attempt.pageCount;
    attempt.questions = a.questions || [];
    if (a.nav && a.nav.length) attempt.nav = a.nav;
    if (attempt.deadlineAt == null && a.timeLeftSeconds != null) {
      attempt.deadlineAt = Date.now() + a.timeLeftSeconds * 1000;
    }
  }
  attempt.currentQ = num;
  attempt.view = "quiz";
  attempt.active = true;
  saveAttempt();
  showQuiz();
  renderQuestion();
  renderCard();
}

function renderQuestion() {
  quizBody.textContent = "";
  const nav = attempt.nav || [];
  const idx = nav.findIndex((n) => n.number === attempt.currentQ);
  const total = nav.length;
  quizTitleEl.textContent = attempt.title || "";
  quizPosition.textContent = total ? `Question ${attempt.currentQ} of ${total}` : "";
  quizPrev.disabled = idx <= 0;
  quizNext.disabled = idx < 0 || idx >= total - 1;

  const q = (attempt.questions || []).find((x) => x.number === attempt.currentQ);
  if (!q) {
    const p = document.createElement("p");
    p.className = "qcard-note";
    p.textContent = "This question could not be loaded.";
    quizBody.appendChild(p);
    return;
  }

  const card = document.createElement("div");
  card.className = "qcard";

  const head = document.createElement("div");
  head.className = "qcard-head";
  const no = document.createElement("span");
  no.textContent = `Question ${q.number}`;
  const stateEl = document.createElement("span");
  stateEl.className = "qcard-state";
  const localPicked = attempt.answers[q.number] || [];
  stateEl.textContent = localPicked.length ? "Answered (saved here)" : q.state;
  head.append(no, stateEl);
  card.appendChild(head);

  const text = document.createElement("p");
  text.className = "qcard-text";
  text.textContent = q.text;
  card.appendChild(text);

  const list = document.createElement("div");
  const inputName = `q-${attempt.cmid}-${q.number}`;
  for (const o of q.options) {
    const label = document.createElement("label");
    label.className = "qopt";
    const input = document.createElement("input");
    input.type = o.type === "checkbox" ? "checkbox" : "radio";
    input.name = inputName;
    input.value = o.letter;
    input.checked = localPicked.length ? localPicked.includes(o.letter) : !!o.selected;
    const span = document.createElement("span");
    span.textContent = `${o.letter}. ${o.text}`;
    label.append(input, span);
    list.appendChild(label);
  }
  list.addEventListener("change", () => {
    const picked = Array.from(list.querySelectorAll("input:checked")).map((i) => i.value);
    attempt.answers[q.number] = picked;
    saveAttempt();
    attemptCount.textContent = total ? `${answeredNumbers().size}/${total} answered` : "";
    stateEl.textContent = picked.length ? "Answered (saved here)" : q.state;
  });
  card.appendChild(list);

  const note = document.createElement("p");
  note.className = "qcard-note";
  note.textContent = "Answers are saved on this device only — nothing is sent to MIVA.";
  card.appendChild(note);

  quizBody.appendChild(card);
  quizBody.scrollTop = 0;
  if (attempt.deadlineAt) startTimer();
}

function finishAttempt(reason) {
  if (!attempt || attempt.finished) return;
  const nav = attempt.nav || [];
  const done = answeredNumbers();
  const unanswered = nav.filter((n) => !done.has(n.number)).map((n) => n.number);
  const leftMs = attempt.deadlineAt ? Math.max(0, attempt.deadlineAt - Date.now()) : null;
  attempt.finished = true;
  attempt.active = false;
  attempt.view = "chat";
  attempt.results = {
    reason,
    total: nav.length,
    answered: done.size,
    unanswered,
    leftMs,
    at: Date.now(),
  };
  saveAttempt();
  stopTimer();
  showChat();
  renderResults();
  renderCard();
}

function renderResults() {
  if (!attempt || !attempt.results) return;
  if (messages.querySelector(".results")) return;
  const r = attempt.results;
  const box = document.createElement("div");
  box.className = "results";
  const h = document.createElement("h2");
  h.textContent = "Results summary";
  box.appendChild(h);

  const quiz = document.createElement("p");
  const strong = document.createElement("strong");
  strong.textContent = attempt.title || "Quiz";
  quiz.appendChild(strong);
  box.appendChild(quiz);

  const count = document.createElement("p");
  count.textContent = `Answered ${r.answered} of ${r.total} questions`;
  box.appendChild(count);

  if (r.unanswered && r.unanswered.length) {
    const left = document.createElement("p");
    left.textContent = `Unanswered: ${r.unanswered.join(", ")}`;
    box.appendChild(left);
  }

  const time = document.createElement("p");
  time.textContent =
    r.reason === "time"
      ? "Time ran out — the attempt was closed here."
      : r.leftMs != null
        ? `Time left when you finished: ${fmtClock(r.leftMs)}`
        : "This quiz has no timer.";
  box.appendChild(time);

  const note = document.createElement("p");
  note.textContent =
    "Answers are kept on this device and were not submitted to MIVA.";
  box.appendChild(note);

  messages.appendChild(box);
  messages.scrollTop = messages.scrollHeight;
}

attemptPrimary.addEventListener("click", async () => {
  if (!attempt || !attempt.cmid) return;
  attemptPrimary.disabled = true;
  try {
    if (!attempt.active) await openAttempt(true);
    else if (!(attempt.nav || []).length) await openAttempt(false);
    else await enterQuiz();
  } finally {
    attemptPrimary.disabled = false;
  }
});

quizBack.addEventListener("click", () => {
  if (!attempt) return;
  attempt.view = "chat";
  saveAttempt();
  showChat();
});

quizPrev.addEventListener("click", () => {
  const nav = attempt.nav || [];
  const idx = nav.findIndex((n) => n.number === attempt.currentQ);
  if (idx > 0) showQuestion(nav[idx - 1].number);
});

quizNext.addEventListener("click", () => {
  const nav = attempt.nav || [];
  const idx = nav.findIndex((n) => n.number === attempt.currentQ);
  if (idx >= 0 && idx < nav.length - 1) showQuestion(nav[idx + 1].number);
});

quizFinish.addEventListener("click", () => finishAttempt("manual"));

// Restore after a refresh: the card, the countdown and the open question all
// come back exactly as they were.
if (attempt) {
  if (attempt.finished) {
    showChat();
    renderResults();
  } else if (attempt.view === "quiz" && attempt.currentQ && attempt.active) {
    showQuiz();
    renderQuestion();
  } else {
    showChat();
  }
  renderCard();
}

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (!text) return;
  input.value = "";

  if (text === "/status") {
    addBubble("user", text);
    try {
      const res = await fetch("/status");
      const data = await res.json();
      addAssistant(data.text || "Status unavailable.");
    } catch {
      addBubble("note", "Could not fetch status.");
    }
    return;
  }

  // School views (/quiz <cmid>, /forum <cmid> [limit]) run locally on the bridge
  // and never go to the assistant. The cmid is the id= in an activity link
  // (shown as "cmid: <id>" by the course-content tool).
  // Drafts are typed notes kept on this computer only (.data/drafts.json).
  // They never go to MIVA or to the assistant.
  const draftCmd = text.match(/^\/draft\s+(quiz|forum)\s+(\d+)(?:\s+([\s\S]+))?$/);
  const clearCmd = text.match(/^\/draft\s+clear\s+(quiz|forum)\s+(\d+)$/);
  if (draftCmd || clearCmd || text === "/drafts") {
    addBubble("user", text);
    try {
      if (text === "/drafts") {
        const data = await (await fetch("/drafts")).json();
        if (!data.drafts?.length) return addAssistant("No drafts saved yet.");
        const lines = data.drafts.map(
          (d) => `${d.kind} ${d.cmid} (${new Date(d.updatedAt).toLocaleString()}): ${d.text.slice(0, 80)}`,
        );
        return addAssistant(lines.join("\n"));
      }
      if (clearCmd) {
        const [, kind, cmid] = clearCmd;
        await fetch("/draft", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, cmid: Number(cmid), text: "" }) });
        return addAssistant(`Draft cleared for ${kind} ${cmid}.`);
      }
      const [, kind, cmid, body] = draftCmd;
      if (body === undefined) {
        const data = await (await fetch("/drafts")).json();
        const found = data.drafts?.find((d) => d.kind === kind && d.cmid === Number(cmid));
        return addAssistant(found ? found.text : `No draft for ${kind} ${cmid}.`);
      }
      const res = await fetch("/draft", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind, cmid: Number(cmid), text: body }) });
      const data = await res.json();
      return addAssistant(data.ok ? `Draft saved for ${kind} ${cmid} (kept on this computer only).` : data.error);
    } catch {
      addBubble("note", "Could not save or read drafts.");
    }
    return;
  }

  // Downloads happen ONLY on an explicit /download command.
  //   /download <MIVA file URL>       -> one file
  //   /download pdfs <course>         -> list first, then Confirm to save all
  //   /download videos <course>       -> list first, then Confirm to save a link list
  if (/^\/download\b/.test(text)) {
    addBubble("user", text);
    const single = text.match(/^\/download\s+(https?:\/\/\S+)$/);
    const bulk = text.match(/^\/download\s+(pdfs?|videos?)\s+(.+)$/i);
    if (!single && !bulk) {
      addBubble("note", "Usage: /download <MIVA file link>, /download pdfs <course>, or /download videos <course>");
      return;
    }
    const post = async (path, payload) =>
      (await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) })).json();
    try {
      if (single) {
        const wait = addBubble("note", "Downloading...");
        const data = await post("/download", { url: single[1] });
        wait.remove();
        addAssistant(data.text || data.error || "Download finished.");
        return;
      }
      const kind = bulk[1].toLowerCase().startsWith("pdf") ? "pdf" : "video";
      const wait = addBubble("note", "Finding files (nothing is downloaded yet)...");
      const plan = await post("/download-plan", { course: bulk[2].trim(), kind });
      wait.remove();
      const box = addAssistant(plan.text || plan.error || "Could not list files.");
      if (!plan.ok || !plan.count) return;
      const row = document.createElement("div");
      const confirm = document.createElement("button");
      confirm.type = "button";
      confirm.textContent = kind === "pdf" ? `Confirm: download ${plan.count} file(s)` : "Confirm: save link list";
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel";
      confirm.addEventListener("click", async () => {
        row.remove();
        const note = addBubble("note", kind === "pdf" ? "Downloading, one file at a time..." : "Saving...");
        try {
          const done = await post("/download-run", { planId: plan.planId });
          note.remove();
          addAssistant(done.text || done.error || "Done.");
        } catch {
          note.remove();
          addBubble("note", "The download could not be completed.");
        }
      });
      cancel.addEventListener("click", () => {
        row.remove();
        addBubble("note", "Cancelled. Nothing was downloaded.");
      });
      row.append(confirm, cancel);
      box.appendChild(row);
    } catch {
      addBubble("note", "The bridge is not reachable.");
    }
    return;
  }

  // Video download (/video <cmid> [quality]) runs entirely on the bridge:
  // it resolves the real media address and saves the file to MIVA_Downloads.
  // Progress arrives as `download` events below. The cmid is the id= number
  // in the activity's own URL (shown as "cmid: <id>" by course-content).
  const videoCmd = text.match(/^\/video\s+(\d+)(?:\s+(\d+))?\s*$/);
  if (text === "/video" || /^\/video\b/.test(text)) {
    addBubble("user", text);
    if (!videoCmd) {
      addBubble("note", "Usage: /video <cmid> [quality] — e.g. /video 15625 720 (quality = max height in p, default 1080)");
      return;
    }
    try {
      const res = await fetch("/video", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cmid: Number(videoCmd[1]),
          quality: videoCmd[2] ? Number(videoCmd[2]) : undefined,
        }),
      });
      const data = await res.json();
      // On success the running `download` event already opened the progress
      // line; only a refusal needs its own bubble here.
      if (!data.ok) addBubble("note", data.error || data.text || "Could not start the download.");
    } catch {
      addBubble("note", "The bridge is not reachable.");
    }
    return;
  }

  const school = text.match(/^\/(quiz|forum)(?:\s+(\S+))?(?:\s+(\S+))?$/);
  if (school) {
    addBubble("user", text);
    const [, kind, cmid, limit] = school;
    if (!/^\d+$/.test(cmid ?? "") || (limit !== undefined && !/^\d+$/.test(limit))) {
      addBubble("note", kind === "quiz" ? "Usage: /quiz <cmid>" : "Usage: /forum <cmid> [number of posts]");
      return;
    }
    try {
      const params = new URLSearchParams({ kind, cmid });
      if (limit) params.set("limit", limit);
      const res = await fetch(`/school?${params}`);
      const data = await res.json();
      addAssistant(data.text || data.error || "Nothing to show.");
      if (kind === "quiz" && (data.canContinue || data.actionLabel)) {
        setCardFromQuiz(Number(cmid), data);
      }
    } catch {
      addBubble("note", "Could not load that school view.");
    }
    return;
  }

  addBubble("user", text);
  setBusy(true);
  try {
    const res = await fetch("/message", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text,
        // Optional per-user model key (settings panel). Sent per message,
        // never stored server-side. Empty = use the app's default model.
        apiKey: localStorage.getItem("school-help-brain-key") || "",
        model: localStorage.getItem("school-help-brain-model") || "",
      }),
    });
    if (!res.ok) {
      setBusy(false);
      addBubble("note", "The message could not be sent.");
    }
  } catch {
    setBusy(false);
    addBubble("note", "The bridge is not reachable.");
  }
});

// After a refresh, re-attach to a video download that is still running
// (finished jobs are not re-shown — their files are already on disk).
fetch("/video-status")
  .then((r) => r.json())
  .then((data) => {
    const running = (data.jobs || []).find((j) => j.status === "running");
    if (running) renderDownloadJob(running);
  })
  .catch(() => {});

// AI settings panel: optional per-user model key. Stored in this browser's
// localStorage ONLY and sent per message; the server never persists it.
const KEY_STORE = "school-help-brain-key";
const MODEL_STORE = "school-help-brain-model";
const settingsBtn = document.getElementById("settingsBtn");
const settingsPanel = document.getElementById("settingsPanel");
const brainKeyInput = document.getElementById("brainKey");
const brainModelInput = document.getElementById("brainModel");
const settingsStatus = document.getElementById("settingsStatus");

function refreshSettings() {
  const hasKey = !!localStorage.getItem(KEY_STORE);
  brainKeyInput.value = localStorage.getItem(KEY_STORE) || "";
  brainModelInput.value = localStorage.getItem(MODEL_STORE) || "";
  settingsStatus.textContent = hasKey ? "using your own API key" : "using the app's default AI";
}

settingsBtn.addEventListener("click", () => {
  const open = settingsPanel.hidden;
  settingsPanel.hidden = !open;
  settingsBtn.setAttribute("aria-expanded", String(open));
  if (open) refreshSettings();
});

document.getElementById("settingsSave").addEventListener("click", () => {
  const key = brainKeyInput.value.trim();
  const model = brainModelInput.value.trim();
  if (key) localStorage.setItem(KEY_STORE, key);
  else localStorage.removeItem(KEY_STORE);
  if (model) localStorage.setItem(MODEL_STORE, model);
  else localStorage.removeItem(MODEL_STORE);
  refreshSettings();
  settingsStatus.textContent = key ? "saved — using your own API key" : "saved — using the app's default AI";
});

document.getElementById("settingsClear").addEventListener("click", () => {
  localStorage.removeItem(KEY_STORE);
  localStorage.removeItem(MODEL_STORE);
  refreshSettings();
  settingsStatus.textContent = "cleared — using the app's default AI";
});
