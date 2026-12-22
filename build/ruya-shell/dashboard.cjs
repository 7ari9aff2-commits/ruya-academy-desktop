// Ruya dashboard hosted by the shell window (not by the editor).
// Adapted from the former built-in extension: same platform APIs,
// sections and concise Fusha copy; the editor is a section opened
// from here and embedded beside this sidebar.
"use strict";
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

function init(deps) {
const vscode = {
  workspace: {
    getConfiguration: () => ({ get: (k, d) => d, update: async () => {} }),
    openTextDocument: async ({ content }) => ({ content }),
  },
  window: {
    showInputBox: async () => undefined,
    showInformationMessage: (t, ...c) => deps.showMessage(t, ...c),
    showErrorMessage: (t) => deps.showError(t),
    showTextDocument: async () => {},
    createWebviewPanel: () => panelRef,
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
    tabGroups: { all: [], close: async () => {} },
    registerWebviewViewProvider: () => ({ dispose() {} }),
  },
  env: { openExternal: (uri) => deps.openExternal(String(uri)) },
  Uri: { parse: (s) => s },
  commands: {
    executeCommand: async (cmd) => {
      if (cmd === "ruya.openEditor") return deps.openEditor();
      if (cmd === "ruya.openDashboard") return deps.showDashboard();
      if (cmd === "workbench.action.selectTheme") return deps.toggleTheme();
    },
    registerCommand: () => ({ dispose() {} }),
  },
  ConfigurationTarget: { Global: 1 },
  ViewColumn: { One: 1 },
  StatusBarAlignment: { Left: 1 },
};

let contextRef = {
  secrets: {
    store: (k, v) => deps.store.set(k, v),
    get: (k) => deps.store.get(k),
    delete: (k) => deps.store.delete(k),
  },
  globalState: {
    get: (k, d) => { const v = stateCache[k]; return v === undefined ? d : v; },
    update: async (k, v) => { stateCache[k] = v; await deps.store.set("state:" + k, v === undefined ? "" : String(v)); },
  },
  subscriptions: [],
};
const stateCache = {};
deps.store.get("state:ruya.expiresAt").then((v) => { if (v) stateCache["ruya.expiresAt"] = Number(v); });
let viewRef = null;
let panelRef = {
  webview: { set html(v) { deps.render(v); }, onDidReceiveMessage() {} },
  reveal() {}, onDidDispose() {},
};
let configCache = null;
let pendingState = null;
let codeLabFilesById = new Map();
let mode = "dashboard"; // "dashboard" (main interface) | "editor" (one section)
let statusItem = null;
let suppressPanelDispose = false;

function platformUrl() { return "https://ruya-academy.vercel.app"; }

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
  const email = emailInput;
  if (!email) return;
  const password = passwordInput;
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
  const parsed = new URL(String(uri));
  if (parsed.pathname !== "/auth" && parsed.hostname !== "auth") return;
  const params = parsed.searchParams;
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
  deps.showDashboard();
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
let updateStatus = "";
const SCREENS = [
  ["home", "الرئيسية", "home"], ["courses", "مقرراتي", "book"], ["schedule", "الجدول", "calendar"],
  ["exams", "الاختبارات", "exam"], ["certs", "الشهادات", "award"], ["orders", "الطلبات", "receipt"],
  ["notifications", "الإشعارات", "bell"], ["support", "الدعم", "support"],
];
const SETTINGS_SCREEN = ["settings", "الإعدادات"];

// Inline stroke icons (mint tiles in the sidebar, as on the site).
const ICON_PATHS = {
  home: '<path d="M4 11 12 4l8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-6h4v6"/>',
  book: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/>',
  calendar: '<rect x="4" y="6" width="16" height="14" rx="2"/><path d="M4 10h16M8 3v4M16 3v4"/>',
  exam: '<path d="M7 3h7l4 4v14H7z"/><path d="M14 3v4h4"/><path d="m10 15 2 2 4-4"/>',
  award: '<circle cx="12" cy="9" r="5"/><path d="m9 13-2 8 5-3 5 3-2-8"/>',
  receipt: '<path d="M6 3h12v18l-2-1.5L14 21l-2-1.5L10 21l-2-1.5L6 21z"/><path d="M9 8h6M9 12h6"/>',
  bell: '<path d="M6 16v-5a6 6 0 0 1 12 0v5l1.5 3h-15z"/><path d="M10 21a2 2 0 0 0 4 0"/>',
  support: '<path d="M4 13a8 8 0 0 1 16 0"/><rect x="3" y="13" width="4" height="6" rx="2"/><rect x="17" y="13" width="4" height="6" rx="2"/><path d="M20 19a3 3 0 0 1-3 3h-3"/>',
  code: '<path d="m8 7-5 5 5 5M16 7l5 5-5 5"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M2 12h2M20 12h2M4.5 4.5l1.4 1.4M18.1 18.1l1.4 1.4M19.5 4.5l-1.4 1.4M5.9 18.1l-1.4 1.4"/>',
  moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/>',
  play: '<path d="M8 5v14l11-7z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
};
const icon = (name, cls = "") =>
  `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;

// Brand mark: same artwork as the site icon (app/icon.svg).
const LOGO_SVG = `<svg class="logoMark" viewBox="0 0 64 64" role="img" aria-label="رؤيا أكاديمي"><defs><linearGradient id="lgf" x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse"><stop stop-color="#176B4D"/><stop offset=".55" stop-color="#0B3D2E"/><stop offset="1" stop-color="#06231B"/></linearGradient><linearGradient id="lgo" x1="14" y1="12" x2="50" y2="54" gradientUnits="userSpaceOnUse"><stop stop-color="#BFE8D2"/><stop offset="1" stop-color="#22C55E"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="16" fill="url(#lgf)"/><rect x="2.75" y="2.75" width="58.5" height="58.5" rx="15.25" fill="none" stroke="#BFE8D2" stroke-opacity=".45" stroke-width="1.5"/><path d="M13 21.5 32 12l19 9.5-19 9.5z" fill="url(#lgo)"/><path d="M46 25v8" stroke="#BFE8D2" stroke-width="3" stroke-linecap="round"/><circle cx="46" cy="36" r="3" fill="#BFE8D2"/><circle cx="23.5" cy="36" r="8" fill="#fff"/><circle cx="40.5" cy="36" r="8" fill="#fff"/><circle cx="23.5" cy="36.5" r="3.6" fill="#06231B"/><circle cx="40.5" cy="36.5" r="3.6" fill="#06231B"/><circle cx="22.2" cy="35.1" r="1.2" fill="#fff"/><circle cx="39.2" cy="35.1" r="1.2" fill="#fff"/><path d="M32 47c-4.8-3.2-10.2-4.3-16-3.4v10.2c5.8-.9 11.2.2 16 3.4 4.8-3.2 10.2-4.3 16-3.4V43.6c-5.8-.9-11.2.2-16 3.4Z" fill="url(#lgo)"/><path d="M32 47v10.2" stroke="#06231B" stroke-width="2" stroke-linecap="round"/></svg>`;

let theme = "light"; // "light" | "dark", persisted in the shell store

function dashboardHtml(state) {
  const { signedIn, googleEnabled, data, error, exams, examsError, files, filesError, meta } = state;
  const screen = state.screen || currentScreen;
  const dd = data?.data || data || {};
  const badges = {
    notifications: (dd.notifications || []).filter((n) => !n.read_at).length,
    support: (dd.tickets || []).filter((t) => t.status === "open" || t.status === "answered").length,
  };
  const navBtn = ([id, label, ic]) => `<button data-action="nav" data-screen="${id}" class="navItem ${screen === id ? "active" : ""}" ${screen === id ? 'aria-current="page"' : ""}><span class="tile">${icon(ic)}</span><span>${label}</span>${badges[id] ? `<span class="badge">${badges[id]}</span>` : ""}</button>`;
  const profileName = dd.profile?.full_name || meta?.full_name || dd.user?.email || "طالب رؤيا أكاديمي";
  const themeBtn = `<button data-action="theme" class="iconBtn" aria-label="${theme === "dark" ? "الوضع النهاري" : "الوضع الليلي"}" title="${theme === "dark" ? "الوضع النهاري" : "الوضع الليلي"}">${icon(theme === "dark" ? "sun" : "moon")}</button>`;
  const nav = signedIn && data ? `
    ${navCollapsed ? "" : `<nav aria-label="أقسام لوحة الطالب">${SCREENS.map(navBtn).join("")}
      <button data-action="editor" class="navItem"><span class="tile tileCode">${icon("code")}</span><span>المحرر</span></button></nav>`}
    <div class="profileCard">
      <div class="profileRow">
        <span class="avatar" aria-hidden="true">${esc(String(profileName).trim().charAt(0) || "ر")}</span>
        <span class="profileMeta"><span class="profileName">${esc(profileName)}</span>
        <span class="profileEmail" dir="ltr">${esc(dd.user?.email || "")}</span></span>
      </div>
      <div class="profileActions">
        <button data-action="nav" data-screen="settings" class="ghostBtn ${screen === "settings" ? "active" : ""}">${icon("settings")}<span>الإعدادات</span></button>
        ${themeBtn}
      </div>
      <div class="versionRow"><span dir="ltr">${esc(deps.versionLabel || "")}</span>${updateStatus ? `<span class="updateStatus">${esc(updateStatus)}</span>` : ""}</div>
    </div>` : "";
  let body = "";
  if (!signedIn) {
    body = `<div class="authShell">
      <section class="brandPanel" id="brandPanel" aria-hidden="true">
        <div class="orbit" id="orbit"><span class="ring r1"></span><span class="ring r2"></span><span class="dot d1"></span><span class="dot d2"></span><span class="dot d3"></span></div>
        <div class="brandInner">
          <div class="brandLockup">${LOGO_SVG}<div><div class="brandName">رؤيا أكاديمي</div><div class="brandSub" dir="ltr">RUYA ACADEMY</div></div></div>
          <div class="codeWindow" id="codeWindow">
            <div class="codeBar"><span></span><span></span><span></span><em dir="ltr">main.cpp</em></div>
            <pre class="typedCode" dir="ltr"><code id="typedCode"></code><span class="caret"></span></pre>
          </div>
        </div>
      </section>
      <section class="formPanel">
        <div class="loginCard">
          <div class="formLogo">${LOGO_SVG}</div>
          <h1>تسجيل الدخول</h1>
          <label for="email">البريد الإلكتروني</label>
          <input id="email" type="email" dir="ltr" autocomplete="username" placeholder="name@example.com" autofocus>
          <label for="password">كلمة المرور</label>
          <input id="password" type="password" dir="ltr" autocomplete="current-password" placeholder="••••••••">
          <button data-action="login" class="primaryBtn">تسجيل الدخول</button>
          ${googleEnabled === true ? `<button data-action="google" class="secondaryBtn">المتابعة باستخدام Google</button>` : ""}
          <div class="formTheme">${themeBtn}</div>
        </div>
      </section>
    </div>`;
  } else if (error) {
    body = `<div class="stateCard"><p class="error">${esc(error)}</p>
      <button data-action="refresh" class="primaryBtn inline">إعادة المحاولة</button>
      <button data-action="signout" class="secondaryBtn inline">تسجيل الخروج</button></div>`;
  } else if (!data) {
    body = `<div class="stateCard"><p class="muted">جارٍ التحميل…</p></div>`;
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
    const empty = (t) => `<p class="muted emptyState">${t}</p>`;

    if (screen === "home") {
      const last = [...(d.progress || [])].sort((a, b) =>
        String(b.updated_at || "").localeCompare(String(a.updated_at || "")))[0];
      const lastLesson = last ? (d.lessons || []).find((l) => l.id === last.lesson_id) : null;
      const lastCourse = lastLesson ? coursesById.get(lastLesson.course_id)
        : (d.courses || []).find((c) => activeEnrollments.some((e) => e.course_id === c.id));
      const prog = lastCourse ? courseProgress(lastCourse.id) : null;
      const due = (d.mastery || []).filter((x) => x.next_review_at && new Date(x.next_review_at) <= new Date());
      const examDate = m.exam_date ? new Date(m.exam_date) : null;
      const examDays = examDate ? Math.ceil((examDate - new Date()) / 86400000) : null;
      body = `
        <section class="heroCard">
          <div class="heroOrbit" aria-hidden="true"><span class="ring r1"></span><span class="ring r2"></span><span class="dot d1"></span><span class="dot d2"></span></div>
          <div class="heroText">
            <div class="heroKicker"><span class="tile tileMint">${icon("play")}</span>أكمل من حيث توقفت</div>
            ${lastCourse ? `
            <h2 class="heroTitle">${esc(lastCourse.title_ar)}</h2>
            ${lastLesson ? `<div class="heroLesson">${esc(lastLesson.title_ar)}</div>` : ""}
            ${prog && prog.total ? `<div class="heroProgress"><div class="bar barHero"><span style="width:${prog.pct}%"></span></div>
              <span>${prog.done} من ${prog.total} درسًا · ${prog.pct}٪</span></div>` : ""}
            <button data-action="openLesson" data-slug="${esc(lastCourse.slug || "")}" data-lesson="${esc(lastLesson?.slug || "")}" class="resumeBtn">${icon("play")}<span>متابعة</span></button>`
            : `
            <h2 class="heroTitle">لا مقررات بعد</h2>
            <div class="heroLesson">مقرراتك ستظهر هنا فور تفعيلها.</div>
            <button data-action="nav" data-screen="courses" class="resumeBtn"><span>مقرراتي</span></button>`}
          </div>
        </section>
        <div class="homeGrid">
          <section class="card homeCard">
            <div class="cardHead"><span class="tile">${icon("clock")}</span><h3>اليوم</h3></div>
            <div class="homeBig">${due.length}</div>
            <div class="muted">${due.length ? "مراجعات مستحقة" : "لا مراجعات مستحقة"}</div>
            <button data-action="nav" data-screen="schedule" class="secondaryBtn inline">الجدول</button>
          </section>
          <section class="card homeCard">
            <div class="cardHead"><span class="tile">${icon("target")}</span><h3>أقرب اختبار</h3></div>
            ${examDate ? `<div class="homeBig">${examDays !== null && examDays >= 0 ? examDays : "—"}</div>
            <div class="muted">${examDays !== null && examDays >= 0 ? "يومًا متبقيًا · " : ""}${esc(fmtDate(m.exam_date))}</div>`
            : `<div class="homeBig homeBigText">غير محدد</div><div class="muted">لم يُسجَّل موعد اختبار بعد</div>`}
            <button data-action="nav" data-screen="exams" class="secondaryBtn inline">الاختبارات</button>
          </section>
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
          <button data-action="courseDetail" data-id="${esc(e.course_id)}" class="secondaryBtn inline">فتح المقرر</button>
        </div>`;
      }).join("") + '<button data-action="nav" data-screen="lessons" class="secondaryBtn inline">الدروس والملفات</button>' || empty("لا مقررات بعد.");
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
        <button data-action="openExams" class="secondaryBtn inline">محاكاة اختبار</button>`;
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
        <button data-action="onboarding" class="secondaryBtn inline">تحديث الهدف والموعد</button>`;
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
        <label class="fieldLabel" for="ticketSubject">العنوان</label><input id="ticketSubject" class="textInput">
        <label class="fieldLabel" for="ticketBody">الوصف</label><input id="ticketBody" class="textInput">
        <button data-action="newTicket" class="secondaryBtn inline">تذكرة جديدة</button>`;
    } else if (screen === "course") {
      const course = coursesById.get(selectedCourseId) || (d.courses || [])[0];
      const tabs = [["lessons", "الدروس"], ["exams", "الاختبارات"], ["files", "الملفات"], ["grades", "الدرجات"]];
      const tabNav = `<nav class="tabs">${tabs.map(([id, label]) =>
        `<button data-action="courseTab" data-screen="${id}" class="tab ${courseTab === id ? "active" : ""}">${label}</button>`).join("")}</nav>`;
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
      body = `<button data-action="nav" data-screen="courses" class="secondaryBtn inline mini">مقرراتي</button>
        <h2 class="screenTitle">${esc(course?.title_ar || "المقرر")}</h2>${tabNav}${tabBody}`;
    } else if (screen === "settings") {
      const tabs = [["profile", "الملف الشخصي"], ["security", "الأمان"], ["notifications", "الإشعارات"], ["language", "اللغة"], ["updates", "التحديثات"]];
      const tabNav = `<nav class="tabs settingsNav">${tabs.map(([id, label]) =>
        `<button data-action="settingsTab" data-screen="${id}" class="tab ${settingsTab === id ? "active" : ""}">${label}</button>`).join("")}</nav>`;
      let tabBody = "";
      if (settingsTab === "profile") {
        tabBody = `
        <div class="card">
          <div class="title">${esc(d.profile?.full_name || m.full_name || d.user?.email || "طالب رؤيا أكاديمي")}</div>
          <div class="muted" dir="ltr">${esc(d.user?.email || "")}</div>
          <div class="muted">${esc([universityName, levelLabel].filter(Boolean).join(" · ") || "الجامعة والمستوى غير مسجلين")}</div>
          <div class="muted">إعداد الحساب: ${onboarded ? "مكتمل" : "غير مكتمل"}</div>
        </div>
        <button data-action="onboarding" class="secondaryBtn inline">${onboarded ? "تعديل الجامعة والمواد" : "إكمال إعداد الحساب"}</button>`;
      } else if (settingsTab === "security") {
        tabBody = `<div class="row"><span>البريد</span><span class="muted" dir="ltr">${esc(d.user?.email || "")}</span></div>
        <button data-action="settings" class="secondaryBtn inline">إعدادات الحساب على الموقع</button>
        <button data-action="signout" class="secondaryBtn inline">تسجيل الخروج</button>`;
      } else if (settingsTab === "notifications") {
        tabBody = `<button data-action="settings" class="secondaryBtn inline">تفضيلات الإشعارات على الموقع</button>`;
      } else if (settingsTab === "updates") {
        tabBody = `<div class="row"><span>إصدار التطبيق</span><span class="muted" dir="ltr">${esc(deps.versionLabel || "")}</span></div>
        ${updateStatus ? `<div class="row"><span>حالة التحديث</span><span class="muted">${esc(updateStatus)}</span></div>` : ""}
        <button data-action="checkUpdates" class="secondaryBtn inline">التحقق من التحديثات</button>`;
      } else {
        tabBody = `<div class="row"><span>لغة الواجهة</span><span class="muted">العربية</span></div>
        <div class="row"><span>المظهر</span><span class="muted">${theme === "dark" ? "ليلي" : "نهاري"}</span></div>
        <button data-action="theme" class="secondaryBtn inline">${theme === "dark" ? "الوضع النهاري" : "الوضع الليلي"}</button>`;
      }
      body = `<h2 class="screenTitle">الإعدادات</h2>${tabNav}${tabBody}
        <button data-action="refresh" class="secondaryBtn inline">تحديث</button>`;
    }
  }
  const screenTitle = signedIn && data && screen !== "home" && screen !== "settings" && screen !== "course"
    ? (SCREENS.find(([id]) => id === screen)?.[1] || "") : "";
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="${theme}">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  :root{--green:#0B3D2E;--green2:#176B4D;--deep:#06231B;--mint:#BFE8D2;--mintSoft:#D6F0E1;--signal:#22C55E;
    --canvas:#F6F7F2;--surface:#FFFFFF;--ink:#12211B;--muted:#52665C;--line:#DCE8E1;--field:#FFFFFF;--fieldLine:#7A8B81;
    --sidebar:#0B3D2E;--sidebarInk:#EDF6F0;--sidebarMuted:#A9C6B6;--primary:#0B3D2E;--primaryInk:#FFFFFF;--focus:#176B4D;
    --shadow:0 1px 2px rgb(6 35 27/.06),0 12px 32px rgb(6 35 27/.08)}
  html[data-theme="dark"]{--canvas:#07150F;--surface:#0E2A20;--ink:#EDF6F0;--muted:#A9C6B6;--line:#1E4A3A;--field:#0A2118;--fieldLine:#4E7A66;
    --sidebar:#06231B;--primary:#BFE8D2;--primaryInk:#06231B;--focus:#BFE8D2;--shadow:0 1px 2px rgb(0 0 0/.3),0 12px 32px rgb(0 0 0/.35)}
  *{box-sizing:border-box}
  body{font-family:"IBM Plex Sans Arabic","Segoe UI",system-ui,sans-serif;margin:0;color:var(--ink);background:var(--canvas);font-size:15px;line-height:1.7}
  button{font:inherit;cursor:pointer}
  :focus-visible{outline:3px solid var(--focus);outline-offset:2px}
  .icon{width:20px;height:20px;flex:none}
  .logoMark{width:52px;height:52px;flex:none}
  /* ---- signed-in layout ---- */
  .layout{display:grid;grid-template-columns:264px minmax(0,1fr);min-height:100vh}
  aside{background:linear-gradient(180deg,var(--green),var(--deep));color:var(--sidebarInk);padding:26px 18px;display:flex;flex-direction:column;gap:22px;position:sticky;top:0;height:100vh;overflow:auto}
  html[data-theme="dark"] aside{background:linear-gradient(180deg,#0A2E24,var(--deep))}
  .brandLockup{display:flex;align-items:center;gap:12px}
  .brandName{font-size:19px;font-weight:800;line-height:1.3}
  .brandSub{font-size:10px;letter-spacing:.22em;color:var(--mint);font-weight:700}
  .collapseBtn{align-self:flex-start;background:rgb(255 255 255/.1);color:var(--sidebarInk);border:0;border-radius:999px;padding:4px 12px;font-size:12px}
  nav{display:flex;flex-direction:column;gap:4px}
  .navItem{display:flex;align-items:center;gap:11px;width:100%;text-align:right;background:transparent;border:0;color:var(--sidebarInk);padding:8px 10px;border-radius:14px;font-weight:600;font-size:14.5px}
  .navItem:hover{background:rgb(255 255 255/.08)}
  .navItem.active{background:var(--mint);color:var(--deep)}
  .tile{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:11px;background:rgb(191 232 210/.16);color:var(--mint);flex:none}
  .navItem.active .tile{background:var(--green);color:var(--mint)}
  .tileCode{background:var(--mint);color:var(--deep)}
  .tileMint{background:var(--mint);color:var(--deep)}
  .badge{margin-inline-start:auto;background:var(--signal);color:var(--deep);border-radius:999px;padding:0 8px;font-size:11.5px;font-weight:800}
  .profileCard{margin-top:auto;background:rgb(255 255 255/.07);border:1px solid rgb(191 232 210/.22);border-radius:18px;padding:14px}
  .profileRow{display:flex;gap:10px;align-items:center;min-width:0}
  .avatar{width:40px;height:40px;border-radius:50%;background:var(--mint);color:var(--deep);display:flex;align-items:center;justify-content:center;font-weight:800;font-size:17px;flex:none}
  .profileMeta{display:flex;flex-direction:column;min-width:0}
  .profileName{font-weight:800;font-size:14px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .profileEmail{color:var(--sidebarMuted);font-size:11.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}
  .profileActions{display:flex;gap:8px;margin-top:12px;align-items:center}
  .ghostBtn{display:inline-flex;align-items:center;gap:7px;background:rgb(255 255 255/.1);color:var(--sidebarInk);border:0;border-radius:999px;padding:7px 14px;font-weight:700;font-size:13px}
  .ghostBtn .icon{width:17px;height:17px}
  .ghostBtn.active{background:var(--mint);color:var(--deep)}
  .iconBtn{display:inline-flex;align-items:center;justify-content:center;width:38px;height:38px;border-radius:50%;border:1px solid rgb(191 232 210/.35);background:transparent;color:var(--mint)}
  .versionRow{display:flex;flex-direction:column;margin-top:10px;color:var(--sidebarMuted);font-size:11px}
  main{min-width:0;padding:36px 40px 48px;max-width:1180px;width:100%;margin:0 auto}
  .screenTitle{font-size:26px;font-weight:800;margin:0 0 18px}
  h2{font-size:17px;margin:20px 0 10px}
  /* ---- home ---- */
  .heroCard{position:relative;overflow:hidden;border-radius:20px;padding:34px 36px;color:#EDF6F0;background:linear-gradient(135deg,var(--green2),var(--green) 55%,var(--deep));box-shadow:var(--shadow)}
  .heroText{position:relative;z-index:1;max-width:640px}
  .heroKicker{display:flex;align-items:center;gap:10px;color:var(--mint);font-weight:800;font-size:14px}
  .heroTitle{font-size:32px;font-weight:800;line-height:1.35;margin:14px 0 4px}
  .heroLesson{color:var(--mint);font-size:16px}
  .heroProgress{display:flex;align-items:center;gap:14px;margin:20px 0 4px;font-size:13.5px;color:#D6F0E1}
  .bar{height:8px;border-radius:999px;background:var(--line);overflow:hidden;flex:1}
  .bar span{display:block;height:100%;background:var(--signal);border-radius:999px}
  .barHero{background:rgb(191 232 210/.25);max-width:340px}
  .resumeBtn{display:inline-flex;align-items:center;gap:9px;margin-top:22px;background:var(--mint);color:var(--deep);border:0;border-radius:999px;padding:12px 30px;font-weight:800;font-size:15.5px}
  .resumeBtn:hover{background:#FFFFFF}
  .resumeBtn .icon{width:18px;height:18px}
  .heroOrbit,.orbit{position:absolute;inset:0;pointer-events:none}
  .ring{position:absolute;border:1.5px solid rgb(191 232 210/.28);border-radius:50%}
  .heroOrbit .r1{width:340px;height:340px;inset-inline-end:-110px;top:-150px}
  .heroOrbit .r2{width:210px;height:210px;inset-inline-end:-45px;top:-85px;border-color:rgb(191 232 210/.45)}
  .dot{position:absolute;border-radius:50%;background:var(--mint)}
  .heroOrbit .d1{width:10px;height:10px;inset-inline-end:88px;top:52px}
  .heroOrbit .d2{width:6px;height:6px;inset-inline-end:160px;top:110px;background:var(--signal)}
  .homeGrid{display:grid;grid-template-columns:1fr 1fr;gap:18px;margin-top:18px}
  .card{background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:20px;margin:0 0 14px;box-shadow:var(--shadow)}
  .homeCard{margin:0;padding:22px}
  .cardHead{display:flex;align-items:center;gap:11px}
  .cardHead .tile{background:var(--mintSoft);color:var(--green)}
  html[data-theme="dark"] .cardHead .tile{background:rgb(191 232 210/.16);color:var(--mint)}
  .cardHead h3{margin:0;font-size:16px;font-weight:800}
  .homeBig{font-size:42px;font-weight:800;line-height:1.25;margin:12px 0 0;color:var(--green)}
  html[data-theme="dark"] .homeBig{color:var(--mint)}
  .homeBigText{font-size:26px;padding:8px 0}
  .title{font-weight:800;font-size:16px;margin-bottom:4px}
  .muted{color:var(--muted);font-size:13px;line-height:1.75}
  .emptyState{background:var(--surface);border:1px dashed var(--line);border-radius:18px;padding:26px;text-align:center;font-size:14.5px}
  .error{color:#B42318;line-height:1.8}
  html[data-theme="dark"] .error{color:#FF8A8A}
  .stateCard{background:var(--surface);border:1px solid var(--line);border-radius:18px;padding:28px;box-shadow:var(--shadow)}
  .primaryBtn{display:block;width:100%;margin:16px 0 0;padding:13px 22px;border:0;border-radius:999px;background:var(--primary);color:var(--primaryInk);font-weight:800;font-size:15.5px}
  .primaryBtn:hover{background:var(--green2);color:#FFFFFF}
  html[data-theme="dark"] .primaryBtn:hover{background:#FFFFFF;color:var(--deep)}
  .secondaryBtn{display:block;width:100%;margin:10px 0 0;padding:11px 20px;border:1.5px solid var(--line);border-radius:999px;background:var(--surface);color:var(--ink);font-weight:700}
  .primaryBtn.inline,.secondaryBtn.inline{display:inline-block;width:auto;margin:14px 0 0 8px;padding:9px 22px;font-size:14px}
  button.mini{display:inline-block;width:auto;padding:5px 14px;font-size:12.5px;border:1.5px solid var(--line);border-radius:999px;background:var(--surface);color:var(--ink);font-weight:700;flex:none}
  button:disabled{opacity:.5;cursor:default}
  .row{display:flex;justify-content:space-between;align-items:center;gap:12px;padding:11px 4px;border-bottom:1px solid var(--line);font-size:14px}
  .tabs{flex-direction:row;flex-wrap:wrap;gap:8px;margin-bottom:16px}
  .tab{border:1.5px solid var(--line);background:var(--surface);color:var(--ink);border-radius:999px;padding:7px 18px;font-weight:700;font-size:13.5px}
  .tab.active{background:var(--primary);color:var(--primaryInk);border-color:var(--primary)}
  .fieldLabel{display:block;font-weight:700;font-size:13.5px;margin:16px 0 6px}
  .textInput{display:block;width:100%;max-width:520px;padding:12px 14px;border:1.5px solid var(--fieldLine);border-radius:14px;background:var(--field);color:var(--ink);font:inherit}
  /* ---- sign-in ---- */
  .authShell{display:grid;grid-template-columns:1.05fr .95fr;min-height:100vh}
  .brandPanel{position:relative;overflow:hidden;background:linear-gradient(160deg,var(--green2),var(--green) 52%,var(--deep));color:#EDF6F0;padding:44px 48px;display:flex;align-items:center}
  .brandInner{position:relative;z-index:1;width:100%;max-width:520px;margin:0 auto}
  .brandPanel .brandName{font-size:26px}
  .brandPanel .logoMark{width:64px;height:64px}
  .codeWindow{margin-top:38px;background:rgb(4 24 17/.72);border:1px solid rgb(191 232 210/.3);border-radius:18px;overflow:hidden;box-shadow:0 24px 60px rgb(0 0 0/.35);transition:transform .25s ease-out}
  .codeBar{display:flex;align-items:center;gap:7px;padding:11px 16px;border-bottom:1px solid rgb(191 232 210/.18)}
  .codeBar span{width:11px;height:11px;border-radius:50%;background:rgb(191 232 210/.35)}
  .codeBar span:first-child{background:var(--signal)}
  .codeBar em{margin-inline-start:auto;font-style:normal;font-family:Consolas,ui-monospace,monospace;font-size:12px;color:var(--mint)}
  .typedCode{margin:0;padding:20px 22px;min-height:196px;font-family:Consolas,"Cascadia Code",ui-monospace,monospace;font-size:14.5px;line-height:1.85;color:#D6F0E1;white-space:pre-wrap;text-align:left}
  .caret{display:inline-block;width:8px;height:17px;background:var(--mint);vertical-align:-3px;animation:blink 1s steps(1) infinite}
  @keyframes blink{50%{opacity:0}}
  .orbit .r1{width:460px;height:460px;inset-inline-end:-180px;top:-190px;animation:spin 70s linear infinite}
  .orbit .r2{width:290px;height:290px;inset-inline-end:-95px;top:-105px;border-color:rgb(191 232 210/.45);animation:spin 46s linear infinite reverse}
  .orbit .d1{width:12px;height:12px;inset-inline-end:120px;top:66px}
  .orbit .d2{width:7px;height:7px;inset-inline-end:215px;top:150px;background:var(--signal)}
  .orbit .d3{width:8px;height:8px;inset-inline-start:56px;bottom:80px;opacity:.7}
  @keyframes spin{to{transform:rotate(360deg)}}
  .formPanel{display:flex;align-items:center;justify-content:center;padding:40px 32px;background:var(--canvas)}
  .loginCard{width:100%;max-width:400px}
  .formLogo{display:none;margin-bottom:14px}
  .loginCard h1{font-size:28px;font-weight:800;margin:0 0 8px}
  .loginCard label{display:block;font-weight:700;font-size:14px;margin:20px 0 7px}
  .loginCard input{display:block;width:100%;padding:13px 15px;border:1.5px solid var(--fieldLine);border-radius:14px;background:var(--field);color:var(--ink);font:inherit;font-size:15px;text-align:left}
  .loginCard input::placeholder{color:var(--muted)}
  .loginCard input:focus{border-color:var(--focus);outline:3px solid rgb(23 107 77/.28);outline-offset:0}
  html[data-theme="dark"] .loginCard input:focus{outline-color:rgb(191 232 210/.35)}
  .formTheme{margin-top:26px;display:flex;justify-content:center}
  .formTheme .iconBtn{border-color:var(--line);color:var(--muted)}
  @media(max-width:900px){.authShell{grid-template-columns:1fr}.brandPanel{display:none}.formLogo{display:block}.layout{grid-template-columns:1fr}aside{position:static;height:auto}main{padding:26px 20px 40px}.homeGrid{grid-template-columns:1fr}}
  @media(prefers-reduced-motion:reduce){.orbit .ring,.caret{animation:none}.codeWindow{transition:none}}
</style></head>
<body>
${signedIn ? `<div class="layout">
<aside>
  <div class="brandLockup">${LOGO_SVG}<div><div class="brandName">رؤيا أكاديمي</div><div class="brandSub" dir="ltr">RUYA ACADEMY</div></div></div>
  <button data-action="toggleNav" class="collapseBtn" aria-expanded="${navCollapsed ? "false" : "true"}">${navCollapsed ? "إظهار القائمة" : "طي القائمة"}</button>
  ${nav}
</aside>
<main>${screenTitle ? `<h2 class="screenTitle">${esc(screenTitle)}</h2>` : ""}${body}</main>
</div>` : body}
<script>
  const vscode = window.ruya;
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
      subject: document.getElementById('ticketSubject')?.value || null,
      body: document.getElementById('ticketBody')?.value || null,
      password: document.getElementById('password')?.value || null,
    });
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter') return;
    const login = document.querySelector('button[data-action="login"]');
    if (login && (event.target.id === 'email' || event.target.id === 'password')) {
      event.preventDefault();
      login.click();
    }
  });
  // Live-typed code on the sign-in brand panel: characters are generated
  // one by one at a natural pace, snippets rotate. Reduced motion (or no
  // panel) shows the finished snippet statically, with no parallax.
  (function () {
    const codeEl = document.getElementById('typedCode');
    if (!codeEl) return;
    const snippets = [
      '#include <iostream>\\nusing namespace std;\\n\\nint main() {\\n    cout << "Ruya Academy";\\n    return 0;\\n}',
      'struct Student {\\n    string name;\\n    int level;\\n};\\n\\nStudent s{"Ruya", 1};',
      'for (int i = 0; i < lessons; i++) {\\n    study(lesson[i]);\\n    practice();\\n}',
    ];
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) { codeEl.textContent = snippets[0]; return; }
    let snippet = 0, pos = 0;
    function tick() {
      const text = snippets[snippet];
      if (pos <= text.length) {
        codeEl.textContent = text.slice(0, pos);
        pos += 1;
        const ch = text[pos - 1];
        setTimeout(tick, ch === '\\n' ? 240 : 34 + Math.random() * 46);
      } else {
        setTimeout(function () { snippet = (snippet + 1) % snippets.length; pos = 0; tick(); }, 3400);
      }
    }
    tick();
    const panel = document.getElementById('brandPanel');
    const win = document.getElementById('codeWindow');
    const orbit = document.getElementById('orbit');
    if (panel && win) {
      panel.addEventListener('pointermove', function (event) {
        const r = panel.getBoundingClientRect();
        const x = (event.clientX - r.left) / r.width - 0.5;
        const y = (event.clientY - r.top) / r.height - 0.5;
        win.style.transform = 'translate(' + (x * -10) + 'px,' + (y * -8) + 'px)';
        if (orbit) orbit.style.transform = 'translate(' + (x * 16) + 'px,' + (y * 12) + 'px)';
      });
      panel.addEventListener('pointerleave', function () {
        win.style.transform = '';
        if (orbit) orbit.style.transform = '';
      });
    }
  })();
</script>
</body></html>`;
}

async function render(state) {
  lastState = state;
  deps.render(dashboardHtml({ ...state, screen: currentScreen }));
}
async function enterDashboardMode() { mode = "dashboard"; deps.showDashboard(); }
async function enterEditorMode(filePath) { mode = "editor"; deps.openEditor(filePath); }
function openDashboardPanel() { return panelRef; }
async function closeWelcomeTabs() {}

async function refreshDashboard() {
  try {
    const savedTheme = await deps.store.get("state:ruya.theme");
    if (savedTheme === "dark" || savedTheme === "light") theme = savedTheme;
  } catch { /* default light */ }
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

async function newTicket(subject, body) {
  if (!subject || !body) { deps.showError("اكتب عنوان التذكرة ووصفها."); return; }
  const { status } = await api("/api/support/tickets", { method: "POST", body: { subject, body, category: "other", priority: "normal" } });
  if (status === 200 || status === 201) { deps.showMessage("تم إرسال تذكرة الدعم."); await refreshDashboard(); }
  else deps.showError("تعذر إرسال التذكرة. تحقق من العنوان والوصف.");
}

const EDITOR_LANGUAGES = {
  cpp: "cpp", c: "c", java: "java", python: "python", sql: "sql",
  html: "html", css: "css", javascript: "javascript",
  typescript: "typescript", json: "json", markdown: "markdown",
  pseudocode: "plaintext",
};

async function openCourseFile(id) {
  const file = codeLabFilesById.get(String(id));
  if (!file) { deps.showError("تعذر العثور على الملف. حدّث اللوحة ثم حاول مرة أخرى."); return; }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ruya-file-"));
  const safeName = String(file.name || "file.txt").replace(/[\/:*?"<>|]/g, "_");
  const filePath = path.join(dir, safeName);
  fs.writeFileSync(filePath, typeof file.content === "string" ? file.content : "");
  await enterEditorMode(filePath);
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
      theme = theme === "dark" ? "light" : "dark";
      try { await deps.store.set("state:ruya.theme", theme); } catch { /* keep in-memory */ }
      if (lastState) await render(lastState);
      return undefined;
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
    case "checkUpdates": return deps.checkForUpdates && deps.checkForUpdates();
    case "editor": return vscode.commands.executeCommand("ruya.openEditor");
    case "newTicket": return newTicket(message.subject, message.body);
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

return {
    refresh: refreshDashboard,
    setUpdateStatus(text) {
      updateStatus = text || "";
      if (lastState && currentScreen === "settings") render(lastState);
    },
    onMessage,
    handleUri,
    _test: { dashboardHtml },
  };
}
module.exports = { init };
