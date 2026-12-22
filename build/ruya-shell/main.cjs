// Ruya Academy shell: the dashboard IS the application window.
// The editor (full Code-OSS workbench) is one section inside it: its
// window is embedded (Win32 SetParent) into the shell content area,
// beside the dashboard sidebar. The workbench never hosts the dashboard.
"use strict";
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, Notification } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const SIDEBAR_WIDTH = 260;
let win = null;
let mode = "dashboard"; // dashboard | editor
let editorProc = null;
let embedHelper = null;
let embedReady = false;
let dashboard = null;

app.setPath("userData", path.join(app.getPath("appData"), "Ruya Academy Shell"));
if (!app.requestSingleInstanceLock()) {
  app.quit();
}

function log(...args) {
  try {
    fs.appendFileSync(
      path.join(app.getPath("userData"), "shell.log"),
      `${new Date().toISOString()} ${args.join(" ")}\n`,
    );
  } catch { /* ignore */ }
}

// Distinct per-release label (desktop-vN) injected by CI into
// product.json; shown in dashboard settings so the user can see exactly
// which desktop release they are on.
function versionLabel() {
  try {
    const product = JSON.parse(fs.readFileSync(path.resolve(__dirname, "..", "..", "product.json"), "utf8"));
    return product.ruyaDesktopTag || `desktop-${String(product.commit || "unknown").slice(0, 7)}`;
  } catch { return "desktop-unknown"; }
}

// ---- session store (safeStorage-encrypted file) ----
function storeFile() { return path.join(app.getPath("userData"), "session.json"); }
function readStore() {
  try {
    const raw = JSON.parse(fs.readFileSync(storeFile(), "utf8"));
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      out[k] = v && v.enc && safeStorage.isEncryptionAvailable()
        ? safeStorage.decryptString(Buffer.from(v.enc, "base64"))
        : v?.plain;
    }
    return out;
  } catch { return {}; }
}
function writeStore(obj) {
  const raw = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined) continue;
    raw[k] = safeStorage.isEncryptionAvailable()
      ? { enc: safeStorage.encryptString(String(v)).toString("base64") }
      : { plain: String(v) };
  }
  fs.mkdirSync(path.dirname(storeFile()), { recursive: true });
  fs.writeFileSync(storeFile(), JSON.stringify(raw), { mode: 0o600 });
}
const store = {
  async get(key) { return readStore()[key]; },
  async set(key, value) { const o = readStore(); o[key] = value; writeStore(o); },
  async delete(key) { const o = readStore(); delete o[key]; writeStore(o); },
};

// ---- editor embedding ----
function contentRect() {
  const [w, h] = win.getContentSize();
  // Sidebar sits on the physical left; editor fills the rest.
  return { x: SIDEBAR_WIDTH, y: 0, w: Math.max(200, w - SIDEBAR_WIDTH), h };
}
function embedSend(line) {
  if (embedHelper && !embedHelper.killed) embedHelper.stdin.write(line + "\n");
}
function startEmbedHelper() {
  if (embedHelper) return;
  embedHelper = spawn("powershell.exe", [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
    "-File", path.join(__dirname, "embed.ps1"),
  ], { windowsHide: true });
  embedHelper.stdout.on("data", (d) => log("embed:", String(d).trim()));
  embedHelper.stderr.on("data", (d) => log("embed-err:", String(d).trim()));
  embedHelper.on("exit", () => { embedHelper = null; embedReady = false; });
}
function shellHwnd() {
  const buf = win.getNativeWindowHandle();
  return buf.length >= 8 ? buf.readBigInt64LE(0).toString() : String(buf.readInt32LE(0));
}
function editorUserDataDir() {
  return path.join(app.getPath("appData"), "Ruya Academy");
}
function openEditor(filePath) {
  mode = "editor";
  renderShellChrome();
  if (!editorProc || editorProc.killed) {
    const args = ["--ruya-editor", `--user-data-dir=${editorUserDataDir()}`];
    if (filePath) args.push(filePath);
    editorProc = spawn(process.execPath, args, {
      detached: false, windowsHide: false,
      env: { ...process.env, RUYA_EDITOR_SECTION: "1" },
    });
    log("editor spawned pid", editorProc.pid);
    editorProc.on("exit", () => { editorProc = null; embedReady = false; if (mode === "editor") showDashboard(); });
    startEmbedHelper();
    const r = contentRect();
    embedSend(`embed ${editorProc.pid} ${shellHwnd()} ${r.x} ${r.y} ${r.w} ${r.h}`);
    embedReady = true;
  } else {
    if (filePath) {
      spawn(process.execPath, ["--ruya-editor", `--user-data-dir=${editorUserDataDir()}`, filePath], {
        detached: true, env: { ...process.env, RUYA_EDITOR_SECTION: "1" },
      });
    }
    const r = contentRect();
    embedSend(`move ${r.x} ${r.y} ${r.w} ${r.h}`);
    embedSend("show");
  }
}
function showDashboard() {
  mode = "dashboard";
  embedSend("hide");
  if (dashboard) dashboard.refresh();
}

// Shell chrome shown while the editor section is open: dashboard sidebar
// (physical left, RTL content) with back navigation; editor fills the rest.
function renderShellChrome() {
  const html = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8">
<style>body{font-family:"IBM Plex Sans Arabic","Segoe UI",system-ui,sans-serif;margin:0;background:#F7F8F5;color:#102018}
aside{position:fixed;top:0;left:0;width:${SIDEBAR_WIDTH}px;height:100vh;padding:16px 12px;box-sizing:border-box;background:#FFFFFF;border-right:1px solid #DCE5DC}
.brandLockup{display:flex;align-items:center;gap:10px;padding:4px 8px 16px}
.logoMark{width:36px;height:36px}
.brandName{font-size:16px;font-weight:700;line-height:1.35}
.brandSub{font-size:9.5px;letter-spacing:.18em;color:#5A6B5E;font-weight:600}
.groupLabel{font-size:12px;font-weight:600;color:#5A6B5E;padding:16px 12px 6px}
button{position:relative;display:flex;align-items:center;gap:12px;width:100%;height:44px;margin:2px 0;padding:0 12px;border:0;border-radius:10px;background:transparent;color:#102018;font-weight:500;font-size:15px;cursor:pointer;text-align:right;font-family:inherit}
button svg{width:20px;height:20px;color:#5A6B5E;flex:none}
button:hover{background:#EEF3EE}
button.active{background:#E2F4E9;color:#0B3D2E;font-weight:600}
button.active svg{color:#176B4D}
button.active::before{content:"";position:absolute;left:0;top:12px;bottom:12px;width:3px;border-radius:2px;background:#1FA36B}
.updateBanner{margin-top:16px;padding:12px;border:1px solid #DCE5DC;border-radius:14px;background:#E2F4E9;font-size:13px;line-height:1.6}
.updateBanner[hidden]{display:none}
.updateBanner strong{display:block;font-size:14px}
.updateBannerText{color:#5A6B5E}
.updateBar{display:block;height:7px;margin-top:7px;border-radius:999px;background:#EEF3EE;overflow:hidden}
.updateBar span{display:block;height:100%;background:#1FA36B}
.updateBannerBtn{width:auto;height:36px;margin-top:10px;padding:0 14px;background:#0B3D2E;color:#FFFFFF;justify-content:center;font-weight:600}
.updateBannerIcon,.updatePct{display:none}
:focus-visible{outline:2px solid #1FA36B;outline-offset:2px}</style></head><body>
<aside><div class="brandLockup"><svg class="logoMark" viewBox="0 0 64 64" role="img" aria-label="رؤيا أكاديمي"><defs><linearGradient id="lgf" x1="8" y1="4" x2="56" y2="60" gradientUnits="userSpaceOnUse"><stop stop-color="#176B4D"/><stop offset=".55" stop-color="#0B3D2E"/><stop offset="1" stop-color="#06231B"/></linearGradient><linearGradient id="lgo" x1="14" y1="12" x2="50" y2="54" gradientUnits="userSpaceOnUse"><stop stop-color="#BFE8D2"/><stop offset="1" stop-color="#22C55E"/></linearGradient></defs><rect x="2" y="2" width="60" height="60" rx="16" fill="url(#lgf)"/><rect x="2.75" y="2.75" width="58.5" height="58.5" rx="15.25" fill="none" stroke="#BFE8D2" stroke-opacity=".45" stroke-width="1.5"/><path d="M13 21.5 32 12l19 9.5-19 9.5z" fill="url(#lgo)"/><path d="M46 25v8" stroke="#BFE8D2" stroke-width="3" stroke-linecap="round"/><circle cx="46" cy="36" r="3" fill="#BFE8D2"/><circle cx="23.5" cy="36" r="8" fill="#fff"/><circle cx="40.5" cy="36" r="8" fill="#fff"/><circle cx="23.5" cy="36.5" r="3.6" fill="#06231B"/><circle cx="40.5" cy="36.5" r="3.6" fill="#06231B"/><circle cx="22.2" cy="35.1" r="1.2" fill="#fff"/><circle cx="39.2" cy="35.1" r="1.2" fill="#fff"/><path d="M32 47c-4.8-3.2-10.2-4.3-16-3.4v10.2c5.8-.9 11.2.2 16 3.4 4.8-3.2 10.2-4.3 16-3.4V43.6c-5.8-.9-11.2.2-16 3.4Z" fill="url(#lgo)"/><path d="M32 47v10.2" stroke="#06231B" stroke-width="2" stroke-linecap="round"/></svg><div><div class="brandName">رؤيا أكاديمي</div><div class="brandSub" dir="ltr">RUYA ACADEMY</div></div></div>
<div class="groupLabel">الأدوات</div>
<button data-action="backDashboard"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 11 12 4l8 7"/><path d="M6 10v10h12V10"/><path d="M10 20v-6h4v6"/></svg><span>لوحة الطالب</span></button>
<button class="active" aria-current="page"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m8 7-5 5 5 5M16 7l5 5-5 5"/></svg><span>المحرر</span></button>
<div id="updateBanner" hidden></div></aside>
<script>document.addEventListener('click',e=>{const b=e.target.closest('button[data-action]');if(b)window.ruya.postMessage({action:b.dataset.action})});</script>
</body></html>`;
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, title: "رؤيا أكاديمي",
    backgroundColor: "#F6F7F2",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true, nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  const onResize = () => {
    if (mode === "editor" && embedReady) {
      const r = contentRect();
      embedSend(`move ${r.x} ${r.y} ${r.w} ${r.h}`);
    }
  };
  win.on("resize", onResize);
  win.on("move", onResize);
  win.on("closed", () => {
    if (editorProc && !editorProc.killed) editorProc.kill();
    embedSend("quit");
    win = null;
  });

  // Delta updater hosted by the shell (dashboard is the app, so updates
  // arrive even if the editor section is never opened). It checks
  // immediately on startup and reports progress visibly: taskbar
  // progress bar, system notification, and a status line in the
  // dashboard (settings > التحديثات, plus a manual check button there).
  let updater = null;
  try {
    updater = require("./updater.cjs").init({
      appRoot: path.resolve(__dirname, "..", ".."),
      showMessage: async (text, ...choices) => {
        const { response } = await dialog.showMessageBox(win, { message: text, buttons: choices.length ? choices : ["حسنًا"] });
        return choices[response];
      },
      showError: (text) => dialog.showErrorBox("رؤيا أكاديمي", text),
      quit: () => app.quit(),
      log,
      notify: (title, body) => {
        try {
          if (Notification.isSupported()) new Notification({ title, body }).show();
        } catch { /* ignore */ }
      },
      setProgress: (fraction) => { if (win) win.setProgressBar(fraction); },
      onStatus: (state) => {
        if (!dashboard) return;
        dashboard.setUpdateStatus(state);
        // Swap the banner in place on the CURRENT screen (sign-in,
        // guest/home, settings, editor chrome) without a re-render,
        // so progress is visible everywhere and typed input survives.
        if (win && !win.isDestroyed()) {
          const html = dashboard.getUpdateBannerHtml(false);
          win.webContents.executeJavaScript(
            `(() => { const el = document.getElementById('updateBanner');` +
            ` if (!el) return false; el.outerHTML = ${JSON.stringify(html)}; return true; })()`,
          ).catch(() => { /* page mid-navigation; next render carries it */ });
        }
      },
    });
  } catch (err) { log("updater init failed", err.message); }

  dashboard = require("./dashboard.cjs").init({
    store,
    versionLabel: versionLabel(),
    checkForUpdates: () => updater && updater.checkForUpdates(true),
    restartUpdate: () => updater && updater.restartNow(),
    render(html) { if (mode === "dashboard" && win) win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html)); },
    openEditor,
    showDashboard,
    openExternal: (url) => shell.openExternal(url),
    showMessage: async (text, ...choices) => {
      if (!choices.length) { dialog.showMessageBox(win, { message: text }); return undefined; }
      const { response } = await dialog.showMessageBox(win, { message: text, buttons: choices });
      return choices[response];
    },
    showError: (text) => dialog.showErrorBox("رؤيا أكاديمي", text),
    prompt: async () => undefined, // forms in dashboard collect input
    toggleTheme: () => dashboard && dashboard.refresh(),
  });
  // Replay any updater status emitted before the dashboard existed
  // (e.g. a restored pending update) so the first render shows it.
  if (updater && updater.getStatusState) dashboard.setUpdateStatus(updater.getStatusState());
  dashboard.refresh();
  log("shell started", versionLabel(), "argv", process.argv.slice(1).join(" "));

  const fileArg = process.argv.slice(1).find((a) =>
    !a.startsWith("-") && !a.startsWith("ruya://") && fs.existsSync(a));
  if (process.argv.includes("--ruya-open-editor") || fileArg) {
    setTimeout(() => openEditor(fileArg), 2500);
  }
}

app.on("second-instance", (_event, argv) => {
  const url = argv.find((a) => a.startsWith("ruya://"));
  if (url && dashboard) dashboard.handleUri(url);
  if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});
app.setAsDefaultProtocolClient("ruya");
app.whenReady().then(createWindow);
app.on("window-all-closed", () => app.quit());
ipcMain.on("ruya:message", async (_event, message) => {
  log("message", message.action);
  if (message.action === "backDashboard") return showDashboard();
  if (dashboard) await dashboard.onMessage(message);
});
module.exports = {};
