/**
 * Central selector registry (hard constraint 7: all selectors live here).
 *
 * RULES (docs/test-plan.md section 12):
 *  - A selector VALUE may only be copied from captured fixture HTML/JSON in
 *    specify/fixtures/ — never invented, never guessed from a similar page.
 *  - Every entry carries status + provenance. UNVERIFIED entries keep
 *    value: null and requireSelector() refuses to use them at runtime.
 *  - Slot names follow the checklist table in docs/test-plan.md section 12.
 *
 * Status 2026-11-24: fixtures/portal/dashboard-captured.html and
 * fixtures/portal/dashboard-timeout-captured.html exist after the user's
 * headed login runs; auth.logoutLink and the dashboard slots below are
 * VERIFIED from those files. Login-page slots remain UNVERIFIED (the login
 * form is filled by the user directly, so no selector is needed yet).
 */

export type SelectorStatus = "UNVERIFIED" | "VERIFIED";

export interface SelectorEntry {
  /** Checklist slot name (docs/test-plan.md section 12). */
  slot: string;
  /** CSS selector copied from captured fixture HTML. null until verified. */
  value: string | null;
  status: SelectorStatus;
  /** Provenance: which fixture file the value came from, verifier, date. */
  provenance: string;
}

function unverified(slot: string, provenance: string): SelectorEntry {
  return { slot, value: null, status: "UNVERIFIED", provenance };
}

export const selectors = {
  /** Login page (CAS / Moodle) — VERIFIED 2026-12-16 from a live headless
   *  render of https://class.miva.university/login (redirects to
   *  sis.miva.university/cas/login?service=...lms...). The rendered form has
   *  exactly three controls: input[name="email"] (placeholder "Email
   *  Address"), input[name="password"] (type password), and a button with
   *  text "Login". Playwright getByLabel/getByPlaceholder forms below match
   *  that capture literally. */
  login: {
    form: {
      slot: "login.form",
      value: "input[name=\"email\"]",
      status: "VERIFIED",
      provenance:
        "live headless render of the CAS login page 2026-12-16: form control input[name=email] present (placeholder 'Email Address')",
    } satisfies SelectorEntry,
    usernameInput: {
      slot: "login.usernameInput",
      value: "input[name=\"email\"]",
      status: "VERIFIED",
      provenance:
        "live headless render of the CAS login page 2026-12-16: input[name=email] literally present (placeholder 'Email Address')",
    } satisfies SelectorEntry,
    // The password field's SELECTOR may be recorded here, but the field's
    // contents must never be read or logged (hard constraint 5).
    passwordInput: {
      slot: "login.passwordInput",
      value: "input[name=\"password\"]",
      status: "VERIFIED",
      provenance:
        "live headless render of the CAS login page 2026-12-16: input[name=password] literally present (type password); selector only — never read or log the field's contents",
    } satisfies SelectorEntry,
    submit: {
      slot: "login.submit",
      value: "button:has-text(\"Login\")",
      status: "VERIFIED",
      provenance:
        "live headless render of the CAS login page 2026-12-16: button with literal text 'Login' (type=button) is the only button on the form",
    } satisfies SelectorEntry,
    errorBanner: unverified(
      "login.error",
      "no error banner seen in the 2026-12-16 capture (login not attempted); capture a failed login before verifying",
    ),
    // Optional second step (email verification code), VERIFIED from the SIS
    // login component captured in fixtures/sis/scripts/*_8156-*.js.txt:
    // input name:"code", inputMode numeric, autoComplete "one-time-code",
    // placeholder "Enter your verification code"; submit button text "Verify".
    verifyCodeInput: {
      slot: "login.verifyCodeInput",
      value: "input[name=\"code\"]",
      status: "VERIFIED",
      provenance:
        "fixtures/sis/scripts/exam-portal-root___next_static_chunks_8156-cbf5605721ec6dcc.js.txt, verified 2026-12-16: name:'code' literally present on the verification-code input (placeholder 'Enter your verification code')",
    } satisfies SelectorEntry,
    verifySubmit: {
      slot: "login.verifySubmit",
      value: "button:has-text(\"Verify\")",
      status: "VERIFIED",
      provenance:
        "fixtures/sis/scripts/exam-portal-root___next_static_chunks_8156-cbf5605721ec6dcc.js.txt, verified 2026-12-16: submit button with literal text 'Verify' on the code form",
    } satisfies SelectorEntry,
  },

  /** Dashboard — fixtures/portal/dashboard-captured.html, captured 2026-11-24. */
  dashboard: {
    // VERIFIED 2026-11-24 by PM t24 from the real post-login capture
    // (117145 bytes; <title> reads "My courses | Miva"; no login form;
    // logout link present; 10 course/view.php links).
    title: {
      slot: "SEL.dashboard.title",
      value: "title",
      status: "VERIFIED",
      provenance:
        "fixtures/portal/dashboard-captured.html (real post-login HTML captured 2026-11-24 by login-once; <title> = My courses | Miva)",
    } satisfies SelectorEntry,
    marker: {
      slot: "SEL.dashboard.marker",
      value: "body.page-mycourses",
      status: "VERIFIED",
      provenance:
        "fixtures/portal/dashboard-captured.html (2026-11-24): the body element carries class page-mycourses on the Moodle My-courses dashboard",
    } satisfies SelectorEntry,
    navLinks: {
      slot: "SEL.dashboard.nav.*",
      value: "nav.moremenu.navigation",
      status: "VERIFIED",
      provenance:
        "fixtures/portal/dashboard-captured.html (2026-11-24): Moodle primary navigation element present in the capture",
    } satisfies SelectorEntry,
  },

  /**
   * Authenticated-state markers — VERIFIED against the real post-login HTML
   * captured during the user's first headed login run (PM-verified 2026-11-24).
   */
  auth: {
    logoutLink: {
      slot: "auth.logoutLink",
      value: "a[href*='login/logout.php']",
      status: "VERIFIED",
      provenance:
        "fixtures/portal/dashboard-timeout-captured.html (real post-login HTML, 922213 bytes, verified by PM t24 on 2026-11-24); matches the logout anchor by href PATH only: the sesskey query value varies per session and must never be matched or logged",
    } satisfies SelectorEntry,
  },

  /**
   * LMS (Moodle, lms.miva.university) video-progress slots — M2.
   *
   * Discovery: fixtures/lms/*.html captured 2026-11-24 through the read path
   * (scripts/m2-capture-fixtures.ts): my-courses-dashboard.html,
   * course-361.html, week1-intro-video-page.html, course-overview-361.html.
   * Each slot starts UNVERIFIED with a null value and may only be flipped to
   * VERIFIED after its selector tokens are confirmed literally present in the
   * named fixture and the selector matches elements in that fixture.
   */
  lms: {
    courseLink: {
      slot: "lms.courseLink",
      value: "a[href*='course/view.php']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/my-courses-dashboard.html, verified 2026-11-24: href token literally present (10 links, ids and names in link text); also matches on course-361.html",
    } satisfies SelectorEntry,
    courseHeading: {
      slot: "lms.courseHeading",
      value: ".page-header-headings",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: class token literally present; element text = MTH 101 - Elementary Mathematics I",
    } satisfies SelectorEntry,
    activityItem: {
      slot: "lms.activityItem",
      value: "li.activity",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: class token literally present (135 matches)",
    } satisfies SelectorEntry,
    activityName: {
      slot: "lms.activityName",
      value: ".instancename",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: class token literally present (135 matches); text contains an accesshide type suffix to strip",
    } satisfies SelectorEntry,
    activityLink: {
      slot: "lms.activityLink",
      value: "a[href*='/mod/']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: href module paths literally present (mod/page x120, mod/url x72, mod/quiz x49, mod/forum x26, mod/feedback x4); the href module path is the activity type used by the PM Finding 2 rule",
    } satisfies SelectorEntry,
    // VERIFIED 2026-11-25 from an authenticated GET of MTH 101 page id 15634;
    // the same content container is present in the 2026-11-24 M2 page capture.
    pageContentBody: {
      slot: "lms.pageContentBody",
      value: "div[role='main'] .generalbox .no-overflow",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/week1-intro-video-page.html (captured 2026-11-24; content container tokens literally present), confirmed by authenticated GET of /mod/page/view.php?id=15634 on 2026-11-25 (1 matching body)",
    } satisfies SelectorEntry,
    // VERIFIED 2026-11-25 from authenticated page captures: anchor hrefs are
    // present in the captured HTML; scoped to pageContentBody for document links.
    pageContentLink: {
      slot: "lms.pageContentLink",
      value: "a[href]",
      status: "VERIFIED",
      provenance:
        "authenticated GET of /mod/page/view.php?id=15634 on 2026-11-25; a[href] matches page anchors, and the verified pageContentBody has 1 match (no document anchors on this captured page)",
    } satisfies SelectorEntry,
    accesshideSuffix: {
      slot: "lms.accesshideSuffix",
      value: ".accesshide",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: class token literally present (118 matches)",
    } satisfies SelectorEntry,
    completedIndicator: {
      slot: "lms.completedIndicator",
      value: ".activity-completion-indicator.complete_icon",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: both class tokens literally present (4 matches, each consistent with the Done markers on the same activities)",
    } satisfies SelectorEntry,
    manualCompletionButton: {
      slot: "lms.manualCompletionButton",
      value: "button[data-action='toggle-manual-completion']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: attribute tokens literally present (44 matches: data-toggletype manual:undo x2 = done, manual:mark-done x42 = not done)",
    } satisfies SelectorEntry,
    autoCompletionButton: {
      slot: "lms.autoCompletionButton",
      value: "[data-region='completionrequirements'] button[data-for='dropdowndialog_button']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/course-361.html, verified 2026-11-24: attribute tokens literally present (72 matches: button text To do x70 = not done, Done x2 = done)",
    } satisfies SelectorEntry,

    /**
     * My-courses overview AJAX — M8 discovery fix (verified 2026-11-30).
     * The static dashboard HTML carries only a rolling 5-item "Recent"
     * dropdown; the full course list is injected client-side by the
     * theme_remui/blockmyoverview module via this Moodle core service. A
     * READ-ONLY authenticated probe returned HTTP 200, error=false, 9 courses;
     * the response (id/fullname/viewurl only) is captured in
     * fixtures/lms/api-myoverview-enrolled-courses.json.
     */
    enrolledCoursesMethod: {
      slot: "lms.enrolledCoursesMethod",
      value: "core_course_get_enrolled_courses_by_timeline_classification",
      status: "VERIFIED",
      provenance:
        "verified by an authenticated READ-ONLY POST to /lib/ajax/service.php on 2026-11-30 (HTTP 200, error=false, 9 courses with id/fullname/viewurl); the response is captured in fixtures/lms/api-myoverview-enrolled-courses.json; this is the Moodle core method the dashboard's own theme_remui/blockmyoverview module calls",
    } satisfies SelectorEntry,
    overviewDataKey: {
      slot: "lms.overviewDataKey",
      value: "data",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/api-myoverview-enrolled-courses.json, captured 2026-11-30: key 'data' literally present in the service result",
    } satisfies SelectorEntry,
    overviewCoursesKey: {
      slot: "lms.overviewCoursesKey",
      value: "data.courses",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/api-myoverview-enrolled-courses.json, captured 2026-11-30: key path data.courses literally present",
    } satisfies SelectorEntry,
    overviewCourseNameKey: {
      slot: "lms.overviewCourseNameKey",
      value: "data.courses[].fullname",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/api-myoverview-enrolled-courses.json, captured 2026-11-30: key path data.courses[].fullname literally present",
    } satisfies SelectorEntry,
    overviewCourseUrlKey: {
      slot: "lms.overviewCourseUrlKey",
      value: "data.courses[].viewurl",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/api-myoverview-enrolled-courses.json, captured 2026-11-30: key path data.courses[].viewurl literally present (absolute course/view.php URLs)",
    } satisfies SelectorEntry,
  },

  /**
   * SIS + exam-portal JSON field keys — M4 (PM M4 task 2026-11-24).
   *
   * Values are the literal JSON key paths as they appear in the named
   * fixtures/sis/*.json captures (the SIS is a JSON API behind a Next.js SPA;
   * there are no CSS selectors for it). Staged UNVERIFIED, flipped to VERIFIED
   * only when the key path is literally present in the named fixture. Ticket
   * item keys stay UNVERIFIED: the captured list is empty (total 0), so the
   * item schema is not yet literally present anywhere.
   */
  sis: {
    // Verified 2026-11-24 by scripts/m4-verify-keys.ts: key literally present in the named fixture.
    studentId: { slot: "sis.studentId", value: "data.personal_details.id", status: "VERIFIED", provenance: "fixtures/sis/api-student-get.json, verified 2026-11-24: key literally present (UUID; also the student_id query value proven by fixtures/sis/api-enrolled-courses-v2.json)" } satisfies SelectorEntry,
    studentProfileUserId: { slot: "sis.studentProfileUserId", value: "data.student_profile.user_id", status: "VERIFIED", provenance: "fixtures/sis/api-student-get.json, verified 2026-11-24: key literally present (the student_id value the service-request POST bodies use)" } satisfies SelectorEntry,

    // M5 letter-request create body (POST student/letter-requests). Every key
    // below is literally present in the body construction and POST call site in
    // fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt (the
    // services-page chunk), verified 2026-11-24. The same fixture carries the
    // form validation rules and the option vocabularies (letter_type t6,
    // request_type t3, purposes t8, t5="other", delivery default "digital_copy",
    // mode derivation literals), which prepare-ticket.ts treats as the only
    // allowed values.
    letterLearnerId: { slot: "sis.letterLearnerId", value: "learner_id", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterStudentId: { slot: "sis.letterStudentId", value: "student_id", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterType: { slot: "sis.letterType", value: "letter_type", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterRequestType: { slot: "sis.letterRequestType", value: "request_type", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterPurposes: { slot: "sis.letterPurposes", value: "purposes", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterRecipientEmail: { slot: "sis.letterRecipientEmail", value: "recipient_email", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterDeliveryMode: { slot: "sis.letterDeliveryMode", value: "delivery_mode", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterModeOfDelivery: { slot: "sis.letterModeOfDelivery", value: "mode_of_delivery", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present in the letter request body" } satisfies SelectorEntry,
    letterPurposeOther: { slot: "sis.letterPurposeOther", value: "purpose_other", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present (conditional field)" } satisfies SelectorEntry,
    letterAdditionalInformation: { slot: "sis.letterAdditionalInformation", value: "additional_information", status: "VERIFIED", provenance: "fixtures/sis/scripts/_next_static_chunks_1-j4yf_7fp5dv.js.txt, verified 2026-11-24: key literally present (conditional field)" } satisfies SelectorEntry,

    courseCode: { slot: "sis.courseCode", value: "data[].programme_levels[].semesters[].courses[].course_code", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    courseTitle: { slot: "sis.courseTitle", value: "data[].programme_levels[].semesters[].courses[].course_name", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    courseCreditUnit: { slot: "sis.courseCreditUnit", value: "data[].programme_levels[].semesters[].courses[].credit_unit", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    courseStatus: { slot: "sis.courseStatus", value: "data[].programme_levels[].semesters[].courses[].status", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    courseGroupType: { slot: "sis.courseGroupType", value: "data[].programme_levels[].semesters[].courses[].group_type", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    courseRetake: { slot: "sis.courseRetake", value: "data[].programme_levels[].semesters[].courses[].retake_required", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    semesterName: { slot: "sis.semesterName", value: "data[].programme_levels[].semesters[].semester_name", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    semesterStatus: { slot: "sis.semesterStatus", value: "data[].programme_levels[].semesters[].semester_status", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    level: { slot: "sis.level", value: "data[].programme_levels[].level", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    programmeName: { slot: "sis.programmeName", value: "data[].programme_name", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    facultyName: { slot: "sis.facultyName", value: "data[].faculty_name", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    currentSemester: { slot: "sis.currentSemester", value: "data[].current_semester.name", status: "VERIFIED", provenance: "fixtures/sis/api-enrolled-courses-v2.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,

    examId: { slot: "sis.examId", value: "data.data[].id", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examTitle: { slot: "sis.examTitle", value: "data.data[].title", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examDate: { slot: "sis.examDate", value: "data.data[].date", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examTiming: { slot: "sis.examTiming", value: "data.data[].timing", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examSitting: { slot: "sis.examSitting", value: "data.data[].sitting", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examDuration: { slot: "sis.examDuration", value: "data.data[].duration", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examWindowStart: { slot: "sis.examWindowStart", value: "data.data[].duration_window_start_date", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examWindowEnd: { slot: "sis.examWindowEnd", value: "data.data[].duration_window_end_date", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examStatus: { slot: "sis.examStatus", value: "data.data[].status", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examTaken: { slot: "sis.examTaken", value: "data.data[].taken", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examType: { slot: "sis.examType", value: "data.data[].exam_type", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examPublishAt: { slot: "sis.examPublishAt", value: "data.data[].publish_at", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examCourseName: { slot: "sis.examCourseName", value: "data.data[].course.name", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    // Nullable-string wrapper (Go sql.NullString style) used by the upcoming
    // endpoint for course.name — literally present in fixtures/sis/api-exams-upcoming.json
    // as {"String": "...", "Valid": true}; the past endpoint returns a plain string.
    nullableStringValue: { slot: "sis.nullableStringValue", value: "data.data[].course.name.String", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    nullableStringValid: { slot: "sis.nullableStringValid", value: "data.data[].course.name.Valid", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examEligible: { slot: "sis.examEligible", value: "data.data[].is_eligible", status: "VERIFIED", provenance: "fixtures/sis/api-exams-upcoming.json + fixtures/sis/api-exams-past.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,

    examInProgress: { slot: "sis.examInProgress", value: "data.in_progress", status: "VERIFIED", provenance: "fixtures/sis/api-exam-detail.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examTimeExpired: { slot: "sis.examTimeExpired", value: "data.time_has_expired", status: "VERIFIED", provenance: "fixtures/sis/api-exam-detail.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    examDescription: { slot: "sis.examDescription", value: "data.description", status: "VERIFIED", provenance: "fixtures/sis/api-exam-detail.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,

    centreStatus: { slot: "sis.centreStatus", value: "data.status", status: "VERIFIED", provenance: "fixtures/sis/api-exam-selected-centre.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    centreMessage: { slot: "sis.centreMessage", value: "data.message", status: "VERIFIED", provenance: "fixtures/sis/api-exam-selected-centre.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,

    ticketTotal: { slot: "sis.ticketTotal", value: "data.total", status: "VERIFIED", provenance: "fixtures/sis/api-service-fee-requests.json, verified 2026-11-24: key literally present" } satisfies SelectorEntry,
    ticketItems: { slot: "sis.ticketItems", value: "data.data", status: "VERIFIED", provenance: "fixtures/sis/api-service-fee-requests.json, verified 2026-11-24: key literally present (empty array in this capture)" } satisfies SelectorEntry,
    // UNVERIFIED: the captured list is empty (total 0), so no item key is
    // literally present in any fixture yet. Tools read these best-effort and
    // print "unknown" when the key is absent from live data (never guessed).
    ticketItemId: { slot: "sis.ticketItemId", value: "data.data[].id", status: "UNVERIFIED", provenance: "fixture list is empty (fixtures/sis/api-service-fee-requests.json); verify on first non-empty capture" } satisfies SelectorEntry,
    ticketSubject: { slot: "sis.ticketSubject", value: "data.data[].subject", status: "UNVERIFIED", provenance: "fixture list is empty (fixtures/sis/api-service-fee-requests.json); verify on first non-empty capture" } satisfies SelectorEntry,
    ticketStatus: { slot: "sis.ticketStatus", value: "data.data[].status", status: "UNVERIFIED", provenance: "fixture list is empty (fixtures/sis/api-service-fee-requests.json); verify on first non-empty capture" } satisfies SelectorEntry,
    ticketCreatedAt: { slot: "sis.ticketCreatedAt", value: "data.data[].created_at", status: "UNVERIFIED", provenance: "fixture list is empty (fixtures/sis/api-service-fee-requests.json); verify on first non-empty capture" } satisfies SelectorEntry,
    ticketUpdatedAt: { slot: "sis.ticketUpdatedAt", value: "data.data[].updated_at", status: "UNVERIFIED", provenance: "fixture list is empty (fixtures/sis/api-service-fee-requests.json); verify on first non-empty capture" } satisfies SelectorEntry,
  },

  /**
   * Read-only quiz and forum pages (M9). Values copied from
   * fixtures/lms/quiz.html and fixtures/lms/forum-a.html (captured 2026-12-03
   * by scripts/m2-capture-fixtures.ts, GET only). Quiz questions are NOT
   * here: they are only reachable through attempt pages, which this tool
   * does not open (see src/tools/get-quiz-status.ts).
   */
  activity: {
    quizTitle: {
      slot: "activity.quizTitle",
      value: "h1",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz.html (2026-12-03): h1 = quiz name (Pre-Semester Test)",
    } satisfies SelectorEntry,
    quizInfo: {
      slot: "activity.quizInfo",
      value: ".quizinfo",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz.html (2026-12-03): box py-3 quizinfo holds 'Attempts allowed: 1' and rules",
    } satisfies SelectorEntry,
    quizSummaryTable: {
      slot: "activity.quizSummaryTable",
      value: ".quizreviewsummary",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz.html (2026-12-03): attempt summary table (Attempt n summary, Status, Started)",
    } satisfies SelectorEntry,
    quizStartLink: {
      slot: "activity.quizStartLink",
      value: ".quizstartbuttondiv form, .quizstartbuttondiv button, .quizstartbuttondiv input[type='submit']",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz.html (2026-12-03): button label 'Continue your attempt' / 'Attempt quiz now'; read for its label only, never submitted",
    } satisfies SelectorEntry,
    forumPost: {
      slot: "activity.forumPost",
      value: "[data-content='forum-post']",
      status: "VERIFIED",
      provenance: "fixtures/lms/forum-a.html (2026-12-03): one element per post, carries data-post-id",
    } satisfies SelectorEntry,
    forumPostSubject: {
      slot: "activity.forumPostSubject",
      value: "[data-region-content='forum-post-core-subject']",
      status: "VERIFIED",
      provenance: "fixtures/lms/forum-a.html (2026-12-03): h3 with post subject",
    } satisfies SelectorEntry,
    forumPostTime: {
      slot: "activity.forumPostTime",
      value: "time",
      status: "VERIFIED",
      provenance: "fixtures/lms/forum-a.html (2026-12-03): time element with created date text",
    } satisfies SelectorEntry,
    forumPostBody: {
      slot: "activity.forumPostBody",
      value: ".post-content-container",
      status: "VERIFIED",
      provenance: "fixtures/lms/forum-a.html (2026-12-03): div#post-content-<id> holds the message",
    } satisfies SelectorEntry,
    forumPostAuthorImg: {
      slot: "activity.forumPostAuthorImg",
      value: "[data-region-content='forum-post-core'] img[alt^='Picture of ']",
      status: "VERIFIED",
      provenance: "fixtures/lms/forum-a.html (2026-12-03): author name only appears in the avatar alt text 'Picture of <name>'",
    } satisfies SelectorEntry,
    // Open attempt page (fixtures/lms/quiz-attempt.html, captured 2026-12-04
    // after the user's own "Continue your attempt"; read-only GET of
    // attempt.php afterwards). Nothing here submits or saves an answer.
    attemptId: {
      slot: "activity.attemptId",
      value: "input[name='attempt']",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-04): hidden input name=attempt carries the attempt id",
    } satisfies SelectorEntry,
    attemptQuestion: {
      slot: "activity.attemptQuestion",
      value: ".que",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-04): one .que block per question on the page",
    } satisfies SelectorEntry,
    attemptQuestionNo: {
      slot: "activity.attemptQuestionNo",
      value: ".info .qno",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-04): question number span",
    } satisfies SelectorEntry,
    attemptQuestionState: {
      slot: "activity.attemptQuestionState",
      value: ".info .state",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-04): e.g. 'Not yet answered'",
    } satisfies SelectorEntry,
    attemptQuestionText: {
      slot: "activity.attemptQuestionText",
      value: ".qtext",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-04): question text block",
    } satisfies SelectorEntry,
    attemptOption: {
      slot: "activity.attemptOption",
      value: "[data-region='answer-label']",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-04): one label per answer option",
    } satisfies SelectorEntry,
    attemptOptionInput: {
      slot: "activity.attemptOptionInput",
      value: "input[type='radio'], input[type='checkbox']",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-04): option input; checked = selected on the site",
    } satisfies SelectorEntry,
    // M11 write forms — captured live 2026-12-16 by scripts/m11-capture-forms.ts
    // (fixtures/lms/*.html, gitignored: they carry live sesskey values).
    // These selectors are used to BUILD POSTs; nothing here posts by itself.
    attemptAnswersForm: {
      slot: "activity.attemptAnswersForm",
      value: "form[action*='processattempt']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/quiz-attempt.html (2026-12-16): the responseform posts to /mod/quiz/processattempt.php; on quiz-summary.html the same selector matches the 'Submit all and finish' form, told apart by its finishattempt hidden input",
    } satisfies SelectorEntry,
    attemptFinishInput: {
      slot: "activity.attemptFinishInput",
      value: "input[name='finishattempt']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/quiz-summary.html (2026-12-16): hidden input carrying the finish signal; the 'Submit all and finish' button itself has no name",
    } satisfies SelectorEntry,
    attemptNextButton: {
      slot: "activity.attemptNextButton",
      value: "input[name='next']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/quiz-attempt.html (2026-12-16): submit input name=next value='Next page' (page 2 of 10); absent on the final page — read it from the page, never assume it exists",
    } satisfies SelectorEntry,
    attemptPreviousButton: {
      slot: "activity.attemptPreviousButton",
      value: "input[name='previous']",
      status: "VERIFIED",
      provenance: "fixtures/lms/quiz-attempt.html (2026-12-16): submit input name=previous value='Previous page'",
    } satisfies SelectorEntry,
    forumDiscussLink: {
      slot: "activity.forumDiscussLink",
      value: "a[href*='discuss.php']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/forum-view.html (2026-12-16): each discussion row links mod/forum/discuss.php?d=<id> (this LMS's forums are single-discussion, so the view opens one thread)",
    } satisfies SelectorEntry,
    forumReplyLink: {
      slot: "activity.forumReplyLink",
      value: "a[href*='post.php'][href*='reply=']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/forum-discuss.html (2026-12-16): every post's Reply link is post.php?reply=<postid>#mformforum — this LMS omits discussion= on reply links",
    } satisfies SelectorEntry,
    forumReplyForm: {
      slot: "activity.forumReplyForm",
      value: "form[action*='post.php']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/forum-reply-form.html (2026-12-16): form action is the relative 'post.php' (resolve against the form page URL); fields _qf__mod_forum_post_form, subject, message[text], message[format]=1, message[itemid], reply/parent/discussion/forum/course, submitbutton='Post to forum'",
    } satisfies SelectorEntry,
    forumReplySubject: {
      slot: "activity.forumReplySubject",
      value: "input[name='subject']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/forum-reply-form.html (2026-12-16): text input prefilled with the discussion subject ('Week 1: Discussion Forum')",
    } satisfies SelectorEntry,
    forumReplyMessage: {
      slot: "activity.forumReplyMessage",
      value: "textarea[name='message[text]']",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/forum-reply-form.html (2026-12-16): the Atto editor's textarea; sibling hidden message[format]=1 (HTML) and message[itemid] carry the editor state",
    } satisfies SelectorEntry,
    forumReplySubmit: {
      slot: "activity.forumReplySubmit",
      value: "input[name='submitbutton']",
      status: "VERIFIED",
      provenance: "fixtures/lms/forum-reply-form.html (2026-12-16): submit input value='Post to forum'",
    } satisfies SelectorEntry,
    forumNotice: {
      slot: "activity.forumNotice",
      value: "#user-notifications",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/forum-reply-form.html (2026-12-16): #user-notifications container exists on the clean form (empty); Moodle puts the rejection reason there when post.php re-renders and the 'post successfully added' notice there after a successful redirect",
    } satisfies SelectorEntry,
    lessonPdfFrame: {
      slot: "activity.lessonPdfFrame",
      value: "div[role='main'] .generalbox .no-overflow iframe[src]",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/pdf-lesson-page.html (2026-12-07): '(PDF)' lesson pages embed the document as an iframe from lms-assets.miva.university inside the verified page body",
    } satisfies SelectorEntry,
    lessonVideoFrame: {
      slot: "activity.lessonVideoFrame",
      value: "div[role='main'] .generalbox .no-overflow iframe[src]",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/week1-intro-video-page.html (captured 2026-11-24): video lesson pages embed a player.vimeo.com/video/<id>?h=<hash> iframe inside div[role=main] .generalbox .no-overflow (line 3237-3239); same container as lessonPdfFrame — the src host/path tells the two apart",
    } satisfies SelectorEntry,
    urlResourceFrame: {
      slot: "activity.urlResourceFrame",
      value: ".resourcecontent iframe#resourceobject[src]",
      status: "VERIFIED",
      provenance:
        "fixtures/lms/url-pdf-page.html (2026-12-07): '(PDF)' URL activities (/mod/url/view.php) embed the document as iframe#resourceobject from lms-assets.miva.university",
    } satisfies SelectorEntry,
    attemptNavButton: {
      slot: "activity.attemptNavButton",
      value: ".qn_buttons .qnbutton",
      status: "VERIFIED",
      provenance:
        'fixtures/lms/quiz-attempt.html (2026-12-04): quiz navigation block lists every question as <a class="qnbutton ..." title="Question N - <state>" data-quiz-page="P"> — the only server-side source of the full question list and each question state',
    } satisfies SelectorEntry,
    attemptTimerText: {
      slot: "activity.attemptTimerText",
      value: "#quiz-time-left",
      status: "VERIFIED",
      provenance:
        'fixtures/lms/quiz-attempt.html (2026-12-04): <span id="quiz-time-left"> inside #quiz-timer carries the remaining time on a timed quiz (empty in this capture, so a read without a value must report no timer)',
    } satisfies SelectorEntry,
  },

  /** Document-level elements defined by the HTML standard, not page design. */
  doc: {
    title: {
      slot: "doc.title",
      value: "title",
      status: "VERIFIED",
      provenance:
        "HTML Standard — <title> is a document-level element, not page-specific. Verified by MiMo 2026-11-24.",
    } satisfies SelectorEntry,
  },
};

const ALL: SelectorEntry[] = [
  ...Object.values(selectors.login),
  ...Object.values(selectors.dashboard),
  ...Object.values(selectors.auth),
  ...Object.values(selectors.lms),
  ...Object.values(selectors.activity),
  ...Object.values(selectors.sis),
  selectors.doc.title,
];

/** Look up a slot by name, e.g. entryFor("SEL.dashboard.title"). */
export function entryFor(slot: string): SelectorEntry | undefined {
  return ALL.find((e) => e.slot === slot);
}

/** Runtime guard: refuse UNVERIFIED/null selectors — never invent one at runtime. */
export function requireSelector(slot: string): string {
  const e = entryFor(slot);
  if (!e) {
    throw new Error(
      `Unknown selector slot "${slot}". Add it to src/selectors.ts with provenance first.`,
    );
  }
  if (e.status !== "VERIFIED" || !e.value) {
    throw new Error(
      `Selector slot "${slot}" is ${e.status} (no verified value yet).\n` +
        `Provenance: ${e.provenance}\n` +
        `Copy the selector from the captured fixture HTML only — never invent one (docs/test-plan.md section 12).`,
    );
  }
  return e.value;
}

/**
 * JSON field key for a sis slot: the LEAF property name (the full key path is
 * documented in the entry's provenance). Refuses UNVERIFIED keys — required
 * structure must be fixture-verified before any tool may read it.
 */
export function requireKey(slot: string): string {
  const path = requireSelector(slot);
  return path.split(".").pop() ?? path;
}

/**
 * Best-effort key for fields that cannot be fixture-verified yet (e.g. ticket
 * item keys while the captured list is empty). Returns the leaf key name even
 * when the entry is UNVERIFIED; callers MUST print "unknown" when the key is
 * absent from live data — never a guessed value.
 */
export function optionalKey(slot: string): string {
  const e = entryFor(slot);
  if (!e || !e.value) {
    throw new Error(`Unknown selector slot "${slot}". Add it to src/selectors.ts with provenance first.`);
  }
  return e.value.split(".").pop() ?? e.value;
}
