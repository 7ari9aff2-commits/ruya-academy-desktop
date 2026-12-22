// Ruya Academy shell: the dashboard IS the application window.
// The editor (full Code-OSS workbench) is one section inside it: its
// window is embedded (Win32 SetParent) into the shell content area,
// beside the dashboard sidebar. The workbench never hosts the dashboard.
"use strict";
const { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, Notification } = require("electron");
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const SIDEBAR_WIDTH = 268;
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
  // RTL: dashboard sidebar sits on the right; editor fills the rest.
  return { x: 0, y: 0, w: Math.max(200, w - SIDEBAR_WIDTH), h };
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
// (right, RTL) with back navigation; editor window fills the rest.
function renderShellChrome() {
  const html = `<!DOCTYPE html><html lang="ar" dir="rtl"><head><meta charset="UTF-8">
<style>body{font-family:system-ui,sans-serif;margin:0;background:#0a1f18;color:#e8f3ee}
aside{position:fixed;top:0;right:0;width:${SIDEBAR_WIDTH}px;height:100vh;padding:28px 20px;box-sizing:border-box;background:#0b3d2e}
h1{font-size:17px;margin:0 0 22px}button{display:block;width:100%;margin:8px 0;padding:10px 12px;border:0;border-radius:999px;background:rgba(255,255,255,.14);color:#fff;font-weight:700;cursor:pointer;text-align:right}
button.active{background:#bfe8d2;color:#06231b}</style></head><body>
<aside><h1>رؤيا أكاديمي</h1>
<button data-action="backDashboard">لوحة الطالب</button>
<button class="active">المحرر</button>
</aside>
<script>document.addEventListener('click',e=>{const b=e.target.closest('button[data-action]');if(b)window.ruya.postMessage({action:b.dataset.action})});</script>
</body></html>`;
  win.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(html));
}

function createWindow() {
  win = new BrowserWindow({
    width: 1440, height: 900, title: "رؤيا أكاديمي",
    backgroundColor: "#0a1f18",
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
      onStatus: (text) => { if (dashboard) dashboard.setUpdateStatus(text); },
    });
  } catch (err) { log("updater init failed", err.message); }

  dashboard = require("./dashboard.cjs").init({
    store,
    versionLabel: versionLabel(),
    checkForUpdates: () => updater && updater.checkForUpdates(true),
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
