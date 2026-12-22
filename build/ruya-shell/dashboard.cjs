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
// Structured updater state {text, phase, progress, version, pending}.
// Rendered as a banner on EVERY screen (sign-in, guest/home, settings):
// previously the status only re-rendered inside settings, so a stranded
// client downloading an update showed nothing where the user actually was.
let updateState = { text: "", phase: "idle", progress: null, version: null, pending: false };
function updateBannerHtml(floating = false) {
  const st = updateState;
  const visible = st.text && ["checking", "available", "downloading", "staging", "ready", "error"].includes(st.phase);
  if (!visible) return `<div id="updateBanner" hidden></div>`;
  const pct = typeof st.progress === "number" ? Math.max(0, Math.min(100, Math.round(st.progress))) : null;
  const action = st.phase === "ready"
    ? `<button data-action="restartUpdate" class="updateBannerBtn">إعادة التشغيل الآن</button>`
    : st.phase === "error"
      ? `<button data-action="checkUpdates" class="updateBannerBtn">إعادة المحاولة</button>` : "";
  return `<div id="updateBanner" class="updateBanner${floating ? " updateBannerFloating" : ""} phase-${esc(st.phase)}" role="status" aria-live="polite">
    <span class="updateBannerIcon">${icon("refresh")}</span>
    <span class="updateBannerMain"><strong>تحديث التطبيق${st.version ? ` <span dir="ltr">${esc(st.version)}</span>` : ""}</strong>
    <span class="updateBannerText">${esc(st.text)}</span>
    ${pct !== null && st.phase !== "ready" ? `<span class="updateBar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100"><span style="width:${pct}%"></span></span>` : ""}
    </span>${pct !== null && st.phase === "downloading" ? `<span class="updatePct">${pct}٪</span>` : ""}${action}</div>`;
}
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
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6"/><path d="M20 3v5h-5"/>',
  chev: '<path d="m14 6-6 6 6 6"/>',
};
const icon = (name, cls = "") =>
  `<svg class="icon ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;

// Brand mark: same artwork as the site icon (app/icon.svg).
const LOGO_SVG = `<svg class="logoMark" viewBox="0 0 64 64" role="img" aria-label="رؤيا أكاديمي"><defs><linearGradient id="lgf" x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse"><stop stop-color="#176B4D"/><stop offset=".55" stop-color="#0B3D2E"/><stop offset="1" stop-color="#06231B"/></linearGradient><linearGradient id="lgo" x1="14" y1="12" x2="50" y2="54" gradientUnits="userSpaceOnUse"><stop stop-color="#BFE8D2"/><stop offset="1" stop-color="#22C55E"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="16" fill="url(#lgf)"/><rect x="2.75" y="2.75" width="58.5" height="58.5" rx="15.25" fill="none" stroke="#BFE8D2" stroke-opacity=".45" stroke-width="1.5"/><path d="M13 21.5 32 12l19 9.5-19 9.5z" fill="url(#lgo)"/><path d="M46 25v8" stroke="#BFE8D2" stroke-width="3" stroke-linecap="round"/><circle cx="46" cy="36" r="3" fill="#BFE8D2"/><circle cx="23.5" cy="36" r="8" fill="#fff"/><circle cx="40.5" cy="36" r="8" fill="#fff"/><circle cx="23.5" cy="36.5" r="3.6" fill="#06231B"/><circle cx="40.5" cy="36.5" r="3.6" fill="#06231B"/><circle cx="22.2" cy="35.1" r="1.2" fill="#fff"/><circle cx="39.2" cy="35.1" r="1.2" fill="#fff"/><path d="M32 47c-4.8-3.2-10.2-4.3-16-3.4v10.2c5.8-.9 11.2.2 16 3.4 4.8-3.2 10.2-4.3 16-3.4V43.6c-5.8-.9-11.2.2-16 3.4Z" fill="url(#lgo)"/><path d="M32 47v10.2" stroke="#06231B" stroke-width="2" stroke-linecap="round"/></svg>`;

let theme = "light"; // "light" | "dark", persisted in the shell store

function dashboardHtml(state) {
  const { signedIn, guest, googleEnabled, data, error, exams, examsError, files, filesError, meta } = state;
  const screen = state.screen || currentScreen;
  const dd = data?.data || data || {};
  const badges = {
    notifications: (dd.notifications || []).filter((n) => !n.read_at).length,
    support: (dd.tickets || []).filter((t) => t.status === "open" || t.status === "answered").length,
  };
  const navBtn = ([id, label, ic]) => `<button data-action="nav" data-screen="${id}" class="navItem ${screen === id ? "active" : ""}" ${screen === id ? 'aria-current="page"' : ""}>${icon(ic)}<span class="navLabel">${label}</span>${badges[id] ? `<span class="badge">${badges[id]}</span>` : ""}</button>`;
  const profileName = guest ? "زائر" : (dd.profile?.full_name || meta?.full_name || dd.user?.email || "طالب رؤيا أكاديمي");
  const themeBtn = `<button data-action="theme" class="iconBtn" aria-label="${theme === "dark" ? "الوضع النهاري" : "الوضع الليلي"}" title="${theme === "dark" ? "الوضع النهاري" : "الوضع الليلي"}">${icon(theme === "dark" ? "sun" : "moon")}</button>`;
  const navGroup = (label, items) => `<div class="navGroup"><div class="navGroupLabel">${label}</div>${items.map(navBtn).join("")}</div>`;
  const nav = signedIn && data ? `
    ${navCollapsed ? "" : `<nav aria-label="أقسام لوحة الطالب">
      ${navGroup("التعلّم", SCREENS.slice(0, 4))}
      ${navGroup("حسابي", SCREENS.slice(4))}
      <div class="navGroup"><div class="navGroupLabel">الأدوات</div>
      <button data-action="editor" class="navItem">${icon("code")}<span class="navLabel">المحرر</span></button></div>
    </nav>`}
    <div class="profileCard">
      <span class="avatar" aria-hidden="true">${esc(String(profileName).trim().charAt(0) || "ر")}</span>
      <span class="profileMeta"><span class="profileName">${esc(profileName)}</span>
      <span class="profileEmail">${guest ? "وضع محلي" : esc(dd.user?.email || "")}</span></span>
      <button data-action="nav" data-screen="settings" class="iconBtn ${screen === "settings" ? "active" : ""}" aria-label="الإعدادات" title="الإعدادات">${icon("settings")}</button>
      ${themeBtn}
    </div>
    <div class="versionRow"><span dir="ltr">${esc(deps.versionLabel || "")}</span>${updateStatus ? `<span class="updateStatus">${esc(updateStatus)}</span>` : ""}</div>` : "";
  let body = "";
  if (!signedIn) {
    body = `${updateBannerHtml(true)}<div class="authShell">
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
          <h1>تسجيل الدخول</h1><div class="loginSub">حساب الطالب في رؤيا أكاديمي</div>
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
      const courseRows = activeEnrollments.slice(0, 4).map((e) => {
        const c = coursesById.get(e.course_id); if (!c) return "";
        const cp = courseProgress(e.course_id);
        return `<button data-action="courseDetail" data-id="${esc(e.course_id)}" class="listRow">
          <span class="rowMain"><span class="rowTitle">${esc(c.title_ar)}</span>
          <span class="rowMeta">${esc(c.code || "")}${cp.total ? ` · ${cp.done} من ${cp.total} درسًا` : ""}</span></span>
          ${cp.total ? `<span class="rowProgress"><span class="bar"><span style="width:${cp.pct}%"></span></span><span class="rowPct" dir="ltr">${cp.pct}%</span></span>` : ""}
          <span class="chev" aria-hidden="true">${icon("chev")}</span></button>`;
      }).join("");
      body = `
        <section class="continueCard">
          <div class="continueMain">
            <div class="kicker">${icon("play")}أكمل من حيث توقفت</div>
            ${lastCourse ? `
            <h2 class="continueTitle">${esc(lastCourse.title_ar)}</h2>
            ${lastLesson ? `<div class="continueLesson">${esc(lastLesson.title_ar)}</div>` : ""}
            ${prog && prog.total ? `<div class="continueProgress"><div class="bar"><span style="width:${prog.pct}%"></span></div>
              <span class="rowMeta">${prog.done} من ${prog.total} درسًا · <span dir="ltr">${prog.pct}%</span></span></div>` : ""}
            <button data-action="openLesson" data-slug="${esc(lastCourse.slug || "")}" data-lesson="${esc(lastLesson?.slug || "")}" class="primaryBtn inline">${icon("play")}<span>متابعة الدرس</span></button>`
            : `
            <h2 class="continueTitle">${guest ? "ابدأ من المحرر" : "لا مقررات بعد"}</h2>
            <div class="continueLesson">${guest ? "أنت في الوضع المحلي دون حساب. المحرر وملفاتك على جهازك متاحة الآن، وتسجيل الدخول اختياري من الإعدادات." : "مقرراتك ستظهر هنا فور تفعيلها، وستبدأ من آخر درس توقفت عنده."}</div>
            ${guest ? `<button data-action="editor" class="primaryBtn inline">${icon("code")}<span>فتح المحرر</span></button>` : `<button data-action="nav" data-screen="courses" class="primaryBtn inline"><span>عرض مقرراتي</span></button>`}`}
          </div>
          <div class="continueSide" aria-hidden="true"><span class="ring r1"></span><span class="ring r2"></span><span class="dot d1"></span><span class="dot d2"></span><span class="playDisc">${icon("play")}</span></div>
        </section>
        <section class="panel">
          <button data-action="nav" data-screen="schedule" class="listRow">
            <span class="rowIcon">${icon("clock")}</span>
            <span class="rowMain"><span class="rowTitle">اليوم</span>
            <span class="rowMeta">${due.length ? `${due.length} مراجعات مستحقة` : "لا مراجعات مستحقة"}</span></span>
            <span class="rowValue">${due.length}</span><span class="chev" aria-hidden="true">${icon("chev")}</span>
          </button>
          <button data-action="nav" data-screen="exams" class="listRow">
            <span class="rowIcon">${icon("target")}</span>
            <span class="rowMain"><span class="rowTitle">أقرب اختبار</span>
            <span class="rowMeta">${examDate ? esc(fmtDate(m.exam_date)) : "لم يُسجَّل موعد اختبار بعد"}</span></span>
            <span class="rowValue">${examDate && examDays !== null && examDays >= 0 ? `${examDays} يومًا` : "غير محدد"}</span><span class="chev" aria-hidden="true">${icon("chev")}</span>
          </button>
        </section>
        ${courseRows ? `<section class="panelBlock"><div class="sectionHead"><h3>مقرراتي</h3>
          <button data-action="nav" data-screen="courses" class="textBtn">عرض الكل</button></div>
          <div class="panel">${courseRows}</div></section>` : ""}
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
      if (settingsTab === "profile" && guest) {
        tabBody = `
        <div class="card">
          <div class="title">زائر — وضع محلي</div>
          <div class="muted">تستخدم التطبيق والمحرر دون حساب. سجّل الدخول اختياريًا لمزامنة مقرراتك وتقدمك.</div>
        </div>
        <div class="loginCard" style="max-width:400px">
          <label for="email">البريد الإلكتروني</label>
          <input id="email" type="email" dir="ltr" autocomplete="username" placeholder="name@example.com">
          <label for="password">كلمة المرور</label>
          <input id="password" type="password" dir="ltr" autocomplete="current-password" placeholder="••••••••">
          <button data-action="login" class="primaryBtn">تسجيل الدخول</button>
          ${googleEnabled === true ? `<button data-action="google" class="secondaryBtn">المتابعة باستخدام Google</button>` : ""}
        </div>`;
      } else if (settingsTab === "profile") {
        tabBody = `
        <div class="card">
          <div class="title">${esc(d.profile?.full_name || m.full_name || d.user?.email || "طالب رؤيا أكاديمي")}</div>
          <div class="muted" dir="ltr">${esc(d.user?.email || "")}</div>
          <div class="muted">${esc([universityName, levelLabel].filter(Boolean).join(" · ") || "الجامعة والمستوى غير مسجلين")}</div>
          <div class="muted">إعداد الحساب: ${onboarded ? "مكتمل" : "غير مكتمل"}</div>
        </div>
        <button data-action="onboarding" class="secondaryBtn inline">${onboarded ? "تعديل الجامعة والمواد" : "إكمال إعداد الحساب"}</button>`;
      } else if (settingsTab === "security") {
        tabBody = guest
          ? `<div class="row"><span>الحساب</span><span class="muted">غير مسجّل — وضع محلي</span></div>
        <button data-action="settingsTab" data-screen="profile" class="secondaryBtn inline">تسجيل الدخول اختياريًا</button>`
          : `<div class="row"><span>البريد</span><span class="muted" dir="ltr">${esc(d.user?.email || "")}</span></div>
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
  const screenTitle = signedIn && data && screen !== "settings" && screen !== "course"
    ? (SCREENS.find(([id]) => id === screen)?.[1] || "") : "";
  const headerMeta = signedIn && data ? [data.data?.university?.name_ar || meta?.university || "",
    data.data?.profile?.level ? `المستوى ${data.data.profile.level}` : (meta?.level_label || "")].filter(Boolean).join(" · ") : "";
  return `<!DOCTYPE html>
<html lang="ar" dir="rtl" data-theme="${theme}">
<head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';">
<style>
  /* Design system — measured from Linear/Vercel/Stripe/Notion product UI,
     Arabic-adjusted (see research spec 2026-12-22): 4px spacing base,
     hairline borders over shadows, accent <=10%, type 26/18/16/15/13/12. */
  :root{--green:#0B3D2E;--green2:#176B4D;--deep:#06231B;--mint:#BFE8D2;--mintTint:#E2F4E9;--signal:#1FA36B;
    --canvas:#F7F8F5;--surface:#FFFFFF;--surface2:#EEF3EE;--ink:#102018;--muted:#5A6B5E;--line:#DCE5DC;
    --field:#FFFFFF;--fieldLine:#C4D2C6;--primary:#0B3D2E;--primaryInk:#FFFFFF;--focus:#1FA36B;
    --shadowFloat:0 4px 16px rgb(16 32 24/.10)}
  html[data-theme="dark"]{--canvas:#0A120E;--surface:#111A14;--surface2:#18231B;--ink:#F2F5F2;--muted:#A7B5AA;
    --line:rgb(255 255 255/.09);--field:#0E1711;--fieldLine:rgb(255 255 255/.16);--mintTint:rgb(110 231 168/.12);
    --primary:#BFE8D2;--primaryInk:#06231B;--focus:#6EE7A8;--signal:#6EE7A8;--shadowFloat:0 4px 16px rgb(0 0 0/.4)}
  *{box-sizing:border-box}
  body{font-family:"IBM Plex Sans Arabic","Segoe UI",system-ui,sans-serif;margin:0;color:var(--ink);background:var(--canvas);font-size:15px;line-height:1.7;letter-spacing:0}
  button{font:inherit;cursor:pointer;color:inherit;background:none;border:0}
  :focus-visible{outline:2px solid var(--focus);outline-offset:2px}
  .icon{width:20px;height:20px;flex:none}
  .logoMark{width:36px;height:36px;flex:none}
  /* ---- shell layout: 260px sidebar on the physical left, RTL content, 1240px cap ---- */
  .layout{display:grid;grid-template-columns:260px minmax(0,1fr);min-height:100vh;direction:ltr}
  .layout>aside,.layout>main{direction:rtl}
  aside{background:var(--surface);border-right:1px solid var(--line);padding:16px 12px 12px;display:flex;flex-direction:column;position:sticky;top:0;height:100vh;overflow:auto}
  .brandLockup{display:flex;align-items:center;gap:10px;padding:4px 8px 16px}
  .brandName{font-size:16px;font-weight:700;line-height:1.35}
  .brandSub{font-size:9.5px;letter-spacing:.18em;color:var(--muted);font-weight:600}
  .collapseBtn{align-self:flex-start;color:var(--muted);border-radius:8px;padding:4px 8px;font-size:12px;font-weight:500;margin-bottom:8px}
  .collapseBtn:hover{background:var(--surface2);color:var(--ink)}
  nav{display:flex;flex-direction:column}
  .navGroup{display:flex;flex-direction:column;gap:2px}
  .navGroupLabel{font-size:12px;font-weight:600;color:var(--muted);padding:16px 12px 6px}
  .navGroup:first-child .navGroupLabel{padding-top:4px}
  .navItem{position:relative;display:flex;align-items:center;gap:12px;width:100%;height:44px;text-align:right;padding:0 12px;border-radius:10px;font-weight:500;font-size:15px;color:var(--ink);transition:background .12s ease}
  .navItem .icon{color:var(--muted)}
  .navItem:hover{background:var(--surface2)}
  .navItem.active{background:var(--mintTint);color:var(--green);font-weight:600}
  html[data-theme="dark"] .navItem.active{color:var(--mint)}
  .navItem.active .icon{color:var(--green2)}
  html[data-theme="dark"] .navItem.active .icon{color:var(--mint)}
  .navItem.active::before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:2px;background:var(--signal)}
  .badge{margin-inline-start:auto;background:var(--green);color:#fff;border-radius:999px;min-width:20px;height:20px;padding:0 6px;font-size:12px;font-weight:600;display:inline-flex;align-items:center;justify-content:center;font-variant-numeric:tabular-nums}
  html[data-theme="dark"] .badge{background:var(--mint);color:var(--deep)}
  .profileCard{margin-top:auto;display:flex;align-items:center;gap:8px;padding:12px 8px 4px;border-top:1px solid var(--line)}
  .avatar{width:34px;height:34px;border-radius:50%;background:var(--mintTint);color:var(--green);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:15px;flex:none}
  html[data-theme="dark"] .avatar{color:var(--mint)}
  .profileMeta{display:flex;flex-direction:column;min-width:0;flex:1}
  .profileName{font-weight:600;font-size:14px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .profileEmail{color:var(--muted);font-size:12px;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;text-align:right}
  .iconBtn{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:9px;color:var(--muted);flex:none;transition:background .12s ease}
  .iconBtn:hover{background:var(--surface2);color:var(--ink)}
  .iconBtn.active{background:var(--mintTint);color:var(--green)}
  .iconBtn .icon{width:19px;height:19px}
  .profileCard .iconBtn{width:32px;height:32px}
  .playDisc{position:absolute;inset-inline-end:64px;top:50%;transform:translateY(-50%);width:72px;height:72px;border-radius:50%;border:1px solid rgb(191 232 210/.45);background:rgb(191 232 210/.12);display:flex;align-items:center;justify-content:center;color:var(--mint)}
  .playDisc .icon{width:28px;height:28px}
  @media(max-width:1100px){.playDisc{display:none}}
  .versionRow{display:flex;gap:8px;flex-wrap:wrap;padding:6px 8px 0;color:var(--muted);font-size:11.5px}
  /* ---- update banner: visible on sign-in, guest/home, settings ---- */
  .updateBanner{display:flex;align-items:center;gap:12px;margin-bottom:16px;padding:12px 16px;border:1px solid var(--line);border-radius:14px;background:var(--mintTint);color:var(--ink)}
  body>.updateBanner,.updateBannerFloating{position:fixed;top:16px;inset-inline:16px;z-index:60;max-width:760px;margin:0 auto;box-shadow:var(--shadowFloat);background:var(--surface)}
  .updateBanner.phase-error{background:var(--surface);border-color:#D9A441}
  .updateBannerIcon{display:flex;align-items:center;justify-content:center;width:38px;height:38px;border-radius:11px;background:var(--surface);color:var(--green2);flex:none}
  html[data-theme="dark"] .updateBannerIcon{color:var(--mint)}
  .updateBannerMain{display:flex;flex-direction:column;flex:1;min-width:0;line-height:1.55}
  .updateBannerMain strong{font-size:14.5px}
  .updateBannerText{font-size:13.5px;color:var(--muted)}
  .updateBar{display:block;height:7px;margin-top:7px;border-radius:999px;background:var(--surface2);overflow:hidden}
  .updateBar span{display:block;height:100%;background:var(--signal);border-radius:999px;transition:width .35s ease-out}
  .updatePct{font-weight:700;font-variant-numeric:tabular-nums;white-space:nowrap}
  .updateBannerBtn{flex:none;height:38px;padding:0 16px;border-radius:10px;background:var(--primary);color:var(--primaryInk);font-weight:600}
  .updateBannerBtn:hover{filter:brightness(1.08)}
  main{min-width:0;padding:28px 32px 48px;max-width:1240px;width:100%;margin:0 auto}
  .pageHead{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:24px}
  .screenTitle{font-size:26px;font-weight:700;line-height:1.4;margin:0}
  .pageMeta{color:var(--muted);font-size:13px;margin-top:2px}
  .ghostBtn{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;border-radius:9px;border:1px solid var(--line);background:var(--surface);color:var(--muted)}
  .ghostBtn:hover{color:var(--ink);background:var(--surface2)}
  .ghostBtn .icon{width:18px;height:18px}
  h2{font-size:18px;font-weight:600;margin:24px 0 12px}
  h3{font-size:16px;font-weight:600;margin:0}
  /* ---- home ---- */
  .continueCard{position:relative;overflow:hidden;display:flex;border-radius:16px;background:linear-gradient(120deg,var(--green2),var(--green) 58%,var(--deep));color:#EDF6F0;margin-bottom:20px}
  .continueMain{position:relative;z-index:1;padding:24px 28px;max-width:620px}
  .kicker{display:flex;align-items:center;gap:8px;color:var(--mint);font-weight:600;font-size:13px}
  .kicker .icon{width:16px;height:16px}
  .continueTitle{font-size:22px;font-weight:700;line-height:1.45;margin:10px 0 2px}
  .continueLesson{color:var(--mint);font-size:15px}
  .continueProgress{display:flex;align-items:center;gap:12px;margin-top:16px;max-width:420px}
  .continueProgress .rowMeta{color:#D6F0E1;white-space:nowrap}
  .continueCard .primaryBtn{background:var(--mint);color:var(--deep)}
  .continueCard .primaryBtn:hover{background:#FFFFFF}
  .continueSide{position:absolute;inset:0;pointer-events:none}
  .ring{position:absolute;border:1px solid rgb(191 232 210/.25);border-radius:50%}
  .continueSide .r1{width:300px;height:300px;inset-inline-end:-90px;top:-130px}
  .continueSide .r2{width:190px;height:190px;inset-inline-end:-30px;top:-70px;border-color:rgb(191 232 210/.4)}
  .dot{position:absolute;border-radius:50%;background:var(--mint)}
  .continueSide .d1{width:9px;height:9px;inset-inline-end:76px;top:44px}
  .continueSide .d2{width:6px;height:6px;inset-inline-end:140px;top:96px;background:var(--signal)}
  .panel{background:var(--surface);border:1px solid var(--line);border-radius:16px;overflow:hidden}
  .panelBlock{margin-top:28px}
  .sectionHead{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}
  .textBtn{color:var(--green2);font-weight:600;font-size:13.5px;padding:4px 6px;border-radius:8px}
  html[data-theme="dark"] .textBtn{color:var(--mint)}
  .textBtn:hover{background:var(--surface2)}
  .listRow{display:flex;align-items:center;gap:14px;width:100%;min-height:60px;text-align:right;padding:12px 20px;border-bottom:1px solid var(--line);transition:background .12s ease}
  .listRow:last-child{border-bottom:0}
  .listRow:hover{background:var(--surface2)}
  .rowIcon{display:inline-flex;align-items:center;justify-content:center;width:40px;height:40px;border-radius:12px;background:var(--mintTint);color:var(--green);flex:none}
  html[data-theme="dark"] .rowIcon{color:var(--mint)}
  .rowMain{display:flex;flex-direction:column;min-width:0;flex:1}
  .rowTitle{font-weight:600;font-size:15px;line-height:1.5}
  .rowMeta{color:var(--muted);font-size:13px;line-height:1.6}
  .rowValue{font-weight:700;font-size:16px;font-variant-numeric:tabular-nums;white-space:nowrap}
  .rowProgress{display:flex;align-items:center;gap:10px;width:180px;flex:none}
  .rowPct{font-size:13px;font-weight:600;font-variant-numeric:tabular-nums;white-space:nowrap}
  .chev{color:var(--muted);flex:none;display:inline-flex}.chev .icon{width:18px;height:18px}
  .bar{height:8px;border-radius:999px;background:var(--surface2);overflow:hidden;flex:1}
  .bar span{display:block;height:100%;background:var(--signal);border-radius:999px;transition:width .4s ease-out}
  .continueCard .bar{background:rgb(191 232 210/.25)}
  .continueCard .bar span{background:var(--mint)}
  /* ---- generic surfaces ---- */
  .card{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:20px;margin:0 0 16px}
  .title{font-weight:600;font-size:16px;margin-bottom:4px}
  .muted{color:var(--muted);font-size:13px;line-height:1.7}
  .emptyState{background:var(--surface);border:1px dashed var(--line);border-radius:16px;padding:32px 24px;text-align:center;font-size:15px;color:var(--muted)}
  .error{color:#B42318;line-height:1.8}
  html[data-theme="dark"] .error{color:#FF8A8A}
  .stateCard{background:var(--surface);border:1px solid var(--line);border-radius:16px;padding:28px}
  .primaryBtn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:44px;padding:0 22px;border-radius:11px;background:var(--primary);color:var(--primaryInk);font-weight:600;font-size:15px;transition:background .12s ease}
  .primaryBtn:hover{background:var(--green2);color:#FFFFFF}
  html[data-theme="dark"] .primaryBtn:hover{background:#FFFFFF;color:var(--deep)}
  .primaryBtn .icon{width:17px;height:17px}
  .primaryBtn.inline{margin-top:18px}
  .secondaryBtn{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:40px;padding:0 18px;border:1px solid var(--line);border-radius:11px;background:var(--surface);color:var(--ink);font-weight:600;font-size:14px;transition:background .12s ease}
  .secondaryBtn:hover{background:var(--surface2)}
  .secondaryBtn.inline{margin:16px 0 0 8px}
  button.mini{display:inline-flex;align-items:center;height:32px;padding:0 14px;font-size:13px;border:1px solid var(--line);border-radius:9px;background:var(--surface);font-weight:600;flex:none}
  button.mini:hover{background:var(--surface2)}
  button:disabled{opacity:.5;cursor:default}
  .row{display:flex;justify-content:space-between;align-items:center;gap:12px;min-height:52px;padding:10px 4px;border-bottom:1px solid var(--line);font-size:15px}
  .tabs{flex-direction:row;flex-wrap:wrap;gap:4px;margin-bottom:20px;border-bottom:1px solid var(--line);padding-bottom:0}
  .tab{padding:9px 14px;font-weight:500;font-size:14.5px;color:var(--muted);border-bottom:2px solid transparent;margin-bottom:-1px}
  .tab:hover{color:var(--ink)}
  .tab.active{color:var(--green);font-weight:600;border-bottom-color:var(--signal)}
  html[data-theme="dark"] .tab.active{color:var(--mint)}
  .fieldLabel{display:block;font-weight:500;font-size:13px;margin:16px 0 8px}
  .textInput{display:block;width:100%;max-width:520px;height:44px;padding:0 14px;border:1px solid var(--fieldLine);border-radius:11px;background:var(--field);color:var(--ink);font:inherit}
  .textInput:focus{border-color:var(--focus);outline:2px solid var(--mintTint)}
  /* ---- sign-in: centered 400px form, quiet brand panel ---- */
  .authShell{display:grid;grid-template-columns:1fr 1fr;min-height:100vh}
  .brandPanel{position:relative;overflow:hidden;background:linear-gradient(155deg,var(--green2),var(--green) 55%,var(--deep));color:#EDF6F0;padding:48px;display:flex;align-items:center}
  .brandInner{position:relative;z-index:1;width:100%;max-width:480px;margin:0 auto}
  .brandPanel .brandName{font-size:20px}
  .brandPanel .logoMark{width:44px;height:44px}
  .brandPanel .brandSub{color:var(--mint)}
  .codeWindow{margin-top:36px;background:rgb(4 24 17/.66);border:1px solid rgb(191 232 210/.28);border-radius:14px;overflow:hidden;transition:transform .2s ease-out}
  .codeBar{display:flex;align-items:center;gap:7px;padding:10px 14px;border-bottom:1px solid rgb(191 232 210/.16)}
  .codeBar span{width:10px;height:10px;border-radius:50%;background:rgb(191 232 210/.35)}
  .codeBar span:first-child{background:var(--signal)}
  .codeBar em{margin-inline-start:auto;font-style:normal;font-family:Consolas,ui-monospace,monospace;font-size:12px;color:var(--mint)}
  .typedCode{margin:0;padding:18px 20px;min-height:152px;font-family:Consolas,"Cascadia Code",ui-monospace,monospace;font-size:13.5px;line-height:1.8;color:#D6F0E1;white-space:pre-wrap;text-align:left}
  .caret{display:inline-block;width:7px;height:16px;background:var(--mint);vertical-align:-3px;animation:blink 1s steps(1) infinite}
  @keyframes blink{50%{opacity:0}}
  .orbit{position:absolute;inset:0;pointer-events:none}
  .orbit .r1{width:440px;height:440px;inset-inline-end:-170px;top:-180px}
  .orbit .r2{width:280px;height:280px;inset-inline-end:-90px;top:-100px;border-color:rgb(191 232 210/.4)}
  .orbit .d1{width:11px;height:11px;inset-inline-end:112px;top:62px}
  .orbit .d2{width:7px;height:7px;inset-inline-end:200px;top:140px;background:var(--signal)}
  .orbit .d3{width:8px;height:8px;inset-inline-start:52px;bottom:76px;opacity:.7}
  .formPanel{display:flex;align-items:center;justify-content:center;padding:40px 32px;background:var(--canvas)}
  .loginCard{width:100%;max-width:400px}
  .formLogo{display:none;margin-bottom:16px}
  .formLogo .logoMark{width:44px;height:44px}
  .loginCard h1{font-size:24px;font-weight:700;line-height:1.45;margin:0}
  .loginSub{color:var(--muted);font-size:14px;margin-top:4px}
  .loginCard label{display:block;font-weight:500;font-size:13px;margin:18px 0 8px}
  .loginCard input{display:block;width:100%;height:48px;padding:0 14px;border:1px solid var(--fieldLine);border-radius:11px;background:var(--field);color:var(--ink);font:inherit;font-size:15px;text-align:left;transition:border-color .12s ease}
  .loginCard input::placeholder{color:var(--muted)}
  .loginCard input:focus{border-color:var(--focus);outline:2px solid var(--mintTint);outline-offset:0}
  .loginCard .primaryBtn{width:100%;height:48px;margin-top:24px}
  .loginCard .secondaryBtn{width:100%;height:48px;margin-top:12px}
  .formTheme{margin-top:28px;display:flex;justify-content:center}
  @media(max-width:1100px){.profileEmail{display:none}.profileCard{gap:6px}.profileCard .iconBtn{width:30px;height:30px}.layout{grid-template-columns:220px minmax(0,1fr)}main{padding:24px 24px 40px}.rowProgress{width:120px}}
  @media(max-width:900px){.authShell{grid-template-columns:1fr}.brandPanel{display:none}.formLogo{display:block}.layout{grid-template-columns:1fr}aside{position:static;height:auto}main{padding:24px 20px 40px}.rowProgress{display:none}}
  @media(prefers-reduced-motion:reduce){.caret{animation:none}.codeWindow,.bar span{transition:none}}
</style></head>
<body>
${signedIn ? `<div class="layout">
<aside>
  <div class="brandLockup">${LOGO_SVG}<div><div class="brandName">رؤيا أكاديمي</div><div class="brandSub" dir="ltr">RUYA ACADEMY</div></div></div>
  <button data-action="toggleNav" class="collapseBtn" aria-expanded="${navCollapsed ? "false" : "true"}">${navCollapsed ? "إظهار القائمة" : "طيّ القائمة"}</button>
  ${nav}
</aside>
<main>${updateBannerHtml()}${screenTitle ? `<header class="pageHead"><div><h2 class="screenTitle">${esc(screenTitle)}</h2>${screen === "home" && headerMeta ? `<div class="pageMeta">${esc(headerMeta)}</div>` : ""}</div><button data-action="refresh" class="ghostBtn" aria-label="تحديث" title="تحديث">${icon("refresh")}</button></header>` : ""}${body}</main>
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

// Guest/local mode: no sign-in gate. The app opens straight to the
// dashboard with honest empty local data; sign-in is optional later
// from settings/profile and only then loads the student's real data.
function guestState(googleEnabled) {
  return {
    signedIn: true, guest: true, googleEnabled,
    data: { data: {
      profile: { full_name: "زائر" }, user: { email: "" },
      enrollments: [], courses: [], lessons: [], progress: [],
      mastery: [], attempts: [], quizzes: [], notifications: [],
      tickets: [], orders: [], certificates: [], lessonCounts: {},
    } },
    exams: [], examsError: false, files: [], filesError: false, meta: {},
  };
}

async function refreshDashboard() {
  try {
    const savedTheme = await deps.store.get("state:ruya.theme");
    if (savedTheme === "dark" || savedTheme === "light") theme = savedTheme;
  } catch { /* default light */ }
  const token = await accessToken();
  let googleEnabled = null;
  try { googleEnabled = (await platformConfig()).googleEnabled; } catch { /* honest unknown */ }
  if (!token) return render(guestState(googleEnabled));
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
      return render(guestState(googleEnabled));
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
    case "restartUpdate": return deps.restartUpdate && deps.restartUpdate();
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
    // Accepts the structured updater state (or a legacy string).
    // No full re-render: main.cjs swaps #updateBanner in place via
    // getUpdateBannerHtml(), so typed sign-in input / scroll survive
    // progress ticks. The stored state also renders into the next
    // full page (sign-in, guest/home, settings) automatically.
    setUpdateStatus(state) {
      if (typeof state === "string" || !state) {
        updateState = { text: state || "", phase: state ? "checking" : "idle", progress: null, version: null, pending: false };
      } else {
        updateState = { progress: null, version: null, pending: false, ...state };
      }
      updateStatus = updateState.text || "";
    },
    getUpdateBannerHtml(floating) { return updateBannerHtml(Boolean(floating)); },
    getUpdateState() { return { ...updateState }; },
    onMessage,
    handleUri,
    _test: { dashboardHtml, updateBannerHtml, setUpdateState: (st) => { updateState = { ...updateState, ...st }; updateStatus = updateState.text || ""; } },
  };
}
module.exports = { init };
