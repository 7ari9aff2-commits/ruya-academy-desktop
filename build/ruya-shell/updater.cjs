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
let pending = null; // { mode, stagingDir, version }
let checking = false;
let statusText = "";

function setStatus(text) {
  statusText = text;
  try { deps.onStatus && deps.onStatus(text); } catch { /* ignore */ }
  try { deps.log && deps.log("update:", text); } catch { /* ignore */ }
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
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(file);
    stream.on("data", (d) => hash.update(d));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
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

function httpsGetJson(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    transportFor(url)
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
  });
}

function download(url, dest, onProgress, redirects = 5) {
  return new Promise((resolve, reject) => {
    transportFor(url)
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
      })
      .on("error", reject);
  });
}

function runPowerShell(script, args) {
  return new Promise((resolve, reject) => {
    execFile(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, ...args],
      { windowsHide: true },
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
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const zip = path.join(dir, "delta.zip");
  await download(descriptor.delta.url, zip, (fraction, pct) => {
    setProgress(fraction);
    setStatus(`جارٍ تنزيل تحديث ${descriptorLabel(descriptor)}… ${pct}٪`);
  });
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
  return { mode: "delta", stagingDir: extractDir, version: descriptorLabel(descriptor) };
}

async function stageFull(descriptor) {
  const dir = path.join(stagingRoot(), descriptor.commit);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const installer = path.join(dir, "Ruya-Academy-Setup-x64.exe");
  await download(descriptor.full.url, installer, (fraction, pct) => {
    setProgress(fraction);
    setStatus(`جارٍ تنزيل تحديث ${descriptorLabel(descriptor)} (النسخة الكاملة)… ${pct}٪`);
  });
  const hash = await sha256File(installer);
  if (hash !== descriptor.full.sha256.toLowerCase()) {
    throw new Error("installer hash mismatch");
  }
  return { mode: "full", stagingDir: dir, installer, version: descriptorLabel(descriptor) };
}

function launchHelper(relaunch) {
  const helper = path.join(__dirname, "apply-update.ps1");
  const exe = mainExe();
  const args = [
    "-NoProfile",
    "-ExecutionPolicy",
    "Bypass",
    "-WindowStyle",
    "Hidden",
    "-File",
    helper,
    "-Mode",
    pending.mode,
    "-StagingDir",
    pending.stagingDir,
    "-InstallDir",
    installDir(),
    "-ExePath",
    exe || "",
    "-WaitPid",
    String(process.pid),
  ];
  if (pending.installer) args.push("-Installer", pending.installer);
  if (relaunch) args.push("-Relaunch");
  const child = spawn("powershell.exe", args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

async function promptRestart(version) {
  setProgress(-1);
  setStatus(`تحديث ${version} جاهز. أعد التشغيل لتطبيقه.`);
  notify("رؤيا أكاديمي", `تحديث ${version} جاهز. أعد التشغيل لتطبيقه.`);
  const choice = await vscode.window.showInformationMessage(
    `رؤيا أكاديمي ${version} جاهز. أعد التشغيل لتطبيق التحديث.`,
    "إعادة التشغيل الآن",
    "لاحقًا",
  );
  if (choice === "إعادة التشغيل الآن") {
    launchHelper(true);
    await vscode.commands.executeCommand("workbench.action.quit");
  } else {
    // Apply when the user closes the app themselves; do not relaunch.
    launchHelper(false);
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
    setStatus("جارٍ التحقق من التحديثات…");
    const descriptor = await httpsGetJson(`${base}/${PLATFORM}/${QUALITY}/${commit}`);
    if (!descriptor) {
      setStatus(`رؤيا أكاديمي محدّث بالفعل (${currentLabel()}).`);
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
      setStatus(`رؤيا أكاديمي محدّث بالفعل (${currentLabel()}).`);
      if (manual) vscode.window.showInformationMessage(`رؤيا أكاديمي محدّث بالفعل (${currentLabel()}).`);
      return;
    }
    const label = descriptorLabel(descriptor);
    const sizeMb = descriptor.delta && descriptor.delta.size
      ? Math.max(1, Math.round(descriptor.delta.size / 1048576)) : null;
    setStatus(sizeMb
      ? `يتوفر تحديث ${label} (${sizeMb} ميغابايت). جارٍ التنزيل…`
      : `يتوفر تحديث ${label}. جارٍ التنزيل…`);
    notify("رؤيا أكاديمي", `يتوفر تحديث ${label}. جارٍ تنزيله في الخلفية.`);
    setProgress(0);
    try {
      pending = descriptor.delta
        ? await stageDelta(descriptor, commit)
        : await stageFull(descriptor);
    } catch (deltaError) {
      // Delta failed: fall back to the full installer, visibly.
      setStatus(`تعذر تنزيل التحديث الجزئي (${deltaError.message}). جارٍ تنزيل النسخة الكاملة…`);
      pending = await stageFull(descriptor);
    }
    await promptRestart(label);
  } catch (err) {
    setProgress(-1);
    setStatus(`تعذر التحقق من التحديثات: ${err.message}`);
    if (manual) {
      vscode.window.showErrorMessage(`تعذر التحقق من التحديثات: ${err.message}`);
    }
  } finally {
    checking = false;
  }
}

if (process.platform === "win32") {
    // Immediate check on startup (was 30s of silence, then a silent
    // download): a stranded/old install must surface its update as soon
    // as the shell opens. Then re-check every 4 hours.
    setTimeout(() => checkForUpdates(false), 1500);
    setInterval(() => checkForUpdates(false), 4 * 60 * 60 * 1000);
  }
  return {
    checkForUpdates,
    currentLabel,
    getStatus: () => statusText,
    isPending: () => Boolean(pending),
  };
}
module.exports = { init };
