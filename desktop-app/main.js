/**
 * TracKasuwa Desktop — Electron main process.
 *
 * Thin native wrapper around the TracKasuwa web app (see config.js for
 * why: the app is already offline-first via service worker + IndexedDB,
 * so there's no need to bundle a second Node/Next.js server inside the
 * installer). This process only owns window/menu/lifecycle management and
 * a lightweight "check for update" call against GET /api/version.
 */

const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  shell,
  dialog,
} = require("electron");
const path = require("path");
const https = require("https");
const http = require("http");
const { getAppUrl, getLaunchUrl, getVersionCheckUrl } = require("./config");
const { buildMenu } = require("./menu");
const { validateUpdate, downloadVerifiedInstaller } = require("./update-installer");

const APP_VERSION = app.getVersion();
let mainWindow = null;
let updateInProgress = false;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 640,
    title: "TracKasuwa",
    icon: path.join(__dirname, "assets", "icon.png"),
    backgroundColor: "#0f172a",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      // Persist the offline IndexedDB / service-worker cache across app
      // restarts — critical for TracKasuwa's offline-first design.
      partition: "persist:TracKasuwa",
    },
  });

  Menu.setApplicationMenu(buildMenu(mainWindow, checkForUpdates));

  // targetOrigin (e.g. "https://www.trackasuwa.com") is used ONLY to decide
  // whether a link is "in-app" vs. "external" below. launchUrl (the
  // same origin + "/dashboard") is what actually loads first. The dashboard
  // is prepared for offline use; signed-out users are sent to login by the
  // app. Keeping these as two separate values, both derived
  // from config.js, means in-app navigation to any post-login path
  // (e.g. /dashboard, /pos) still correctly matches targetOrigin and
  // stays inside the window instead of being treated as "external".
  const targetOrigin = getAppUrl();
  const launchUrl = getLaunchUrl();
  mainWindow.loadURL(launchUrl).catch((err) => {
    console.error(
      "[TracKasuwa Desktop] Failed to load app URL:",
      launchUrl,
      err,
    );
    dialog.showErrorBox(
      "Unable to connect",
      `TracKasuwa could not reach ${launchUrl}.\n\n` +
        "Check your internet connection and try again. Once TracKasuwa has " +
        "loaded successfully at least once, it will keep working offline " +
        "for cached data and queued sales.",
    );
  });

  // Open any external links (e.g. "Learn more" links pointing off-app) in
  // the user's default browser instead of inside the app window.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!url.startsWith(targetOrigin)) {
      shell.openExternal(url);
      return { action: "deny" };
    }
    return { action: "allow" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

/**
 * Lightweight update-check against GET /api/version (see
 * src/app/api/version/route.ts — metadata-only, no binary serving yet).
 * Compares the platform-specific `latest.windows.version` field against
 * this build's own app.getVersion() and, if newer, shows a native dialog
 * linking to the download URL (once one is configured server-side).
 */
function checkForUpdates(showUpToDateDialog = false) {
  const url = getVersionCheckUrl();
  const client = url.startsWith("https") ? https : http;

  const req = client.get(url, { timeout: 8000 }, (res) => {
    let body = "";
    res.on("data", (chunk) => (body += chunk));
    res.on("end", () => {
      try {
        const payload = JSON.parse(body);
        const latest = payload?.latest?.windows?.version;
        const update = payload?.latest?.windows;
        const downloadUrl = update?.download_url;
        const canInstall = Boolean(validateUpdate(update));
        if (latest && isNewerVersion(latest, APP_VERSION)) {
          dialog
            .showMessageBox(mainWindow, {
              type: "info",
              title: "Update available",
              message: `TracKasuwa ${latest} is available (you have ${APP_VERSION}).`,
              buttons: canInstall ? ["Update now", "Later"] : downloadUrl ? ["Download", "Later"] : ["OK"],
            })
            .then((result) => {
              if (canInstall && result.response === 0) {
                installUpdate(update);
              } else if (downloadUrl && result.response === 0) {
                shell.openExternal(downloadUrl);
              }
            });
        } else if (showUpToDateDialog) {
          dialog.showMessageBox(mainWindow, {
            type: "info",
            title: "TracKasuwa",
            message: `You're up to date (v${APP_VERSION}).`,
          });
        }
      } catch (err) {
        console.warn("[TracKasuwa Desktop] Update check parse failed:", err);
        if (showUpToDateDialog) {
          dialog.showErrorBox(
            "Update check failed",
            "Could not check for updates right now.",
          );
        }
      }
    });
  });

  req.on("error", (err) => {
    console.warn("[TracKasuwa Desktop] Update check failed:", err.message);
    if (showUpToDateDialog) {
      dialog.showErrorBox(
        "Update check failed",
        "Could not reach the update server.",
      );
    }
  });
}

async function installUpdate(update) {
  if (updateInProgress) return { status: "unavailable", message: "An update is already downloading." };
  if (!isNewerVersion(update?.version || "", APP_VERSION) || !validateUpdate(update)) {
    return { status: "unavailable", message: "A verified installer is not available yet." };
  }
  const confirmation = await dialog.showMessageBox(mainWindow, {
    type: "question",
    title: "Install TracKasuwa update",
    message: `Download and open TracKasuwa ${update.version}?`,
    detail: "The app will close after the installer opens. Your saved offline data stays on this device. Sync pending sales before changing the app's domain.",
    buttons: ["Update now", "Cancel"],
    defaultId: 1,
    cancelId: 1,
  });
  if (confirmation.response !== 0) return { status: "unavailable", message: "Update cancelled." };
  updateInProgress = true;
  try {
    const installer = await downloadVerifiedInstaller(update);
    const error = await shell.openPath(installer);
    if (error) throw new Error(error);
    app.quit();
    return { status: "started" };
  } catch (error) {
    console.warn("[TracKasuwa Desktop] Verified update failed:", error);
    dialog.showErrorBox("Update failed", "The installer could not be verified or opened. Your current app and offline data are unchanged.");
    return { status: "failed", message: "The installer could not be verified or opened." };
  } finally {
    updateInProgress = false;
  }
}

function fetchUpdateMetadata() {
  return new Promise((resolve, reject) => {
    const url = getVersionCheckUrl();
    if (!url.startsWith("https://")) return reject(new Error("Update feed must use HTTPS"));
    const request = https.get(url, { timeout: 8000 }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error(`Update feed returned HTTP ${response.statusCode}`));
      }
      let body = "";
      response.on("data", (chunk) => {
        body += chunk;
        if (body.length > 65536) response.destroy(new Error("Update feed exceeds size limit"));
      });
      response.on("error", reject);
      response.on("end", () => {
        try { resolve(JSON.parse(body).latest?.windows); } catch (error) { reject(error); }
      });
    });
    request.on("timeout", () => request.destroy(new Error("Update feed timed out")));
    request.on("error", reject);
  });
}

function isNewerVersion(remote, local) {
  const r = remote.split(".").map(Number);
  const l = local.split(".").map(Number);
  for (let i = 0; i < Math.max(r.length, l.length); i++) {
    const rv = r[i] || 0;
    const lv = l[i] || 0;
    if (rv > lv) return true;
    if (rv < lv) return false;
  }
  return false;
}

ipcMain.handle("app:get-version", () => APP_VERSION);
ipcMain.handle("app:check-for-updates", () => checkForUpdates(true));
ipcMain.handle("app:install-update", async () => {
  try { return await installUpdate(await fetchUpdateMetadata()); }
  catch { return { status: "failed", message: "Could not check for a verified update." }; }
});

app.whenReady().then(() => {
  createWindow();
  // Check for updates shortly after launch, silently (no dialog if already
  // up to date) — matches the "lightweight check for update call" spec.
  setTimeout(() => checkForUpdates(false), 4000);
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
