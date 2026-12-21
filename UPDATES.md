# Auto-updates — رؤيا أكاديمي desktop

Updates are handled by the bundled **ruya-updater** built-in extension
(source: `build/ruya-updater/`, injected into
`resources/app/extensions/ruya-updater` at packaging time). The built-in
VS Code full-installer updater is disabled (`updateUrl` removed from
`product.json`) so it cannot compete with delta updates.

## How it works

1. The extension polls
   `https://ruya-academy.vercel.app/api/desktop/update/delta/win32-x64/stable/<commit>`
   30s after startup and every 4 hours (command: *Ruya Academy: Check for Updates*).
2. **204** → up to date. **200** → descriptor with the new version/commit,
   a `delta` package when one exists for exactly the running commit, and
   the full installer as `full` fallback.
3. Delta path: download `Ruya-Academy-Delta-win32-x64.zip` (only
   changed/new files + `delta.json` with per-file SHA-256 and a deletions
   list), verify package and file hashes, stage under
   `%LOCALAPPDATA%\RuyaAcademy\updates\`, prompt to restart. On restart a
   detached helper (`apply-update.ps1`) waits for the app to exit, copies
   files, removes deletions, re-grants ALL APPLICATION PACKAGES, relaunches.
4. Fallback: no delta for the running commit, or any delta failure →
   download the full installer, verify SHA-256, run silently on restart.

Note: builds before the updater shipped (desktop-v9 and earlier) cannot
delta-update; they need one full install of a build containing ruya-updater.
Every later update is a delta unless the base commit has no delta package.

## CI delta generation

The build workflow hashes the stripped install tree
(`files-manifest.json`: path + SHA-256 + size), diffs it against the
previous `desktop-v*` release (its `files-manifest.json`, or by installing
the previous installer when no manifest exists), packs changed/new files
into the delta zip, simulates applying it onto the previous tree and
verifies the result matches the new tree exactly, then publishes
installer + delta + manifests as release assets.

## Releasing a new version (per release)

1. Run **Build Ruya Academy Windows x64** (workflow_dispatch). It publishes
   a `desktop-v<N>` release with installer, delta, `update-manifest.json`,
   `files-manifest.json`.
2. On Vercel (project ruya-academy) set env vars from `update-manifest.json`:
   - `DESKTOP_UPDATE_VERSION`, `DESKTOP_UPDATE_COMMIT`,
     `DESKTOP_UPDATE_URL` (manifest `url`), `DESKTOP_UPDATE_SHA256`,
     `DESKTOP_UPDATE_TIMESTAMP`
   - `DESKTOP_UPDATE_DELTA_URL` (manifest `delta.url`),
     `DESKTOP_UPDATE_DELTA_SHA256`, `DESKTOP_UPDATE_DELTA_FROM`
     (manifest `delta.fromCommit`), `DESKTOP_UPDATE_DELTA_SIZE`
3. Redeploy the platform. Installed apps pick the update up automatically.
