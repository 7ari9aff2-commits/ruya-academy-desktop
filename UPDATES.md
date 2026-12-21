# Auto-updates — رؤيا أكاديمي desktop

The desktop app uses the built-in VS Code updater. It polls
`https://ruya-academy.vercel.app/api/desktop/update/win32-x64/stable/<commit>`
(configured as `updateUrl` + `quality` in `product.json`).

- **204** → already up to date, nothing happens.
- **200 JSON** → update available: the app downloads the installer in the
  background, verifies its SHA-256, and installs silently when the user
  restarts. The user never downloads a full version manually.

Note on delta updates: the built-in updater downloads the full installer in
the background (same model as VS Code's own Windows updater). True binary
delta patching is not supported by the VS Code update protocol; the download
is automatic and invisible, so size only affects background bandwidth.

## Releasing a new version (per release)

1. Merge the changes, then run the **Build Ruya Academy Windows x64**
   workflow (Actions → workflow_dispatch). It produces
   `Ruya-Academy-Setup-x64.exe` + `update-manifest.json`.
2. Upload the installer to a public download URL (GitHub Release asset).
3. On Vercel (project ruya-academy) set env vars from the manifest:
   - `DESKTOP_UPDATE_VERSION` = manifest `version`
   - `DESKTOP_UPDATE_COMMIT` = manifest `commit`
   - `DESKTOP_UPDATE_URL` = public installer URL
   - `DESKTOP_UPDATE_SHA256` = manifest `sha256`
   - `DESKTOP_UPDATE_TIMESTAMP` = manifest `timestamp`
4. Redeploy the platform. Installed apps pick the update up automatically.
