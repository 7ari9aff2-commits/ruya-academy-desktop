// Ruya Academy delta updater (built-in extension).
//
// Flow: poll the platform delta endpoint with the running build commit.
// If a delta package exists for exactly this commit, download only the
// changed/new files, verify the package SHA-256 and every file hash,
// stage it, and apply on restart via a detached PowerShell helper that
// waits for the app to exit, copies files, removes deletions, and
// relaunches. Any failure (no delta for this commit, hash mismatch,
// extraction error) falls back to downloading the full installer and
// running it silently on restart.
"use strict";
const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const https = require("https");
const crypto = require("crypto");
const { spawn, execFile } = require("child_process");

const PLATFORM = "win32-x64";
const QUALITY = "stable";
let pending = null; // { mode, stagingDir, version }
let checking = false;

function productInfo() {
  try {
    const raw = fs.readFileSync(path.join(vscode.env.appRoot, "product.json"), "utf8");
    const product = JSON.parse(raw);
    return { commit: product.commit || "unknown", version: product.version || "0.0.0" };
  } catch {
    return { commit: "unknown", version: "0.0.0" };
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

function httpsGetJson(url, redirects = 5) {
  return new Promise((resolve, reject) => {
    https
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

function download(url, dest, redirects = 5) {
  return new Promise((resolve, reject) => {
    https
      .get(url, { headers: { "User-Agent": "ruya-updater" } }, (res) => {
        if ([301, 302, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
          res.resume();
          return resolve(download(res.headers.location, dest, redirects - 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`download HTTP ${res.statusCode}`));
        }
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
  await download(descriptor.delta.url, zip);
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
  return { mode: "delta", stagingDir: extractDir, version: descriptor.version };
}

async function stageFull(descriptor) {
  const dir = path.join(stagingRoot(), descriptor.commit);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const installer = path.join(dir, "Ruya-Academy-Setup-x64.exe");
  await download(descriptor.full.url, installer);
  const hash = await sha256File(installer);
  if (hash !== descriptor.full.sha256.toLowerCase()) {
    throw new Error("installer hash mismatch");
  }
  return { mode: "full", stagingDir: dir, installer, version: descriptor.version };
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
  if (checking || pending) return;
  const config = vscode.workspace.getConfiguration("ruya.updates");
  if (!manual && !config.get("enabled", true)) return;
  checking = true;
  try {
    const { commit } = productInfo();
    const base = config.get(
      "endpoint",
      "https://ruya-academy.vercel.app/api/desktop/update/delta",
    );
    const descriptor = await httpsGetJson(`${base}/${PLATFORM}/${QUALITY}/${commit}`);
    if (!descriptor) {
      if (manual) vscode.window.showInformationMessage("رؤيا أكاديمي محدّث بالفعل.");
      return;
    }
    try {
      pending = descriptor.delta
        ? await stageDelta(descriptor, commit)
        : await stageFull(descriptor);
    } catch (deltaError) {
      // Delta failed: fall back to the full installer.
      pending = await stageFull(descriptor);
    }
    await promptRestart(descriptor.version);
  } catch (err) {
    if (manual) {
      vscode.window.showErrorMessage(`تعذر التحقق من التحديثات: ${err.message}`);
    }
  } finally {
    checking = false;
  }
}

function activate(context) {
  context.subscriptions.push(
    vscode.commands.registerCommand("ruya.checkForUpdates", () => checkForUpdates(true)),
    vscode.commands.registerCommand("ruya.restartToUpdate", async () => {
      if (!pending) return checkForUpdates(true);
      launchHelper(true);
      await vscode.commands.executeCommand("workbench.action.quit");
    }),
  );
  if (process.platform === "win32") {
    setTimeout(() => checkForUpdates(false), 30_000);
    setInterval(() => checkForUpdates(false), 4 * 60 * 60 * 1000);
  }
}

function deactivate() {}

module.exports = { activate, deactivate };
