// Ruya Academy dashboard (built-in extension).
//
// The desktop app is layered: this dashboard is the student's home
// (courses, progress, lessons, orders, support, settings — same platform
// APIs as the web), and the editor is a separate section opened on demand.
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

function dashboardHtml(state) {
  const { signedIn, googleEnabled, data, error } = state;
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
    const coursesById = new Map((d.courses || []).map((c) => [c.id, c]));
    const progressByCourse = new Map();
    for (const p of d.progress || []) {
      const entry = progressByCourse.get(p.course_id) || { done: 0, total: 0 };
      entry.total += 1;
      if (p.completed_at) entry.done += 1;
      progressByCourse.set(p.course_id, entry);
    }
    const courseRows = (d.enrollments || []).map((e) => {
      const course = coursesById.get(e.course_id);
      const total = (d.lessonCounts || {})[e.course_id] || 0;
      const done = (progressByCourse.get(e.course_id) || {}).done || 0;
      const pct = total ? Math.round((done / total) * 100) : 0;
      return `<div class="card">
        <div class="title">${esc(course?.title_ar || "مادة")}</div>
        <div class="muted">${esc(course?.code || "")} · ${esc(e.status || "")}</div>
        <div class="bar"><span style="width:${pct}%"></span></div>
        <div class="muted">${done} من ${total} درسًا (${pct}٪)</div>
        <button data-action="openCourse" data-slug="${esc(course?.slug || "")}" class="secondary">فتح المادة</button>
      </div>`;
    }).join("");
    const lessonRows = (d.lessons || []).slice(0, 8).map((l) =>
      `<div class="row"><span>${esc(l.title_ar)}</span></div>`).join("");
    const orderRows = (d.orders || []).slice(0, 8).map((o) =>
      `<div class="row"><span>${esc(coursesById.get(o.course_id)?.title_ar || "طلب")}</span><span class="muted">${esc(o.total_sar)} ر.س · ${esc(o.status)}</span></div>`).join("");
    const ticketRows = (d.tickets || []).slice(0, 8).map((t) =>
      `<div class="row"><span>${esc(t.subject)}</span><span class="muted">${esc(t.status)}</span></div>`).join("");
    const notifRows = (d.notifications || []).slice(0, 5).map((n) =>
      `<div class="row"><span>${esc(n.title_ar)}</span></div>`).join("");
    body = `
      <div class="card">
        <div class="title">${esc(d.profile?.full_name || d.user?.email || "طالب رؤيا أكاديمي")}</div>
        <div class="muted">${esc(d.university?.name_ar || "")}${d.profile?.level ? ` · المستوى ${esc(d.profile.level)}` : ""}</div>
      </div>
      <button data-action="editor">فتح المحرر</button>
      <h2>موادي</h2>
      ${courseRows || '<p class="muted">لا توجد مواد مسجلة بعد.</p>'}
      <h2>دروس تابعتها</h2>
      ${lessonRows || '<p class="muted">لم تبدأ أي درس بعد.</p>'}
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
  button:disabled{opacity:.5;cursor:default}
  .card{border:1px solid var(--vscode-panel-border);border-radius:14px;padding:12px;margin:8px 0}
  .title{font-weight:800;margin-bottom:4px}
  .bar{height:6px;border-radius:999px;background:var(--vscode-panel-border);margin:8px 0;overflow:hidden}
  .bar span{display:block;height:100%;background:#22c55e}
  .row{display:flex;justify-content:space-between;gap:8px;padding:7px 0;border-bottom:1px solid var(--vscode-panel-border);font-size:12px}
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
    vscode.postMessage({ action: button.dataset.action, slug: button.dataset.slug || null });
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
    const { status, json } = await api("/api/dashboard");
    if (status === 401) {
      await clearSession();
      return render({ signedIn: false, googleEnabled });
    }
    if (status !== 200) throw new Error(`تعذر تحميل اللوحة (${status}).`);
    await render({ signedIn: true, googleEnabled, data: json });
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
    case "settings":
      return vscode.env.openExternal(vscode.Uri.parse(`${platformUrl()}/dashboard`));
    case "openCourse":
      if (message.slug) {
        return vscode.env.openExternal(
          vscode.Uri.parse(`${platformUrl()}/courses/${encodeURIComponent(message.slug)}`),
        );
      }
      return undefined;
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
    vscode.commands.registerCommand("ruya.signIn", signInEmail),
    vscode.commands.registerCommand("ruya.signInGoogle", signInBrowser),
    vscode.commands.registerCommand("ruya.signOut", async () => {
      await clearSession();
      await refreshDashboard();
    }),
    vscode.commands.registerCommand("ruya.refreshDashboard", refreshDashboard),
  );
}

function deactivate() {}

module.exports = { activate, deactivate };
