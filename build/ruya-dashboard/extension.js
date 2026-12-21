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
let configCache = null;
let pendingState = null;
let codeLabFilesById = new Map();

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

async function signInEmail() {
  const email = await vscode.window.showInputBox({
    prompt: "البريد الإلكتروني",
    ignoreFocusOut: true,
  });
  if (!email) return;
  const password = await vscode.window.showInputBox({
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

function dashboardHtml(state) {
  const { signedIn, googleEnabled, data, error, exams, examsError, files, filesError, meta } = state;
  let body = "";
  if (!signedIn) {
    body = `
      <p class="muted">سجّل الدخول للوصول إلى موادك وتقدمك ودروسك.</p>
      <button data-action="google" ${googleEnabled === false ? "disabled" : ""}>
        المتابعة باستخدام Google${googleEnabled === false ? " (غير مفعّل بعد)" : ""}
      </button>
      <button data-action="email">تسجيل الدخول بالبريد الإلكتروني</button>
      <button data-action="editor" class="secondary">فتح المحرر</button>`;
  } else if (error) {
    body = `<p class="error">${esc(error)}</p>
      <button data-action="refresh">إعادة المحاولة</button>
      <button data-action="signout" class="secondary">تسجيل الخروج</button>`;
  } else if (!data) {
    body = `<p class="muted">جارٍ تحميل لوحتك…</p>`;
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

    // --- profile / onboarding (same rules as web profile.ts) ---
    const onboarded = Boolean(m.onboarding_completed_at || m.onboarding_skipped_at) ||
      Boolean(d.profile?.university_id && d.profile?.level) ||
      Boolean(m.university && (m.level || m.level_label));
    const onboardingLabel = m.onboarding_completed_at
      ? "اكتمل إعداد الحساب"
      : m.onboarding_skipped_at
        ? "تم تخطي إعداد الحساب — يمكنك إكماله في أي وقت"
        : onboarded
          ? "إعداد الحساب مكتمل (الجامعة والمستوى مسجلان)"
          : "إعداد الحساب غير مكتمل بعد";
    const universityName = d.university?.name_ar || m.university || "";
    const levelLabel = d.profile?.level ? `المستوى ${d.profile.level}` : (m.level_label || "");
    const profileCard = `
      <div class="card">
        <div class="title">${esc(d.profile?.full_name || m.full_name || d.user?.email || "طالب رؤيا أكاديمي")}</div>
        <div class="muted" dir="ltr">${esc(d.user?.email || "")}</div>
        <div class="muted">${esc([universityName, levelLabel].filter(Boolean).join(" · ") || "الجامعة والمستوى غير مسجلين بعد")}</div>
        <div class="muted">حالة الإعداد: ${esc(onboardingLabel)}</div>
        ${Array.isArray(m.subjects) && m.subjects.length ? `<div class="muted">موادك المختارة: ${esc(m.subjects.join("، "))}</div>` : ""}
        <button data-action="onboarding" class="secondary">${onboarded ? "تعديل الجامعة والمواد والهدف" : "إكمال إعداد الحساب"}</button>
      </div>`;

    const courseRows = (d.enrollments || []).map((e) => {
      const course = coursesById.get(e.course_id);
      const { total, done, pct } = courseProgress(e.course_id);
      return `<div class="card">
        <div class="title">${esc(course?.title_ar || "مادة")}</div>
        <div class="muted">${esc(course?.code || "")} · ${esc(statusAr(e.status))}${e.expires_at ? ` · ينتهي ${esc(fmtDate(e.expires_at))}` : ""}</div>
        <div class="bar"><span style="width:${pct}%"></span></div>
        <div class="muted">${done} من ${total} درسًا (${pct}٪)</div>
        <button data-action="openCourse" data-slug="${esc(course?.slug || "")}" class="secondary">فتح المادة ومشغل الدروس</button>
      </div>`;
    }).join("");

    // --- lessons: deep link into the web lesson player ---
    const lessonRows = (d.lessons || []).slice(0, 12).map((l) => {
      const course = coursesById.get(l.course_id);
      const done = (d.progress || []).some((p) => p.lesson_id === l.id && p.completed_at);
      return `<div class="row"><span>${esc(l.title_ar)}${course ? ` <span class="muted">· ${esc(course.code || course.title_ar)}</span>` : ""}${done ? ' <span class="muted">· مكتمل</span>' : ""}</span>
        <button data-action="openLesson" data-slug="${esc(course?.slug || "")}" data-lesson="${esc(l.slug || "")}" class="mini">تشغيل الدرس</button></div>`;
    }).join("");

    // --- exams (/api/exams: published past exams + best score) ---
    let examSection;
    if (examsError) {
      examSection = '<p class="muted">تعذر جلب الامتحانات الآن. حدّث اللوحة للمحاولة مرة أخرى.</p>';
    } else if (exams?.length) {
      examSection = exams.slice(0, 12).map((e) => `<div class="card">
          <div class="title">${esc(e.titleAr || "امتحان سابق")}</div>
          <div class="muted">${esc([e.examYear, e.examType].filter(Boolean).join(" · "))}${e.questionsCount ? ` · ${esc(e.questionsCount)} سؤالًا` : ""}${e.durationMinutes ? ` · ${esc(e.durationMinutes)} دقيقة` : ""}</div>
          <div class="muted">${e.bestScorePercent === null || e.bestScorePercent === undefined ? "لم تحاول هذا الامتحان بعد" : `أفضل نتيجة لك: ${esc(Math.round(Number(e.bestScorePercent)))}٪`}</div>
        </div>`).join("") +
        '<button data-action="openExams" class="secondary">بدء محاكاة اختبار على المنصة</button>';
    } else {
      examSection = `<p class="muted">${esc(state.examsEmpty || "لا توجد امتحانات سابقة منشورة بعد.")}</p>
        <button data-action="openExams" class="secondary">فتح محاكاة الاختبارات</button>`;
    }
    const attemptRows = (d.attempts || []).slice(0, 8).map((a) => {
      const quiz = (d.quizzes || []).find((q) => q.id === a.quiz_id);
      return `<div class="row"><span>${esc(quiz?.title_ar || "محاولة اختبار")}</span><span class="muted">${a.submitted_at ? `${esc(Math.round(Number(a.score ?? 0)))}٪ · ${a.passed ? "ناجح" : "لم يجتز"}` : "قيد الحل"}</span></div>`;
    }).join("");

    // --- certificates: eligibility only, issuance not connected (as web) ---
    const completedCourses = activeEnrollments.filter((e) => {
      const p = courseProgress(e.course_id);
      return p.total > 0 && p.done >= p.total;
    });
    const certSection = completedCourses.length
      ? completedCourses.map((e) => {
          const course = coursesById.get(e.course_id);
          return course ? `<div class="card"><div class="title">${esc(course.title_ar)}</div>
            <div class="muted">أكملت كل الدروس المنشورة في هذه المادة · مؤهل للإصدار</div></div>` : "";
        }).join("") +
        '<p class="muted">نظام إصدار الشهادات وتنزيلها غير متصل بعد؛ لن نعرض شهادة غير صادرة فعليًا.</p>'
      : '<p class="muted">لا شهادات بعد. عند إكمال كل دروس مادة منشورة ستظهر هنا حالة أهليتك للشهادة.</p>';

    // --- schedule: mastery review dates + goal/exam date from metadata ---
    const reviewDue = (d.mastery || [])
      .filter((x) => x.next_review_at)
      .sort((a, b) => String(a.next_review_at).localeCompare(String(b.next_review_at)));
    const weak = [...(d.mastery || [])]
      .sort((a, b) => (a.mastery_score ?? 0) - (b.mastery_score ?? 0)).slice(0, 5);
    const scheduleSection = `
      ${reviewDue.length
        ? reviewDue.slice(0, 8).map((x) => `<div class="row"><span>مراجعة ${esc(x.topic)}</span><span class="muted">${esc(fmtDate(x.next_review_at))}${new Date(x.next_review_at) <= new Date() ? " · مستحقة الآن" : ""}</span></div>`).join("")
        : '<p class="muted">لا مواعيد مراجعة مجدولة بعد؛ تُجدول بعد قياس إتقانك بالأسئلة.</p>'}
      <div class="row"><span>هدفك</span><span class="muted">${esc(m.goal ? statusAr(m.goal) : "لم يُحدد بعد")}</span></div>
      <div class="row"><span>موعد اختبارك</span><span class="muted">${m.exam_date ? esc(fmtDate(m.exam_date)) : "لم يُدخل بعد"}</span></div>
      <div class="row"><span>أضعف موضوعاتك الآن</span><span class="muted">${weak.length ? esc(weak.map((x) => x.topic).join("، ")) : "لا قياس بعد"}</span></div>
      <button data-action="onboarding" class="secondary">تحديث الهدف والموعد</button>`;

    // --- course files: real code-lab files, opened in the editor section ---
    let fileSection;
    if (filesError) {
      fileSection = '<p class="muted">تعذر جلب ملفاتك من مختبر الشيفرة الآن (قد لا تكون جداوله مطبقة بعد). حدّث اللوحة لاحقًا.</p>';
    } else if (files?.length) {
      fileSection = files.slice(0, 20).map((f) => `<div class="row">
          <span dir="ltr">${esc(f.name)}</span>
          <span class="muted">${esc(f.language || "")}${f.lesson_slug ? ` · درس ${esc(f.lesson_slug)}` : ""}</span>
          <button data-action="openFile" data-id="${esc(f.id)}" class="mini">فتح في المحرر</button></div>`).join("");
    } else {
      fileSection = '<p class="muted">لا ملفات بعد في مختبر الشيفرة. ملفاتك المحفوظة من الدروس ستظهر هنا وتفتح في قسم المحرر.</p>';
    }

    const orderRows = (d.orders || []).slice(0, 8).map((o) =>
      `<div class="row"><span>${esc(coursesById.get(o.course_id)?.title_ar || "طلب")}</span><span class="muted">${esc(o.total_sar)} ر.س · ${esc(statusAr(o.status))}</span></div>`).join("");
    const ticketRows = (d.tickets || []).slice(0, 8).map((t) =>
      `<div class="row"><span>${esc(t.subject)}</span><span class="muted">${esc(statusAr(t.status))}</span></div>`).join("");
    const notifRows = (d.notifications || []).slice(0, 5).map((n) =>
      `<div class="row"><span>${esc(n.title_ar)}</span>${n.read_at ? "" : '<span class="muted">جديد</span>'}</div>`).join("");
    body = `
      ${profileCard}
      <button data-action="editor">فتح المحرر</button>
      <h2>موادي</h2>
      ${courseRows || '<p class="muted">لا توجد مواد مسجلة بعد.</p>'}
      <h2>دروس تابعتها — مشغل الدروس</h2>
      ${lessonRows || '<p class="muted">لم تبدأ أي درس بعد. افتح مادة من الأعلى لبدء أول درس.</p>'}
      <h2>الامتحانات السابقة ومحاكاة الاختبارات</h2>
      ${examSection}
      ${attemptRows ? `<h2>محاولاتي</h2>${attemptRows}` : ""}
      <h2>الجدول والخطة</h2>
      ${scheduleSection}
      <h2>الشهادات</h2>
      ${certSection}
      <h2>ملفاتي — تفتح في قسم المحرر</h2>
      ${fileSection}
      <h2>طلباتي</h2>
      ${orderRows || '<p class="muted">لا توجد طلبات.</p>'}
      <h2>الإشعارات</h2>
      ${notifRows || '<p class="muted">لا إشعارات.</p>'}
      <h2>الدعم</h2>
      ${ticketRows || '<p class="muted">لا توجد تذاكر دعم.</p>'}
      <button data-action="newTicket" class="secondary">تذكرة دعم جديدة</button>
      <h2>الإعدادات</h2>
      <button data-action="settings" class="secondary">إعدادات الحساب على الموقع</button>
      <button data-action="refresh" class="secondary">تحديث اللوحة</button>
      <button data-action="signout" class="secondary">تسجيل الخروج</button>`;
  }
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  body{font-family:system-ui,sans-serif;padding:14px;color:var(--vscode-foreground);background:var(--vscode-sideBar-background)}
  h1{font-size:17px;margin:0 0 4px} h2{font-size:13px;margin:18px 0 8px;color:var(--vscode-descriptionForeground)}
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
  .row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:7px 0;border-bottom:1px solid var(--vscode-panel-border);font-size:12px}
</style></head>
<body>
<h1>رؤيا أكاديمي</h1>
<p class="muted">لوحة الطالب — والمحرر قسم مستقل تفتحه عند الحاجة.</p>
${body}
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
    });
  });
</script>
</body></html>`;
}

async function render(state) {
  if (viewRef) viewRef.webview.html = dashboardHtml(state);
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
  await vscode.commands.executeCommand("workbench.view.explorer");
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
        view.webview.onDidReceiveMessage(onMessage);
        refreshDashboard();
      },
    }),
    vscode.window.registerUriHandler({ handleUri }),
    vscode.commands.registerCommand("ruya.openDashboard", async () => {
      await vscode.commands.executeCommand("workbench.view.extension.ruya");
      await refreshDashboard();
    }),
    vscode.commands.registerCommand("ruya.openEditor", async () => {
      await vscode.commands.executeCommand("workbench.view.explorer");
      await vscode.commands.executeCommand("workbench.action.focusActiveEditorGroup");
    }),
    vscode.commands.registerCommand("ruya.openExams", () => openExternal("/exams")),
    vscode.commands.registerCommand("ruya.signIn", signInEmail),
    vscode.commands.registerCommand("ruya.signInGoogle", signInBrowser),
    vscode.commands.registerCommand("ruya.signOut", async () => {
      await clearSession();
      await refreshDashboard();
    }),
    vscode.commands.registerCommand("ruya.refreshDashboard", refreshDashboard),
  );
  // First startup: open the Ruya dashboard so the student lands on it,
  // not on an empty editor. The editor remains a separate section.
  if (!context.globalState.get("ruya.firstRunDone")) {
    context.globalState.update("ruya.firstRunDone", true);
    setTimeout(() => {
      vscode.commands.executeCommand("ruya.openDashboard").then(undefined, () => {});
    }, 800);
  }
}

function deactivate() {}

module.exports = { activate, deactivate, _test: { dashboardHtml } };
