/**
 * SIS / exam-portal API access for M4 tools (PM M4 task 2026-11-24).
 *
 * Every endpoint below is traceable to captured real content; the provenance
 * names the fixture. Nothing here is invented:
 *
 *  - API bases: "https://sis-be.miva.university" and
 *    "https://exam-portal-be.miva.university" are the axios baseURL literals
 *    from fixtures/sis/scripts/_next_static_chunks_2zjkxf3h6-bjh.js.txt
 *    (module 182734, export "l") and
 *    fixtures/sis/scripts/exam-portal-root___next_static_chunks_7506-de2f5688b699aed1.js.txt.
 *  - Route paths come from the app's own route registries in
 *    fixtures/sis/scripts/_next_static_chunks_06g6xm6xkdikn.js.txt (SIS) and
 *    fixtures/sis/scripts/exam-portal-root___next_static_chunks_7506-de2f5688b699aed1.js.txt
 *    (exam portal), and each was captured live in fixtures/sis/api-*.json.
 *
 * All reads go through the existing read path (readPage: single queue, 10-minute
 * cache, redirect manual, typed SESSION_EXPIRED). GET only — no writes anywhere.
 * Auth: Bearer token + X-Origin-Portal header via sisAuthHeaders() (token is a
 * secret and is never logged).
 */
import { readPage, SessionExpiredError, sisAuthHeaders } from "../auth/read.js";
import { enqueue } from "./queue.js";

export const SIS_BE = "https://sis-be.miva.university";
export const EXAM_BE = "https://exam-portal-be.miva.university";

export interface Endpoint {
  base: string;
  path: string;
  provenance: string;
}

export const endpoints = {
  studentGet: {
    base: SIS_BE,
    path: "student/get",
    provenance:
      "route registry student.GET in fixtures/sis/scripts/_next_static_chunks_06g6xm6xkdikn.js.txt; captured in fixtures/sis/api-student-get.json",
  } satisfies Endpoint,
  enrolledCourses: {
    base: SIS_BE,
    path: "enrollment/student/enrolled-courses",
    provenance:
      "route registry student.COURSE_LIST in fixtures/sis/scripts/_next_static_chunks_06g6xm6xkdikn.js.txt; requires query param student_id (fixtures/sis/api-enrolled-courses.json errors 'student id is required' and fixtures/sis/api-enrolled-courses-ok.json errors 'invalid id:student_id'; value is the UUID at data.personal_details.id in fixtures/sis/api-student-get.json); captured OK in fixtures/sis/api-enrolled-courses-v2.json",
  } satisfies Endpoint,
  examsUpcoming: {
    base: EXAM_BE,
    path: "student/exams/upcoming",
    provenance:
      "exam-portal route registry student.UPCOMING in fixtures/sis/scripts/exam-portal-root___next_static_chunks_7506-de2f5688b699aed1.js.txt; captured in fixtures/sis/api-exams-upcoming.json",
  } satisfies Endpoint,
  examsPast: {
    base: EXAM_BE,
    path: "student/exams/past",
    provenance:
      "exam-portal route registry student.PAST in fixtures/sis/scripts/exam-portal-root___next_static_chunks_7506-de2f5688b699aed1.js.txt; captured in fixtures/sis/api-exams-past.json",
  } satisfies Endpoint,
  examDetails: {
    base: EXAM_BE,
    path: "student/exams/",
    provenance:
      "exam-portal route registry student.DETAILS ('student/exams/' + id) in fixtures/sis/scripts/exam-portal-root___next_static_chunks_7506-de2f5688b699aed1.js.txt; captured in fixtures/sis/api-exam-detail.json",
  } satisfies Endpoint,
  examSelectedCentre: {
    base: EXAM_BE,
    path: "student/exams/",
    suffix: "/selected-centre",
    provenance:
      "exam-portal route registry student.SELECTED_CENTRE ('student/exams/'+id+'/selected-centre') in fixtures/sis/scripts/exam-portal-root___next_static_chunks_7506-de2f5688b699aed1.js.txt; captured in fixtures/sis/api-exam-selected-centre.json",
  } satisfies Endpoint & { suffix: string },
  letterCreate: {
    base: SIS_BE,
    path: "student/letter-requests",
    provenance:
      "route registry services.LETTER_REQUEST in fixtures/sis/scripts/_next_static_chunks_06g6xm6xkdikn.js.txt; method POST proven by the literal call site i.L.post(...LETTER_REQUEST, e) with its body construction in fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt",
  } satisfies Endpoint,
  serviceRequests: {
    base: SIS_BE,
    path: "student/service-fee-requests",
    provenance:
      "route registry services.LIST_SERVICE_REQUEST in fixtures/sis/scripts/_next_static_chunks_06g6xm6xkdikn.js.txt; captured in fixtures/sis/api-service-fee-requests.json (real list endpoint; the student's list is currently empty)",
  } satisfies Endpoint,
};

/**
 * WRITE PATH (M5) — the only POST in the project. Used exclusively by
 * submitTicket after its full gate (literal "yes" + revalidation); never by
 * prepareTicket, never during development. The single queue owns it. Auth
 * headers are the sisAuthHeaders() pair and only ever go to the proven API
 * origins (same hardening as read.ts, Kimi M4 review).
 */
export const API_ORIGINS = new Set(["sis-be.miva.university", "exam-portal-be.miva.university"]);

export async function sisPostJson(url: string, body: unknown): Promise<{ status: number; json: unknown }> {
  const target = new URL(url);
  if (!API_ORIGINS.has(target.hostname.toLowerCase())) {
    throw new Error(`Refusing to POST outside the proven API origins: ${originSafe(target)}`);
  }
  return enqueue(
    `POST ${originSafe(target)}`,
    async () => {
      const res = await fetch(target, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json", ...sisAuthHeaders() },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      if (res.status === 401) {
        throw new SessionExpiredError(`server returned 401 at ${originSafe(target)}`);
      }
      if (res.status >= 300 && res.status < 400) {
        throw new SessionExpiredError(`${originSafe(target)} redirected (likely to a login path)`);
      }
      let json: unknown = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = text;
      }
      return { status: res.status, json };
    },
    { duringReservation: true },
  );
}

function originSafe(u: URL): string {
  return u.origin + u.pathname;
}

/** GET one API URL through the existing read path and parse JSON.
 *  bypassCache skips the 10-minute read cache (Kimi M5 review note 2). */
export async function sisGetJson(url: string, duringReservation = false, bypassCache = false): Promise<unknown> {
  const page = await readPage(url, sisAuthHeaders(), duringReservation, bypassCache);
  try {
    return JSON.parse(page.text);
  } catch {
    throw new Error(
      `Response from ${page.url} was not JSON (status ${page.status}). ` +
        `If the session expired, sign in again in the app (person icon), or run: npm run login`,
    );
  }
}

/** Build a full API URL from an endpoint entry. */
export function apiUrl(e: Endpoint & { suffix?: string }, tail = ""): string {
  return `${e.base}/${e.path}${tail}${e.suffix ?? ""}`;
}
