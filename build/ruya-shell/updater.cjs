// Ruya delta updater hosted by the shell window.
"use strict";
const fs = require("fs");
const path = require("path");
const https = require("https");
const http = require("http");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

function init(deps) {
const vscode = {
  env: { appRoot: deps.appRoot },
  window: {
    showInformationMessage: (t, ...c) => deps.showMessage(t, ...c),
    showErrorMessage: (t) => deps.showError(t),
  },
  workspace: { getConfiguration: () => ({ get: (k, d) => d }) },
  commands: { executeCommand: async (cmd) => { if (cmd === "workbench.action.quit") deps.quit(); },
    registerCommand: () => ({ dispose() {} }) },
};

const PLATFORM = "win32-x64";
const QUALITY = "stable";
let pending = null; // { mode, stagingDir, version, targetCommit, fromCommit, installer? }
let checking = false;
let statusText = "";
let statusState = { text: "", phase: "idle", progress: null, version: null, pending: false };
let retryTimer = null;
let retryCount = 0;
let quittingForUpdate = false;

// Structured status: the shell renders this as a banner on EVERY screen
// (sign-in, guest/home, settings, editor chrome), not only in settings.
// phase: idle|checking|available|downloading|staging|ready|error|uptodate
function setStatus(text, phase = "idle", progress = null, version = null) {
  statusText = text;
  statusState = { text, phase, progress, version, pending: Boolean(pending) };
  try { deps.onStatus && deps.onStatus({ ...statusState }); } catch { /* ignore */ }
  try { deps.log && deps.log("update:", `[${phase}]`, text); } catch { /* ignore */ }
}
function notify(title, body) {
  try { deps.notify && deps.notify(title, body); } catch { /* ignore */ }
}
function setProgress(fraction) {
  try { deps.setProgress && deps.setProgress(fraction); } catch { /* ignore */ }
}
function currentLabel() {
  const info = productInfo();
  return info.desktopTag || `desktop-${String(info.commit).slice(0, 7)}`;
}
function descriptorLabel(descriptor) {
  return descriptor.desktopTag || descriptor.version || "جديد";
}

function productInfo() {
  try {
    const raw = fs.readFileSync(path.join(vscode.env.appRoot, "product.json"), "utf8");
    const product = JSON.parse(raw);
    return {
      commit: product.commit || "unknown",
      version: product.version || "0.0.0",
      // Distinct per-release label (desktop-vN) injected by CI into
      // product.json; product.version alone (1.152.0) is identical for
      // every desktop release and tells the user nothing.
      desktopTag: product.ruyaDesktopTag || null,
    };
  } catch {
    return { commit: "unknown", version: "0.0.0", desktopTag: null };
  }
}

function installDir() {
  // appRoot = <install>/resources/app
  return path.resolve(vscode.env.appRoot, "..", "..");
}

function mainExe() {
  const dir = installDir();
  const candidates = fs
    .readdirSync(dir)
    .filter((n) => n.toLowerCase().endsWith(".exe") && !n.toLowerCase().startsWith("unins"))
    .map((n) => ({ n, size: fs.statSync(path.join(dir, n)).size }))
    .sort((a, b) => b.size - a.size);
  return candidates.length ? path.join(dir, candidates[0].n) : null;
}

function stagingRoot() {
  const base =
    process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE || ".", "AppData", "Local");
  return path.join(base, "RuyaAcademy", "updates");
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    // ROOT CAUSE of every stranded delta (proven in CI run 51180071001):
    // Electron patches fs so any path ending in .asar is a virtual
    // directory; hashing the staged node_modules.asar threw EISDIR,
    // the delta was abandoned, and the full fallback then died on
    // EPERM deleting the staging dir. process.noAsar makes fs treat
    // .asar as the plain file it is on disk.
    const prevNoAsar = process.noAsar;
    process.noAsar = true;
    const done = (fn, value) => { process.noAsar = prevNoAsar; fn(value); };
    const hash = crypto.createHash("sha256");
    let stream;
    try { stream = fs.createReadStream(file); } catch (err) { return done(reject, err); }
    stream.on("data", (d) => hash.update(d));
    stream.on("end", () => done(resolve, hash.digest("hex")));
    stream.on("error", (err) => done(reject, err));
  });
}

// Removing a staging tree can hit EPERM/EBUSY on Windows (Defender or
// a just-exited PowerShell still holding extracted .node files).
// Retry, and never let cleanup of an old attempt kill the update.
function removeDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch (err) {
    try { deps.log && deps.log("update: staging cleanup deferred", dir, err.message); } catch { /* ignore */ }
  }
}

// https everywhere; plain http only for a loopback endpoint override
// (CI mock endpoint via RUYA_UPDATE_ENDPOINT). Never for real downloads
// from the platform endpoint, which is https.
function transportFor(url) {
  const parsed = new URL(url);
  if (parsed.protocol === "https:") return https;
  if (parsed.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(parsed.hostname)) return http;
  throw new Error(`refusing update URL protocol ${parsed.protocol}`);
}

const CHECK_TIMEOUT_MS = 20000; // endpoint must answer; never hang silently
const DOWNLOAD_STALL_MS = 90000; // no bytes for 90s = dead connection
const EXTRACT_TIMEOUT_MS = 10 * 60 * 1000;

function httpsGetJson(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = transportFor(url)
      .get(url, { headers: { "User-Agent": "ruya-updater" } }, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          return resolve(httpsGetJson(res.headers.location, redirects - 1));
        }
        if (res.statusCode === 204) {
          res.resume();
          return resolve(null);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`update check HTTP ${res.statusCode}`));
        }
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on("error", reject);
    // Socket inactivity timeout: a hung endpoint surfaces as a visible
    // error + retry instead of an invisible forever-check.
    req.setTimeout(CHECK_TIMEOUT_MS, () =>
      req.destroy(new Error(`انتهت مهلة التحقق من التحديثات (${CHECK_TIMEOUT_MS / 1000} ثانية)`)));
  });
}

function download(url, dest, onProgress, redirects = 5) {
  return new Promise((resolve, reject) => {
    const req = transportFor(url)
      .get(url, { headers: { "User-Agent": "ruya-updater" } }, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          return resolve(download(res.headers.location, dest, onProgress, redirects - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`download HTTP ${res.statusCode}`));
        }
        const total = Number(res.headers["content-length"] || 0);
        let received = 0;
        let lastPct = -1;
        res.on("data", (chunk) => {
          received += chunk.length;
          if (onProgress && total > 0) {
            const pct = Math.floor((received / total) * 100);
            if (pct !== lastPct) { lastPct = pct; onProgress(received / total, pct); }
          }
        });
        const out = fs.createWriteStream(dest);
        res.pipe(out);
        out.on("finish", () => out.close(() => resolve()));
        out.on("error", reject);
        res.on("error", reject);
      })
      .on("error", reject);
    // Stall timeout (inactivity, resets as bytes arrive): a dead
    // connection fails visibly and falls back / retries instead of
    // freezing at some percent forever with no message.
    req.setTimeout(DOWNLOAD_STALL_MS, () =>
      req.destroy(new Error(`توقف تنزيل التحديث (${DOWNLOAD_STALL_MS / 1000} ثانية بلا بيانات)`)));
  });
}

function runPowerShell(script, args) {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args],
      { windowsHide: true, timeout: EXTRACT_TIMEOUT_MS, killSignal: "SIGKILL" },
      (err, stdout, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(stdout)),
    );
  });
}

function isSafeRelative(p) {
  return (
    typeof p === "string" &&
    p.length > 0 &&
    !path.isAbsolute(p) &&
    !p.split(/[\\/]/).includes("..")
  );
}

async function stageDelta(descriptor, currentCommit) {
  const dir = path.join(stagingRoot(), descriptor.commit);
  removeDir(dir);
  fs.mkdirSync(dir, { recursive: true });
  const zip = path.join(dir, "delta.zip");
  await download(descriptor.delta.url, zip, (fraction, pct) => {
    setProgress(fraction);
    setStatus(`جارٍ تنزيل تحديث ${descriptorLabel(descriptor)}… ${pct}٪`, "downloading", pct, descriptorLabel(descriptor));
  });
  setStatus(`جارٍ تجهيز تحديث ${descriptorLabel(descriptor)}…`, "staging", 100, descriptorLabel(descriptor));
  const zipHash = await sha256File(zip);
  if (zipHash !== descriptor.delta.sha256.toLowerCase()) {
    throw new Error("delta package hash mismatch");
  }
  const extractDir = path.join(dir, "extracted");
  const expand = path.join(dir, "expand.ps1");
  fs.writeFileSync(
    expand,
    "param([string]$Zip,[string]$Dest)\n$ErrorActionPreference = 'Stop'\nAdd-Type -AssemblyName System.IO.Compression.FileSystem\nNew-Item -ItemType Directory -Force $Dest | Out-Null\n[System.IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Dest)\n",
  );
  await runPowerShell(expand, ["-Zip", zip, "-Dest", extractDir]);

  const meta = JSON.parse(fs.readFileSync(path.join(extractDir, "delta.json"), "utf8"));
  if (meta.fromCommit !== currentCommit) throw new Error("delta base commit mismatch");
  if (meta.toCommit !== descriptor.commit) throw new Error("delta target commit mismatch");
  for (const file of meta.files || []) {
    if (!isSafeRelative(file.path)) throw new Error(`unsafe delta path: ${file.path}`);
    const staged = path.join(extractDir, "files", file.path);
    const actual = await sha256File(staged);
    if (actual !== String(file.sha256).toLowerCase()) {
      throw new Error(`delta file hash mismatch: ${file.path}`);
    }
  }
  for (const deletion of meta.deletions || []) {
    if (!isSafeRelative(deletion)) throw new Error(`unsafe deletion path: ${deletion}`);
  }
  return { mode: "delta", stagingDir: extractDir, version: descriptorLabel(descriptor),
    targetCommit: descriptor.commit, fromCommit: currentCommit };
}

async function stageFull(descriptor) {
  // Separate dir from the delta attempt: deleting the extracted delta
  // tree here is what threw EPERM and killed the whole update.
  const dir = path.join(stagingRoot(), `${descriptor.commit}-full`);
  removeDir(dir);
  fs.mkdirSync(dir, { recursive: true });
  const installer = path.join(dir, "Ruya-Academy-Setup-x64.exe");
  await download(descriptor.full.url, installer, (fraction, pct) => {
    setProgress(fraction);
    setStatus(`جارٍ تنزيل تحديث ${descriptorLabel(descriptor)} (النسخة الكاملة)… ${pct}٪`, "downloading", pct, descriptorLabel(descriptor));
  });
  const hash = await sha256File(installer);
  if (hash !== descriptor.full.sha256.toLowerCase()) {
    throw new Error("installer hash mismatch");
  }
  return { mode: "full", stagingDir: dir, installer, version: descriptorLabel(descriptor),
    targetCommit: descriptor.commit, fromCommit: productInfo().commit };
}

// ---- persisted pending update ----
// A staged update must survive the app closing/crashing before the
// restart prompt, and a failed apply must be visible on next launch
// instead of vanishing. pending.json lives beside the staged packages;
// apply-update.ps1 writes apply-result.json when it finishes.
function pendingFile() { return path.join(stagingRoot(), "pending.json"); }
function resultFile() { return path.join(stagingRoot(), "apply-result.json"); }
function persistPending() {
  try {
    fs.mkdirSync(stagingRoot(), { recursive: true });
    if (!pending) { fs.rmSync(pendingFile(), { force: true }); return; }
    const tmp = pendingFile() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ ...pending, stagedAt: new Date().toISOString() }, null, 2));
    fs.renameSync(tmp, pendingFile());
  } catch (err) { try { deps.log && deps.log("update: persist pending failed", err.message); } catch { /* ignore */ } }
}
function clearPending() { pending = null; persistPending(); }
function loadPersistedPending() {
  let saved;
  try { saved = JSON.parse(fs.readFileSync(pendingFile(), "utf8")); } catch { return null; }
  const { commit } = productInfo();
  // Already applied (or staged for another base): drop the record.
  if (!saved || saved.targetCommit === commit || saved.fromCommit !== commit) {
    try { fs.rmSync(pendingFile(), { force: true }); } catch { /* ignore */ }
    return null;
  }
  const root = path.resolve(stagingRoot());
  const stagingDir = path.resolve(String(saved.stagingDir || ""));
  if (!stagingDir.startsWith(root + path.sep) || !fs.existsSync(stagingDir)) return null;
  if (saved.mode === "delta") {
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(stagingDir, "delta.json"), "utf8"));
      if (meta.fromCommit !== commit || meta.toCommit !== saved.targetCommit) return null;
    } catch { return null; }
  } else if (saved.mode === "full") {
    if (!saved.installer || !fs.existsSync(saved.installer)) return null;
  } else return null;
  return saved;
}
function lastApplyResult() {
  try { return JSON.parse(fs.readFileSync(resultFile(), "utf8")); } catch { return null; }
}

// Launch the apply helper OUTSIDE this process tree. Proven in CI
// (runs 51187138618/51190667991): a directly spawned helper dies with
// the app on quit (job-object kill, ~270ms), so the staged delta was
// never applied and no log was written. Creating the process through
// WMI (Win32_Process.Create) parents it to the WMI service, outside
// the app's job, so it survives quit, waits, applies and relaunches.
// Falls back to a direct detached spawn if WMI is unavailable.
function quoteArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}
async function launchHelper(relaunch) {
  const helper = path.join(__dirname, "apply-update.ps1");
  const exe = mainExe();
  const args = [
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden",
    "-File", helper,
    "-Mode", pending.mode,
    "-StagingDir", pending.stagingDir,
    "-InstallDir", installDir(),
    "-ExePath", exe || "",
    "-WaitPid", String(process.pid),
  ];
  if (pending.installer) args.push("-Installer", pending.installer);
  if (relaunch) args.push("-Relaunch");
  if (!fs.existsSync(helper)) {
    setStatus("تعذر تطبيق التحديث: ملف التطبيق المساعد مفقود. أعد التحقق من التحديثات.", "error", null, pending.version);
    notify("رؤيا أكاديمي", "تعذر تطبيق التحديث: ملف التطبيق المساعد مفقود.");
    return false;
  }
  const commandLine = `powershell.exe ${args.map(quoteArg).join(" ")}`;
  try {
    const psQuote = (v) => `'${String(v).replace(/'/g, "''")}'`;
    const script =
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create ` +
      `-Arguments @{ CommandLine = ${psQuote(commandLine)} }; ` +
      `if ($r.ReturnValue -ne 0) { throw "Win32_Process.Create failed: $($r.ReturnValue)" }; ` +
      `Write-Output $r.ProcessId`;
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const stdout = await new Promise((resolve, reject) => {
      execFile("powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
        { windowsHide: true, timeout: 30000 },
        (err, out, stderr) => (err ? reject(new Error(stderr || err.message)) : resolve(out)));
    });
    const helperPid = String(stdout).trim();
    try { deps.log && deps.log("update: helper launched via WMI pid", helperPid); } catch { /* ignore */ }
    // Give the helper a moment to start and write its first log line
    // before we quit; quitting instantly is what raced/killed it.
    await new Promise((r) => setTimeout(r, 1500));
    return true;
  } catch (err) {
    try { deps.log && deps.log("update: WMI helper launch failed, direct spawn fallback", err.message); } catch { /* ignore */ }
  }
  try {
    const child = spawn("powershell.exe", args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", (err) => {
      setStatus(`تعذر بدء تطبيق التحديث: ${err.message}`, "error", null, pending && pending.version);
      notify("رؤيا أكاديمي", `تعذر بدء تطبيق التحديث: ${err.message}`);
    });
    child.unref();
    await new Promise((r) => setTimeout(r, 1500));
    return true;
  } catch (err) {
    setStatus(`تعذر بدء تطبيق التحديث: ${err.message}`, "error", null, pending && pending.version);
    notify("رؤيا أكاديمي", `تعذر بدء تطبيق التحديث: ${err.message}`);
    return false;
  }
}

async function promptRestart(version) {
  setProgress(-1);
  setStatus(`تحديث ${version} جاهز. أعد التشغيل لتطبيقه.`, "ready", 100, version);
  notify("رؤيا أكاديمي", `تحديث ${version} جاهز. أعد التشغيل لتطبيقه.`);
  const choice = await vscode.window.showInformationMessage(
    `رؤيا أكاديمي ${version} جاهز. أعد التشغيل لتطبيق التحديث.`,
    "إعادة التشغيل الآن",
    "لاحقًا",
  );
  if (choice === "إعادة التشغيل الآن") {
    await restartNow();
  } else {
    // Apply when the user closes the app themselves; do not relaunch.
    // The banner stays visible (ready) and pending.json persists, so
    // the update is never lost if the app is killed instead.
    await launchHelper(false);
    setStatus(`تحديث ${version} جاهز. سيُطبق عند إغلاق التطبيق، أو أعد التشغيل الآن.`, "ready", 100, version);
  }
}

// Banner button path: apply the staged update and relaunch, no dialog.
async function restartNow() {
  if (!pending) { await checkForUpdates(true); return; }
  quittingForUpdate = true;
  setStatus(`جارٍ تطبيق تحديث ${pending.version} وإعادة التشغيل…`, "ready", 100, pending.version);
  if (await launchHelper(true)) {
    await vscode.commands.executeCommand("workbench.action.quit");
  } else {
    quittingForUpdate = false;
  }
}

async function checkForUpdates(manual) {
  if (pending) {
    if (manual) await promptRestart(pending.version);
    return;
  }
  if (checking) {
    if (manual) vscode.window.showInformationMessage("جارٍ التحقق من التحديثات بالفعل…");
    return;
  }
  const config = vscode.workspace.getConfiguration("ruya.updates");
  if (!manual && !config.get("enabled", true)) return;
  checking = true;
  try {
    const { commit } = productInfo();
    // RUYA_UPDATE_ENDPOINT overrides the endpoint (CI mock / support);
    // the shipped default is the platform delta endpoint.
    const base = process.env.RUYA_UPDATE_ENDPOINT || config.get(
      "endpoint",
      "https://ruya-academy.vercel.app/api/desktop/update/delta",
    );
    setStatus("جارٍ التحقق من التحديثات…", "checking");
    const descriptor = await httpsGetJson(`${base}/${PLATFORM}/${QUALITY}/${commit}`);
    if (!descriptor) {
      setStatus(`رؤيا أكاديمي محدّث بالفعل (${currentLabel()}).`, "uptodate", null, currentLabel());
      if (manual) vscode.window.showInformationMessage(`رؤيا أكاديمي محدّث بالفعل (${currentLabel()}).`);
      return;
    }
    // Never "update" backwards: if the endpoint still points at an
    // older desktop-vN than the running build, treat as up to date
    // instead of silently downloading the older full installer.
    const tagNumber = (tag) => {
      const m = /^desktop-v(\d+)$/.exec(tag || "");
      return m ? Number(m[1]) : null;
    };
    const currentTag = tagNumber(productInfo().desktopTag);
    const offeredTag = tagNumber(descriptor.desktopTag);
    // A descriptor with no desktopTag while we know our own tag means a
    // stale/broken endpoint copy (observed live: cached manifest served
    // the previous release with desktopTag null, and the shell staged a
    // full downgrade). Direction cannot be proven, so never download.
    if (currentTag !== null && (offeredTag === null || offeredTag <= currentTag)) {
      setStatus(`رؤيا أكاديمي محدّث بالفعل (${currentLabel()}).`, "uptodate", null, currentLabel());
      if (manual) vscode.window.showInformationMessage(`رؤيا أكاديمي محدّث بالفعل (${currentLabel()}).`);
      return;
    }
    const label = descriptorLabel(descriptor);
    const sizeMb = descriptor.delta && descriptor.delta.size
      ? Math.max(1, Math.round(descriptor.delta.size / 1048576)) : null;
    setStatus(sizeMb
      ? `يتوفر تحديث ${label} (${sizeMb} ميغابايت). جارٍ التنزيل…`
      : `يتوفر تحديث ${label}. جارٍ التنزيل…`, "available", 0, label);
    notify("رؤيا أكاديمي", `يتوفر تحديث ${label}. جارٍ تنزيله في الخلفية.`);
    setProgress(0);
    try {
      pending = descriptor.delta
        ? await stageDelta(descriptor, commit)
        : await stageFull(descriptor);
    } catch (deltaError) {
      if (!descriptor.delta) throw deltaError;
      // Delta failed: fall back to the full installer, visibly.
      setStatus(`تعذر تنزيل التحديث الجزئي (${deltaError.message}). جارٍ تنزيل النسخة الكاملة…`, "downloading", 0, label);
      pending = await stageFull(descriptor);
    }
    retryCount = 0;
    persistPending();
    await promptRestart(label);
  } catch (err) {
    setProgress(-1);
    // Visible on every screen via the banner, with automatic retry:
    // a transient network failure must not strand the client until
    // the next 4-hour poll or a manual check the user never finds.
    const willRetry = retryCount < 5;
    setStatus(`تعذر التحقق من التحديثات: ${err.message}${willRetry ? " ستتم إعادة المحاولة تلقائيًا." : ""}`, "error");
    if (manual) {
      vscode.window.showErrorMessage(`تعذر التحقق من التحديثات: ${err.message}`);
    }
    if (willRetry && !pending) {
      retryCount += 1;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => checkForUpdates(false), 5 * 60 * 1000);
      if (retryTimer.unref) retryTimer.unref();
    }
  } finally {
    checking = false;
  }
}

if (process.platform === "win32") {
    // A previously staged update (app closed/killed before applying,
    // or the helper failed) is restored and surfaced immediately:
    // banner + restart prompt, no re-download. A failed apply from
    // the last session is shown, not swallowed.
    const restored = loadPersistedPending();
    const result = lastApplyResult();
    if (restored) {
      pending = restored;
      if (result && result.status === "failed") {
        setStatus(`تعذر تطبيق تحديث ${restored.version} سابقًا: ${result.error || "خطأ غير معروف"}. التحديث جاهز لإعادة المحاولة.`, "error", 100, restored.version);
      }
      setTimeout(() => promptRestart(restored.version), 2500);
    } else {
      if (result && result.status === "failed") {
        setStatus(`تعذر تطبيق التحديث السابق: ${result.error || "خطأ غير معروف"}. جارٍ إعادة التحقق…`, "error");
      }
      // Immediate check on startup: a stranded/old install must
      // surface its update as soon as the shell opens.
      setTimeout(() => checkForUpdates(false), 1500);
    }
    setInterval(() => checkForUpdates(false), 4 * 60 * 60 * 1000);
  }
  return {
    checkForUpdates,
    restartNow,
    currentLabel,
    getStatus: () => statusText,
    getStatusState: () => ({ ...statusState }),
    isPending: () => Boolean(pending),
    _test: { loadPersistedPending, persistPending, clearPending, setPending: (v) => { pending = v; } },
  };
}
module.exports = { init };
