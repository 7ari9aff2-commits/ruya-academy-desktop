// Ruya Academy dashboard (built-in extension).
//
// The desktop app is layered: this dashboard is the student's home
// (courses, progress, lessons, exams, certificates, schedule, course
// files, orders, notifications, support, profile/settings — same platform
// APIs as the web), and the editor is a separate section opened on demand.
// Lesson player: the web sends frame-ancestors 'none', so lessons open as
// a deep link to /learn/<slug>?lesson=<lesson> in the system browser
// instead of a broken iframe webview. Course files are the student's real
// code-lab files (/api/code-lab); opening one puts it in the editor
// section as a document. Certificates/schedule are derived exactly like
// the web dashboard (completed published lessons; mastery review dates) —
// no certificate is shown as issued while issuance is not connected.
// Sign-in: email/password directly against Supabase Auth, or Google via
// the system browser with a ruya://auth deep-link session handoff
// (honestly disabled until Google OAuth is configured on the platform).
"use strict";
const vscode = require("vscode");
const https = require("https");
const crypto = require("crypto");

let contextRef = null;
let viewRef = null;
let panelRef = null;
let configCache = null;
let pendingState = null;
let codeLabFilesById = new Map();
let mode = "dashboard"; // "dashboard" (main interface) | "editor" (one section)
let statusItem = null;
let suppressPanelDispose = false;

function platformUrl() {
  return vscode.workspace
    .getConfiguration("ruya")
    .get("platformUrl", "https://ruya-academy.vercel.app")
    .replace(/\/$/, "");
}

function httpsJson(method, url, body, headers = {}, redirects = 5) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const req = https.request(
      url,
      {
        method,
        headers: {
          "User-Agent": "ruya-dashboard",
          ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          return resolve(httpsJson("GET", res.headers.location, null, headers, redirects - 1));
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { /* keep null */ }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function platformConfig() {
  if (configCache) return configCache;
  const { status, json } = await httpsJson("GET", `${platformUrl()}/api/desktop/config`);
  if (status !== 200 || !json?.supabaseUrl) throw new Error("تعذر الاتصال بالمنصة.");
  configCache = json;
  return json;
}

async function storeSession(session) {
  await contextRef.secrets.store("ruya.accessToken", session.access_token);
  await contextRef.secrets.store("ruya.refreshToken", session.refresh_token);
  const expiresAt = session.expires_at
    ? session.expires_at * 1000
    : Date.now() + (session.expires_in || 3600) * 1000;
  await contextRef.globalState.update("ruya.expiresAt", expiresAt);
}

async function clearSession() {
  await contextRef.secrets.delete("ruya.accessToken");
  await contextRef.secrets.delete("ruya.refreshToken");
  await contextRef.globalState.update("ruya.expiresAt", undefined);
}

async function accessToken() {
  let token = await contextRef.secrets.get("ruya.accessToken");
  if (!token) return null;
  const expiresAt = contextRef.globalState.get("ruya.expiresAt", 0);
  if (Date.now() < expiresAt - 60_000) return token;
  const refresh = await contextRef.secrets.get("ruya.refreshToken");
  if (!refresh) return token;
  try {
    const config = await platformConfig();
    const { status, json } = await httpsJson(
      "POST",
      `${config.supabaseUrl}/auth/v1/token?grant_type=refresh_token`,
      { refresh_token: refresh },
      { apikey: config.supabaseAnonKey },
    );
    if (status === 200 && json?.access_token) {
      await storeSession(json);
      return json.access_token;
    }
  } catch { /* fall through with old token */ }
  return token;
}

async function api(path, options = {}) {
  const token = await accessToken();
  if (!token) return { status: 401, json: null };
  return httpsJson(options.method || "GET", `${platformUrl()}${path}`, options.body, {
    Authorization: `Bearer ${token}`,
  });
}

// Onboarding state lives in Supabase user_metadata (same source the web
// reads in components/auth/profile.ts), not in /api/dashboard.
async function userMetadata() {
  const token = await accessToken();
  if (!token) return null;
  const config = await platformConfig();
  const { status, json } = await httpsJson("GET", `${config.supabaseUrl}/auth/v1/user`, null, {
    apikey: config.supabaseAnonKey,
    Authorization: `Bearer ${token}`,
  });
  if (status !== 200) return null;
  return json?.user_metadata || {};
}

async function signInEmail(emailInput, passwordInput) {
  const email = emailInput || await vscode.window.showInputBox({
    prompt: "البريد الإلكتروني",
    ignoreFocusOut: true,
  });
  if (!email) return;
  const password = passwordInput || await vscode.window.showInputBox({
    prompt: "كلمة المرور",
    password: true,
    ignoreFocusOut: true,
  });
  if (!password) return;
  try {
    const config = await platformConfig();
    const { status, json } = await httpsJson(
      "POST",
      `${config.supabaseUrl}/auth/v1/token?grant_type=password`,
      { email: email.trim(), password },
      { apikey: config.supabaseAnonKey },
    );
    if (status !== 200 || !json?.access_token) {
      vscode.window.showErrorMessage("تعذر تسجيل الدخول. تحقق من البريد وكلمة المرور.");
      return;
    }
    await storeSession(json);
    vscode.window.showInformationMessage("تم تسجيل الدخول إلى رؤيا أكاديمي.");
    await refreshDashboard();
  } catch (err) {
    vscode.window.showErrorMessage(`تعذر تسجيل الدخول: ${err.message}`);
  }
}

async function signInBrowser() {
  // Google (and web email) via system browser + ruya:// deep-link handoff.
  try {
    const config = await platformConfig();
    if (config.googleEnabled === false) {
      const choice = await vscode.window.showInformationMessage(
        "الدخول باستخدام Google غير مفعّل بعد. تابع بالبريد الإلكتروني أو افتح صفحة الدخول في المتصفح.",
        "البريد الإلكتروني",
        "فتح المتصفح",
      );
      if (choice === "البريد الإلكتروني") return signInEmail();
      if (choice !== "فتح المتصفح") return;
    }
    pendingState = crypto.randomBytes(16).toString("hex");
    const url = `${platformUrl()}/desktop/auth?state=${pendingState}`;
    await vscode.env.openExternal(vscode.Uri.parse(url));
  } catch (err) {
    vscode.window.showErrorMessage(`تعذر بدء تسجيل الدخول: ${err.message}`);
  }
}

async function handleUri(uri) {
  if (uri.path !== "/auth" && uri.authority !== "auth") return;
  const params = new URLSearchParams(uri.query);
  const state = params.get("state");
  if (!pendingState || state !== pendingState) {
    vscode.window.showErrorMessage("رابط تسجيل دخول غير صالح أو منتهٍ. حاول مرة أخرى.");
    return;
  }
  pendingState = null;
  const access = params.get("access_token");
  const refresh = params.get("refresh_token");
  if (!access || !refresh) return;
  await storeSession({ access_token: access, refresh_token: refresh, expires_in: 3600 });
  vscode.window.showInformationMessage("تم تسجيل الدخول إلى رؤيا أكاديمي.");
  await vscode.commands.executeCommand("ruya.openDashboard");
  await refreshDashboard();
}

function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleDateString("ar", { year: "numeric", month: "short", day: "numeric" });
}

const STATUS_AR = {
  active: "نشط", expired: "منتهٍ", pending: "قيد الانتظار", paid: "مدفوع",
  open: "مفتوحة", closed: "مغلقة", cancelled: "ملغي", refunded: "مسترجع",
};
const statusAr = (value) => STATUS_AR[value] || value || "";

let currentScreen = "home";
let courseTab = "lessons";
let settingsTab = "profile";
let navCollapsed = false;
let selectedCourseId = null;
let lastState = null;
const SCREENS = [
  ["home", "الرئيسية"], ["courses", "مقرراتي"], ["schedule", "الجدول"],
  ["exams", "الاختبارات"], ["certs", "الشهادات"], ["orders", "الطلبات"],
  ["notifications", "الإشعارات"], ["support", "الدعم"],
];
const SETTINGS_SCREEN = ["settings", "الإعدادات"];

function dashboardHtml(state) {
  const { signedIn, googleEnabled, data, error, exams, examsError, files, filesError, meta } = state;
  const screen = state.screen || currentScreen;
  const dd = data?.data || data || {};
  const badges = {
    notifications: (dd.notifications || []).filter((n) => !n.read_at).length,
    support: (dd.tickets || []).filter((t) => t.status === "open" || t.status === "answered").length,
  };
  const navBtn = ([id, label]) => `<button data-action="nav" data-screen="${id}" class="${screen === id ? "active" : ""}">${label}${badges[id] ? ` <span class="badge">${badges[id]}</span>` : ""}</button>`;
  const profileName = dd.profile?.full_name || meta?.full_name || dd.user?.email || "طالب رؤيا أكاديمي";
  const nav = signedIn && data ? `
    <button data-action="toggleNav" class="secondary mini">${navCollapsed ? "إظهار القائمة" : "طي القائمة"}</button>
    ${navCollapsed ? "" : `<nav>${SCREENS.map(navBtn).join("")}<button data-action="editor">المحرر</button></nav>`}
    <div class="card profileCard">
      <div class="title">${esc(profileName)}</div>
      <div class="muted" dir="ltr">${esc(dd.user?.email || "")}</div>
      <button data-action="nav" data-screen="settings" class="secondary">الإعدادات</button>
      <button data-action="theme" class="secondary">المظهر</button>
    </div>` : "";
  let body = "";
  if (!signedIn) {
    body = `<div class="loginCard">
      <label>البريد الإلكتروني<input id="email" type="email" dir="ltr" autocomplete="username"></label>
      <label>كلمة المرور<input id="password" type="password" dir="ltr" autocomplete="current-password"></label>
      <button data-action="login">تسجيل الدخول</button>
      <button data-action="google" class="secondary" ${googleEnabled === false ? "disabled" : ""}>المتابعة باستخدام Google${googleEnabled === false ? " (غير مفعّل بعد)" : ""}</button>
    </div>`;
  } else if (error) {
    body = `<p class="error">${esc(error)}</p>
      <button data-action="refresh">إعادة المحاولة</button>
      <button data-action="signout" class="secondary">تسجيل الخروج</button>`;
  } else if (!data) {
    body = `<p class="muted">جارٍ التحميل…</p>`;
  } else {
    const d = data.data || data;
    const m = meta || {};
    const coursesById = new Map((d.courses || []).map((c) => [c.id, c]));
    const progressByCourse = new Map();
    for (const p of d.progress || []) {
      const entry = progressByCourse.get(p.course_id) || { done: 0 };
      if (p.completed_at) entry.done += 1;
      progressByCourse.set(p.course_id, entry);
    }
    const courseProgress = (courseId) => {
      const total = (d.lessonCounts || {})[courseId] || 0;
      const done = (progressByCourse.get(courseId) || {}).done || 0;
      return { total, done, pct: total ? Math.min(100, Math.round((done / total) * 100)) : 0 };
    };
    const activeEnrollments = (d.enrollments || []).filter((e) =>
      e.status === "active" && (!e.expires_at || new Date(e.expires_at) > new Date()));
    const onboarded = Boolean(m.onboarding_completed_at || m.onboarding_skipped_at) ||
      Boolean(d.profile?.university_id && d.profile?.level) ||
      Boolean(m.university && (m.level || m.level_label));
    const universityName = d.university?.name_ar || m.university || "";
    const levelLabel = d.profile?.level ? `المستوى ${d.profile.level}` : (m.level_label || "");
    const empty = (t) => `<p class="muted">${t}</p>`;

    if (screen === "home") {
      const last = [...(d.progress || [])].sort((a, b) =>
        String(b.updated_at || "").localeCompare(String(a.updated_at || "")))[0];
      const lastLesson = last ? (d.lessons || []).find((l) => l.id === last.lesson_id) : null;
      const lastCourse = lastLesson ? coursesById.get(lastLesson.course_id)
        : (d.courses || []).find((c) => activeEnrollments.some((e) => e.course_id === c.id));
      const due = (d.mastery || []).filter((x) => x.next_review_at && new Date(x.next_review_at) <= new Date());
      const examDate = m.exam_date ? new Date(m.exam_date) : null;
      const examDays = examDate ? Math.ceil((examDate - new Date()) / 86400000) : null;
      body = `
        <div class="card">
          <div class="title">أكمل من حيث توقفت</div>
          ${lastCourse ? `<div class="muted">${esc(lastCourse.title_ar)}${lastLesson ? ` · ${esc(lastLesson.title_ar)}` : ""}</div>
          <button data-action="openLesson" data-slug="${esc(lastCourse.slug || "")}" data-lesson="${esc(lastLesson?.slug || "")}">متابعة</button>`
          : `<div class="muted">لا مقررات بعد.</div>`}
        </div>
        <div class="card">
          <div class="title">اليوم</div>
          <div class="muted">مراجعات مستحقة: ${due.length}</div>
          <button data-action="nav" data-screen="schedule" class="secondary">الجدول</button>
        </div>
        <div class="card">
          <div class="title">أقرب اختبار</div>
          <div class="muted">${examDate ? `${esc(fmtDate(m.exam_date))}${examDays !== null && examDays >= 0 ? ` · بعد ${examDays} يوم` : ""}` : "غير محدد"}</div>
          <button data-action="nav" data-screen="exams" class="secondary">الاختبارات</button>
        </div>
        `;
    } else if (screen === "courses") {
      body = (d.enrollments || []).map((e) => {
        const course = coursesById.get(e.course_id);
        const { total, done, pct } = courseProgress(e.course_id);
        return `<div class="card">
          <div class="title">${esc(course?.title_ar || "مادة")}</div>
          <div class="muted">${esc(course?.code || "")} · ${esc(statusAr(e.status))}${e.expires_at ? ` · ينتهي ${esc(fmtDate(e.expires_at))}` : ""}</div>
          <div class="bar"><span style="width:${pct}%"></span></div>
          <div class="muted">${done} من ${total} درسًا (${pct}٪)</div>
          <button data-action="courseDetail" data-id="${esc(e.course_id)}" class="secondary">فتح المقرر</button>
        </div>`;
      }).join("") + '<button data-action="nav" data-screen="lessons" class="secondary">الدروس والملفات</button>' || empty("لا مقررات بعد.");
    } else if (screen === "lessons") {
      const lessonRows = (d.lessons || []).slice(0, 30).map((l) => {
        const course = coursesById.get(l.course_id);
        const done = (d.progress || []).some((p) => p.lesson_id === l.id && p.completed_at);
        return `<div class="row"><span>${esc(l.title_ar)}${course ? ` <span class="muted">· ${esc(course.code || course.title_ar)}</span>` : ""}${done ? ' <span class="muted">· مكتمل</span>' : ""}</span>
          <button data-action="openLesson" data-slug="${esc(course?.slug || "")}" data-lesson="${esc(l.slug || "")}" class="mini">تشغيل</button></div>`;
      }).join("");
      const fileRows = filesError ? empty("تعذر جلب الملفات.")
        : files?.length ? files.slice(0, 20).map((f) => `<div class="row">
            <span dir="ltr">${esc(f.name)}</span>
            <button data-action="openFile" data-id="${esc(f.id)}" class="mini">فتح في المحرر</button></div>`).join("")
        : empty("لا ملفات بعد.");
      body = `${lessonRows || empty("لا دروس بعد.")}<h2>ملفات الدروس</h2>${fileRows}`;
    } else if (screen === "exams") {
      const examRows = examsError ? empty("تعذر جلب الامتحانات.")
        : exams?.length ? exams.slice(0, 20).map((e) => `<div class="card">
            <div class="title">${esc(e.titleAr || "امتحان سابق")}</div>
            <div class="muted">${esc([e.examYear, e.examType].filter(Boolean).join(" · "))}${e.questionsCount ? ` · ${esc(e.questionsCount)} سؤالًا` : ""}${e.durationMinutes ? ` · ${esc(e.durationMinutes)} دقيقة` : ""}</div>
            <div class="muted">${e.bestScorePercent === null || e.bestScorePercent === undefined ? "لا محاولة بعد" : `أفضل نتيجة: ${esc(Math.round(Number(e.bestScorePercent)))}٪`}</div>
          </div>`).join("")
        : empty(state.examsEmpty || "لا امتحانات منشورة بعد.");
      const attemptRows = (d.attempts || []).slice(0, 10).map((a) => {
        const quiz = (d.quizzes || []).find((q) => q.id === a.quiz_id);
        return `<div class="row"><span>${esc(quiz?.title_ar || "محاولة")}</span><span class="muted">${a.submitted_at ? `${esc(Math.round(Number(a.score ?? 0)))}٪ · ${a.passed ? "ناجح" : "لم يجتز"}` : "قيد الحل"}</span></div>`;
      }).join("");
      body = `${examRows}${attemptRows ? `<h2>محاولاتي</h2>${attemptRows}` : ""}
        <button data-action="openExams" class="secondary">محاكاة اختبار</button>`;
    } else if (screen === "certs") {
      const completed = activeEnrollments.filter((e) => {
        const p = courseProgress(e.course_id);
        return p.total > 0 && p.done >= p.total;
      });
      body = completed.length ? completed.map((e) => {
        const course = coursesById.get(e.course_id);
        return course ? `<div class="card"><div class="title">${esc(course.title_ar)}</div>
          <div class="muted">مؤهل للإصدار · الإصدار غير متصل بعد</div></div>` : "";
      }).join("") : empty("لا شهادات بعد.");
    } else if (screen === "schedule") {
      const reviewDue = (d.mastery || []).filter((x) => x.next_review_at)
        .sort((a, b) => String(a.next_review_at).localeCompare(String(b.next_review_at)));
      const weak = [...(d.mastery || [])].sort((a, b) => (a.mastery_score ?? 0) - (b.mastery_score ?? 0)).slice(0, 5);
      body = `
        ${reviewDue.length ? reviewDue.slice(0, 10).map((x) =>
          `<div class="row"><span>مراجعة ${esc(x.topic)}</span><span class="muted">${esc(fmtDate(x.next_review_at))}${new Date(x.next_review_at) <= new Date() ? " · مستحقة" : ""}</span></div>`).join("")
          : empty("لا مراجعات مجدولة بعد.")}
        <div class="row"><span>الهدف</span><span class="muted">${esc(m.goal ? statusAr(m.goal) : "غير محدد")}</span></div>
        <div class="row"><span>موعد الاختبار</span><span class="muted">${m.exam_date ? esc(fmtDate(m.exam_date)) : "غير مدخل"}</span></div>
        <div class="row"><span>أضعف الموضوعات</span><span class="muted">${weak.length ? esc(weak.map((x) => x.topic).join("، ")) : "لا قياس بعد"}</span></div>
        <button data-action="onboarding" class="secondary">تحديث الهدف والموعد</button>`;
    } else if (screen === "orders") {
      body = (d.orders || []).map((o) =>
        `<div class="row"><span>${esc(coursesById.get(o.course_id)?.title_ar || "طلب")}</span><span class="muted">${esc(o.total_sar)} ر.س · ${esc(statusAr(o.status))}</span></div>`).join("")
        || empty("لا طلبات بعد.");
    } else if (screen === "notifications") {
      body = (d.notifications || []).map((n) =>
        `<div class="row"><span>${esc(n.title_ar)}</span>${n.read_at ? "" : '<span class="muted">جديد</span>'}</div>`).join("")
        || empty("لا إشعارات بعد.");
    } else if (screen === "support") {
      body = `${(d.tickets || []).map((t) =>
        `<div class="row"><span>${esc(t.subject)}</span><span class="muted">${esc(statusAr(t.status))}</span></div>`).join("")
        || empty("لا تذاكر بعد.")}
        <button data-action="newTicket" class="secondary">تذكرة جديدة</button>`;
    } else if (screen === "course") {
      const course = coursesById.get(selectedCourseId) || (d.courses || [])[0];
      const tabs = [["lessons", "الدروس"], ["exams", "الاختبارات"], ["files", "الملفات"], ["grades", "الدرجات"]];
      const tabNav = `<nav>${tabs.map(([id, label]) =>
        `<button data-action="courseTab" data-screen="${id}" class="${courseTab === id ? "active" : ""}">${label}</button>`).join("")}</nav>`;
      let tabBody = "";
      if (!course) tabBody = empty("لا مقرر محدد.");
      else if (courseTab === "lessons") {
        tabBody = (d.lessons || []).filter((l) => l.course_id === course.id).map((l) => {
          const done = (d.progress || []).some((p) => p.lesson_id === l.id && p.completed_at);
          return `<div class="row"><span>${esc(l.title_ar)}${done ? ' <span class="muted">· مكتمل</span>' : ""}</span>
            <button data-action="openLesson" data-slug="${esc(course.slug || "")}" data-lesson="${esc(l.slug || "")}" class="mini">تشغيل</button></div>`;
        }).join("") || empty("لا دروس بعد.");
      } else if (courseTab === "exams") {
        tabBody = (d.attempts || []).map((a) => {
          const quiz = (d.quizzes || []).find((q) => q.id === a.quiz_id);
          return `<div class="row"><span>${esc(quiz?.title_ar || "محاولة")}</span><span class="muted">${a.submitted_at ? `${esc(Math.round(Number(a.score ?? 0)))}٪` : "قيد الحل"}</span></div>`;
        }).join("") || empty("لا محاولات بعد.");
      } else if (courseTab === "files") {
        tabBody = filesError ? empty("تعذر جلب الملفات.")
          : files?.length ? files.map((file) => `<div class="row"><span dir="ltr">${esc(file.name)}</span>
              <button data-action="openFile" data-id="${esc(file.id)}" class="mini">فتح في المحرر</button></div>`).join("")
          : empty("لا ملفات بعد.");
      } else {
        const p = courseProgress(course.id);
        tabBody = `<div class="row"><span>الدروس المكتملة</span><span class="muted">${p.done} من ${p.total}</span></div>
          <div class="row"><span>التقدم</span><span class="muted">${p.pct}٪</span></div>`;
      }
      body = `<button data-action="nav" data-screen="courses" class="secondary mini">مقرراتي</button>
        <h2>${esc(course?.title_ar || "المقرر")}</h2>${tabNav}${tabBody}`;
    } else if (screen === "settings") {
      const tabs = [["profile", "الملف الشخصي"], ["security", "الأمان"], ["notifications", "الإشعارات"], ["language", "اللغة"]];
      const tabNav = `<nav class="settingsNav">${tabs.map(([id, label]) =>
        `<button data-action="settingsTab" data-screen="${id}" class="${settingsTab === id ? "active" : ""}">${label}</button>`).join("")}</nav>`;
      let tabBody = "";
      if (settingsTab === "profile") {
        tabBody = `
        <div class="card">
          <div class="title">${esc(d.profile?.full_name || m.full_name || d.user?.email || "طالب رؤيا أكاديمي")}</div>
          <div class="muted" dir="ltr">${esc(d.user?.email || "")}</div>
          <div class="muted">${esc([universityName, levelLabel].filter(Boolean).join(" · ") || "الجامعة والمستوى غير مسجلين")}</div>
          <div class="muted">إعداد الحساب: ${onboarded ? "مكتمل" : "غير مكتمل"}</div>
        </div>
        <button data-action="onboarding" class="secondary">${onboarded ? "تعديل الجامعة والمواد" : "إكمال إعداد الحساب"}</button>`;
      } else if (settingsTab === "security") {
        tabBody = `<div class="row"><span>البريد</span><span class="muted" dir="ltr">${esc(d.user?.email || "")}</span></div>
        <button data-action="settings" class="secondary">إعدادات الحساب على الموقع</button>
        <button data-action="signout" class="secondary">تسجيل الخروج</button>`;
      } else if (settingsTab === "notifications") {
        tabBody = `<button data-action="settings" class="secondary">تفضيلات الإشعارات على الموقع</button>`;
      } else {
        tabBody = `<div class="row"><span>لغة الواجهة</span><span class="muted">العربية</span></div>
        <button data-action="theme" class="secondary">المظهر</button>`;
      }
      body = `${tabNav}${tabBody}
        <button data-action="refresh" class="secondary">تحديث</button>`;
      if (false) body = `
        <div class="card">
          <div class="title">${esc(d.profile?.full_name || m.full_name || d.user?.email || "طالب رؤيا أكاديمي")}</div>
          <div class="muted" dir="ltr">${esc(d.user?.email || "")}</div>
          <div class="muted">${esc([universityName, levelLabel].filter(Boolean).join(" · ") || "الجامعة والمستوى غير مسجلين")}</div>
          <div class="muted">إعداد الحساب: ${onboarded ? "مكتمل" : "غير مكتمل"}</div>
        </div>
        <button data-action="onboarding" class="secondary">${onboarded ? "تعديل الجامعة والمواد" : "إكمال إعداد الحساب"}</button>
        <button data-action="settings" class="secondary">إعدادات الحساب على الموقع</button>
        <button data-action="refresh" class="secondary">تحديث</button>
        <button data-action="signout" class="secondary">تسجيل الخروج</button>`;
    }
  }
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  body{font-family:system-ui,sans-serif;margin:0;padding:28px;color:var(--vscode-foreground);background:var(--vscode-editor-background)} .layout{display:grid;grid-template-columns:240px minmax(0,1fr);gap:28px;max-width:1200px;margin:0 auto} aside{position:sticky;top:28px;align-self:start} main{min-width:0} main .card{padding:20px} .loginCard{max-width:400px;margin:8vh auto;border:1px solid var(--vscode-panel-border);border-radius:18px;padding:28px} .loginCard label{display:block;font-size:13px;margin:14px 0} .loginCard input{display:block;width:100%;box-sizing:border-box;margin-top:6px;padding:11px;border-radius:10px;border:1px solid var(--vscode-input-border);background:var(--vscode-input-background);color:var(--vscode-input-foreground)} @media(max-width:760px){.layout{grid-template-columns:1fr}aside{position:static}}
  h1{font-size:16px;margin:0 0 10px} h2{font-size:13px;margin:16px 0 8px;color:var(--vscode-descriptionForeground)}
  nav{display:flex;flex-direction:column;gap:6px;margin-bottom:14px} nav button{text-align:right}
  nav button{width:auto;margin:0;padding:5px 11px;font-size:12px;background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
  nav button.active{background:#0b3d2e;color:#fff}
  .muted{color:var(--vscode-descriptionForeground);font-size:12px;line-height:1.7}
  .error{color:var(--vscode-errorForeground);line-height:1.7}
  button{display:block;width:100%;margin:8px 0;padding:9px 12px;border:0;border-radius:999px;background:#0b3d2e;color:#fff;font-weight:700;cursor:pointer}
  button.secondary{background:var(--vscode-button-secondaryBackground);color:var(--vscode-button-secondaryForeground)}
  button.mini{display:inline-block;width:auto;margin:0;padding:4px 10px;font-size:11px;flex:none}
  button:disabled{opacity:.5;cursor:default}
  .card{border:1px solid var(--vscode-panel-border);border-radius:14px;padding:12px;margin:8px 0}
  .title{font-weight:800;margin-bottom:4px}
  .bar{height:6px;border-radius:999px;background:var(--vscode-panel-border);margin:8px 0;overflow:hidden}
  .bar span{display:block;height:100%;background:#22c55e}
  .badge{background:#22c55e;color:#06231b;border-radius:999px;padding:0 7px;font-size:11px;font-weight:800}
  .profileCard{margin-top:14px}
  .row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid var(--vscode-panel-border);font-size:12px}
</style></head>
<body>
<div class="layout">
<aside><h1>رؤيا أكاديمي</h1>${nav}</aside>
<main>${body}</main>
</div>
<script>
  const vscode = acquireVsCodeApi();
  document.addEventListener('click', (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button || button.disabled) return;
    vscode.postMessage({
      action: button.dataset.action,
      slug: button.dataset.slug || null,
      lesson: button.dataset.lesson || null,
      id: button.dataset.id || null,
      screen: button.dataset.screen || null,
      email: document.getElementById('email')?.value || null,
      password: document.getElementById('password')?.value || null,
    });
  });
</script>
</body></html>`;
}

function launcherHtml() {
  return `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
  <style>body{font-family:system-ui,sans-serif;padding:14px;color:var(--vscode-foreground)}button{width:100%;padding:10px;border:0;border-radius:999px;background:#0b3d2e;color:#fff;font-weight:700;cursor:pointer}</style></head>
  <body><button id="open">فتح لوحة الطالب</button>
  <script>const vscode=acquireVsCodeApi();document.getElementById('open').onclick=()=>vscode.postMessage({action:'openDashboard'});</script></body></html>`;
}
async function render(state) {
  lastState = state;
  if (panelRef) panelRef.webview.html = dashboardHtml({ ...state, screen: currentScreen });
  if (viewRef) viewRef.webview.html = launcherHtml();
}
async function setChrome(dashboardMode) {
  const cfg = vscode.workspace.getConfiguration();
  const target = vscode.ConfigurationTarget.Global;
  const updates = dashboardMode ? [
    ["workbench.activityBar.location", "hidden"],
    ["window.menuBarVisibility", "hidden"],
    ["workbench.statusBar.visible", false],
    ["workbench.layoutControl.enabled", false],
    ["window.commandCenter", false],
  ] : [
    ["workbench.activityBar.location", undefined],
    ["window.menuBarVisibility", undefined],
    ["workbench.statusBar.visible", undefined],
    ["workbench.layoutControl.enabled", undefined],
    ["window.commandCenter", undefined],
  ];
  for (const [key, value] of updates) {
    try { await cfg.update(key, value, target); } catch { /* older key */ }
  }
  const cmds = dashboardMode
    ? ["workbench.action.closeSidebar", "workbench.action.closePanel", "workbench.action.closeAuxiliaryBar"]
    : ["workbench.view.explorer"];
  for (const c of cmds) { try { await vscode.commands.executeCommand(c); } catch { /* optional */ } }
}
async function enterDashboardMode() {
  mode = "dashboard";
  if (statusItem) statusItem.hide();
  openDashboardPanel();
  await setChrome(true);
  if (panelRef) panelRef.reveal(vscode.ViewColumn.One);
}
async function enterEditorMode() {
  mode = "editor";
  await setChrome(false);
  if (statusItem) statusItem.show();
  try { await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup"); } catch { /* no editor yet */ }
}
function openDashboardPanel() {
  if (panelRef) { panelRef.reveal(vscode.ViewColumn.One); return panelRef; }
  panelRef = vscode.window.createWebviewPanel(
    "ruya.dashboardPanel", "رؤيا أكاديمي", vscode.ViewColumn.One,
    { enableScripts: true, retainContextWhenHidden: true },
  );
  panelRef.webview.onDidReceiveMessage(onMessage);
  panelRef.onDidDispose(() => { panelRef = null; if (!suppressPanelDispose && mode === "dashboard") enterEditorMode(); });
  if (lastState) render(lastState); else refreshDashboard();
  return panelRef;
}
async function closeWelcomeTabs() {
  try {
    const welcome = [];
    for (const group of vscode.window.tabGroups.all)
      for (const tab of group.tabs)
        if (tab.label === "Welcome" || String(tab.input?.viewType || "").includes("welcome")) welcome.push(tab);
    if (welcome.length) await vscode.window.tabGroups.close(welcome);
  } catch { /* dashboard still opens */ }
}

async function refreshDashboard() {
  const token = await accessToken();
  let googleEnabled = null;
  try { googleEnabled = (await platformConfig()).googleEnabled; } catch { /* honest unknown */ }
  if (!token) return render({ signedIn: false, googleEnabled });
  await render({ signedIn: true, googleEnabled, data: null });
  try {
    const [dashboard, examsRes, filesRes, meta] = await Promise.all([
      api("/api/dashboard"),
      api("/api/exams").catch(() => ({ status: 0, json: null })),
      api("/api/code-lab").catch(() => ({ status: 0, json: null })),
      userMetadata().catch(() => null),
    ]);
    if (dashboard.status === 401) {
      await clearSession();
      return render({ signedIn: false, googleEnabled });
    }
    if (dashboard.status !== 200) throw new Error(`تعذر تحميل اللوحة (${dashboard.status}).`);
    const examsJson = examsRes.json?.data || examsRes.json;
    const filesJson = filesRes.json?.data || filesRes.json;
    const files = filesRes.status === 200 && Array.isArray(filesJson?.files) ? filesJson.files : null;
    codeLabFilesById = new Map((files || []).map((f) => [String(f.id), f]));
    await render({
      signedIn: true,
      googleEnabled,
      data: dashboard.json,
      exams: examsRes.status === 200 && Array.isArray(examsJson?.exams) ? examsJson.exams : null,
      examsError: examsRes.status !== 200,
      examsEmpty: examsJson?.emptyStateAr || null,
      files,
      filesError: filesRes.status !== 200,
      meta,
    });
  } catch (err) {
    await render({ signedIn: true, googleEnabled, error: err.message });
  }
}

async function newTicket() {
  const subject = await vscode.window.showInputBox({ prompt: "عنوان تذكرة الدعم", ignoreFocusOut: true });
  if (!subject) return;
  const body = await vscode.window.showInputBox({ prompt: "وصف المشكلة", ignoreFocusOut: true });
  if (!body) return;
  const { status } = await api("/api/support/tickets", {
    method: "POST",
    body: { subject, body, category: "other", priority: "normal" },
  });
  if (status === 200 || status === 201) {
    vscode.window.showInformationMessage("تم إرسال تذكرة الدعم.");
    await refreshDashboard();
  } else {
    vscode.window.showErrorMessage("تعذر إرسال التذكرة. تحقق من العنوان والوصف.");
  }
}

const EDITOR_LANGUAGES = {
  cpp: "cpp", c: "c", java: "java", python: "python", sql: "sql",
  html: "html", css: "css", javascript: "javascript",
  typescript: "typescript", json: "json", markdown: "markdown",
  pseudocode: "plaintext",
};

async function openCourseFile(id) {
  const file = codeLabFilesById.get(String(id));
  if (!file) {
    vscode.window.showErrorMessage("تعذر العثور على الملف. حدّث اللوحة ثم حاول مرة أخرى.");
    return;
  }
  const document = await vscode.workspace.openTextDocument({
    content: typeof file.content === "string" ? file.content : "",
    language: EDITOR_LANGUAGES[file.language] || "plaintext",
  });
  await enterEditorMode();
  await vscode.window.showTextDocument(document, { preview: false });
  vscode.window.showInformationMessage(
    `فُتح «${file.name}» في قسم المحرر. هذه نسخة للعمل عليها هنا؛ الحفظ على المنصة يتم من مختبر الشيفرة على الموقع.`,
  );
}

function openExternal(path) {
  return vscode.env.openExternal(vscode.Uri.parse(`${platformUrl()}${path}`));
}

async function onMessage(message) {
  switch (message.action) {
    case "nav":
      if (message.screen) { currentScreen = message.screen; if (lastState) await render(lastState); }
      return undefined;
    case "toggleNav":
      navCollapsed = !navCollapsed;
      if (lastState) await render(lastState);
      return undefined;
    case "theme":
      return vscode.commands.executeCommand("workbench.action.selectTheme");
    case "courseDetail":
      selectedCourseId = message.id;
      currentScreen = "course";
      courseTab = "lessons";
      if (lastState) await render(lastState);
      return undefined;
    case "courseTab":
      if (message.screen) { courseTab = message.screen; if (lastState) await render(lastState); }
      return undefined;
    case "settingsTab":
      if (message.screen) { settingsTab = message.screen; if (lastState) await render(lastState); }
      return undefined;
    case "openDashboard": await enterDashboardMode(); return refreshDashboard();
    case "login": return signInEmail(message.email, message.password);
    case "google": return signInBrowser();
    case "email": return signInEmail();
    case "signout":
      await clearSession();
      return refreshDashboard();
    case "refresh": return refreshDashboard();
    case "editor": return vscode.commands.executeCommand("ruya.openEditor");
    case "newTicket": return newTicket();
    case "settings": return openExternal("/dashboard");
    case "onboarding": return openExternal("/onboarding?edit=1&next=%2Fdashboard");
    case "openExams": return openExternal("/exams");
    case "openCourse":
      if (message.slug) return openExternal(`/learn/${encodeURIComponent(message.slug)}`);
      return undefined;
    case "openLesson":
      if (message.slug) {
        const lesson = message.lesson ? `?lesson=${encodeURIComponent(message.lesson)}` : "";
        return openExternal(`/learn/${encodeURIComponent(message.slug)}${lesson}`);
      }
      return undefined;
    case "openFile": return openCourseFile(message.id);
    default: return undefined;
  }
}

function activate(context) {
  contextRef = context;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider("ruya.dashboard", {
      resolveWebviewView(view) {
        viewRef = view;
        view.webview.options = { enableScripts: true };
        view.webview.html = launcherHtml();
        view.webview.onDidReceiveMessage(onMessage);
        enterDashboardMode();
      },
    }),
    vscode.window.registerUriHandler({ handleUri }),
    vscode.commands.registerCommand("ruya.openDashboard", async () => {
      await enterDashboardMode();
      await refreshDashboard();
    }),
    vscode.commands.registerCommand("ruya.openEditor", enterEditorMode),
    vscode.commands.registerCommand("ruya.openExams", () => openExternal("/exams")),
    vscode.commands.registerCommand("ruya.signIn", signInEmail),
    vscode.commands.registerCommand("ruya.signInGoogle", signInBrowser),
    vscode.commands.registerCommand("ruya.signOut", async () => {
      await clearSession();
      await refreshDashboard();
    }),
    vscode.commands.registerCommand("ruya.refreshDashboard", refreshDashboard),
  );
  statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 10000);
  statusItem.text = "$(home) لوحة الطالب";
  statusItem.tooltip = "العودة إلى لوحة رؤيا أكاديمي";
  statusItem.command = "ruya.openDashboard";
  context.subscriptions.push(statusItem);
  // Main interface: Ruya dashboard, VS Code chrome hidden. The editor is
  // one section entered from the dashboard (المحرر) with full VS Code UI
  // and a status-bar button back to the dashboard.
  setTimeout(async () => {
    await closeWelcomeTabs();
    await enterDashboardMode();
    await refreshDashboard();
  }, 800);
}

function deactivate() {}

module.exports = { activate, deactivate, _test: { dashboardHtml } };
