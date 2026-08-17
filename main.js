const { app, BrowserWindow, Menu, dialog } = require("electron");
const { spawn } = require("child_process");
const path = require("path");
const fs = require("fs");
const net = require("net");

// Single instance: a second launch just focuses the existing window.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) app.quit();

let mainWindow = null;
let serverProc = null;
let aiProc = null;
let activePort = null;

function probe(port, host) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once("error", () => resolve(false));
    tester.once("listening", () => tester.close(() => resolve(true)));
    if (host) tester.listen(port, host);
    else tester.listen(port);
  });
}

async function isPortFree(port, hosts) {
  for (const host of hosts) {
    if (!(await probe(port, host))) return false;
  }
  return true;
}

// Probe exactly the addresses each server will bind. server.js listens on
// "::" (Express default), and a 127.0.0.1-only probe can falsely report that
// as free; ai-server.js listens on 127.0.0.1 and ::1, and a "::" probe can
// falsely report those as free. macOS allows wildcard and specific binds to
// coexist, so the probe must mirror the real bind.
const MAIN_HOSTS = [undefined];
const SIDECAR_HOSTS = ["127.0.0.1", "::1"];

// Prefer the well-known ports so the Google OAuth redirect registered for
// localhost:3456 and the front-end's 3457 sidecar fallback keep working.
// If the browser version is already running there, walk upward and leave it be.
async function findFreePort(preferred, hosts, exclude) {
  for (let p = preferred; p < preferred + 50; p++) {
    if (p !== preferred && (p === 3456 || p === 3457)) continue;
    if (exclude && exclude.has(p)) continue;
    if (await isPortFree(p, hosts)) return p;
  }
  throw new Error("No free port near " + preferred);
}

function spawnServer(entry, env) {
  // ELECTRON_RUN_AS_NODE makes the Electron binary behave as plain Node,
  // so the same child-process trick works in dev and inside the .app.
  const child = spawn(process.execPath, [entry], {
    env: Object.assign({}, process.env, env, { ELECTRON_RUN_AS_NODE: "1" }),
    cwd: app.getAppPath(),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const tag = "[" + path.basename(entry) + "] ";
  child.stdout.on("data", (d) => process.stdout.write(tag + d));
  child.stderr.on("data", (d) => process.stderr.write(tag + d));
  return child;
}

function waitForServer(port, timeoutMs) {
  const deadline = Date.now() + (timeoutMs || 30000);
  return new Promise((resolve) => {
    const tick = async () => {
      try {
        const res = await fetch("http://127.0.0.1:" + port + "/");
        if (res.ok) return resolve(true);
      } catch {}
      if (Date.now() >= deadline) return resolve(false);
      setTimeout(tick, 300);
    };
    tick();
  });
}

function buildMenu() {
  const template = [
    {
      label: app.name,
      submenu: [
        { role: "about" },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "Edit",
      submenu: [
        { role: "undo" },
        { role: "redo" },
        { type: "separator" },
        { role: "cut" },
        { role: "copy" },
        { role: "paste" },
        { role: "selectAll" },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { type: "separator" }, { role: "front" }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1024,
    minHeight: 700,
    title: "PhotoTriage",
    backgroundColor: "#111111",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadURL("http://localhost:" + activePort);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });
}

function killChildren() {
  for (const proc of [serverProc, aiProc]) {
    try {
      if (proc) proc.kill();
    } catch {}
  }
  serverProc = null;
  aiProc = null;
}

async function start() {
  const userData = app.getPath("userData");
  const dataDir = path.join(userData, "data");
  fs.mkdirSync(dataDir, { recursive: true });
  const appDir = app.getAppPath();

  // Retry on fresh ports if a child dies during startup; the probe above is
  // conservative, but a port can still be grabbed between probing and binding.
  let nextMain = 3456;
  let nextAi = 3457;
  for (let attempt = 1; attempt <= 10; attempt++) {
    const port = await findFreePort(nextMain, MAIN_HOSTS);
    // Never hand the sidecar the port the main server just took: both probes
    // run before either child binds, and macOS happily lets a wildcard and a
    // loopback listener share one port, which would route localhost traffic
    // to the sidecar instead of the app.
    const aiPort = await findFreePort(nextAi, SIDECAR_HOSTS, new Set([port]));
    const env = {
      PHOTOTRIAGE_PORT: String(port),
      PHOTOTRIAGE_AI_PORT: String(aiPort),
      PHOTOTRIAGE_DATA_DIR: dataDir,
      PHOTOTRIAGE_ENV_FILE: path.join(userData, ".env"),
      PHOTOTRIAGE_PUBLIC_ORIGIN: "http://localhost:" + port,
    };

    serverProc = spawnServer(path.join(appDir, "server.js"), env);
    aiProc = spawnServer(path.join(appDir, "ai-server.js"), env);
    if (attempt === 1) {
      console.log("PhotoTriage desktop: main server on " + port + ", AI sidecar on " + aiPort);
      console.log("Data folder: " + dataDir);
      console.log("Env file:    " + env.PHOTOTRIAGE_ENV_FILE);
    }

    const up = await Promise.race([
      waitForServer(port),
      new Promise((resolve) => serverProc.once("exit", () => resolve(false))),
    ]);
    if (up) {
      activePort = port;
      createWindow();
      return;
    }
    console.log("Port " + port + " did not answer, trying the next one");
    killChildren();
    nextMain = port + 1;
    nextAi = aiPort + 1;
  }

  dialog.showErrorBox(
    "PhotoTriage",
    "The local server did not come up on any port. Check the terminal log."
  );
  app.quit();
}

app.on("second-instance", () => {
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

// macOS convention: closing the window leaves the app (and the local
// servers) alive in the dock; Cmd+Q or the menu Quit shuts everything down.
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

app.on("activate", () => {
  if (mainWindow === null && activePort) createWindow();
});

app.on("will-quit", killChildren);

app.whenReady().then(() => {
  buildMenu();
  start();
});
