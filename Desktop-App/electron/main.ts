/**
 * ============================================================================
 * Smart Monitoring Desktop App — Electron Main Process (`main.ts`)
 * ============================================================================
 * Role in the Smart Monitoring system:
 *   Acts as the privileged OS-level controller running on each student lab PC.
 *   It connects four components together:
 *     1. OS & Lab Identity: reads PC hostname (`os.hostname()`) and IPv4 default
 *        gateway (used by Laravel to map the PC to its physical computer lab).
 *     2. Kiosk / Lock-Screen Enforcement: manages two BrowserWindows:
 *        - `mainWindow`: fullscreen/kiosk lock screen for student login, PIN entry,
 *          remote instructor PC lock, live screen-share presentations, and quizzes.
 *        - `profileWindow`: small transparent always-on-top floating badge shown
 *          on the desktop while a student session is active.
 *     3. Local Monitoring Server (`monitoring-server.cjs`, port 9876):
 *        Supplies student credentials to the Chrome Extension and relays remote
 *        instructor state transitions (PC lock, presentation, quiz) from the
 *        Laravel heartbeat back to `mainWindow` via IPC events.
 *     4. React Renderer UI (via `preload.ts`):
 *        Handles `ipcMain.handle(...)` requests from the renderer and pushes
 *        real-time events via `webContents.send(...)`.
 */

import { app, BrowserWindow, ipcMain } from 'electron';
import { execFileSync, execSync, spawn } from 'child_process';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);
const defaultGateway = require('default-gateway');

// Get the Windows Computer Name (Hostname) for lab tracking
const COMPUTER_NAME = os.hostname();
console.log(`🖥️ Computer Name (Hostname): ${COMPUTER_NAME}`);

/**
 * WHAT: Sanitizes a raw backend API base URL into a clean root origin (without `/api`).
 * HOW:  Strips surrounding quotes, removes accidental `|| fallback` paste artifacts,
 *       trims trailing slashes, and strips a trailing `/api` segment so downstream
 *       modules can append `/api/...` consistently.
 */
function normalizeApiBaseUrl(url: string): string {
  // Dotenv does not treat "||" as OR — strip accidental "url || fallback" paste mistakes.
  let u = url.trim().replace(/^["']|["']$/g, '').split(/\s+\|\|/)[0]?.trim() ?? '';
  if (u.endsWith('/')) u = u.slice(0, -1);
  if (u.toLowerCase().endsWith('/api')) {
    u = u.slice(0, -4);
    if (u.endsWith('/')) u = u.slice(0, -1);
  }
  return u;
}

/**
 * WHAT: Reads `VITE_API_BASE_URL` from the local `.env` file during development.
 * HOW:  Checks `../.env` relative to the compiled electron directory, extracts the
 *       value with a regex, and normalizes it via `normalizeApiBaseUrl()`. Returns
 *       `null` if the file is missing or unreadable.
 */
function readApiBaseFromDotEnv(): string | null {
  try {
    const envPath = path.join(__dirname, '../.env');
    if (!fs.existsSync(envPath)) return null;
    const match = fs.readFileSync(envPath, 'utf-8').match(/^VITE_API_BASE_URL\s*=\s*(.+)/m);
    if (!match) return null;
    return normalizeApiBaseUrl(match[1].trim().replace(/["']/g, ''));
  } catch {
    return null;
  }
}

/**
 * WHAT: Reads the baked-in backend URL from `build-config.json` in packaged builds.
 * HOW:  Parses `build-config.json` (generated during CI/packaging), validates
 *       `viteApiBaseUrl`, and normalizes it. Returns `null` if unavailable.
 */
function readApiBaseFromBuildConfig(): string | null {
  try {
    const cfgPath = path.join(__dirname, 'build-config.json');
    if (!fs.existsSync(cfgPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8')) as {
      viteApiBaseUrl?: unknown;
    };
    const raw = parsed.viteApiBaseUrl;
    return typeof raw === 'string' && raw.trim() ? normalizeApiBaseUrl(raw) : null;
  } catch {
    return null;
  }
}

const DEFAULT_API_BASE_URL = 'https://smart-monitoring-production.up.railway.app';
const LOCAL_API_URL = 'http://127.0.0.1:8000';

/**
 * WHAT: Determines the final Laravel API base URL for this Desktop App instance.
 * HOW:  Packaged builds strictly prefer `build-config.json` (falling back to the
 *       cloud default) so stray local `.env` files cannot override production.
 *       Development builds prefer `.env`, then `build-config.json`, then cloud default.
 */
/** Packaged builds use build-config.json from CI; dev prefers .env or cloud */
function resolveApiBaseUrl(): string {
  const fromBuildConfig = readApiBaseFromBuildConfig();
  const fromEnvFile = readApiBaseFromDotEnv();
  if (app.isPackaged) {
    return fromBuildConfig ?? DEFAULT_API_BASE_URL;
  }
  return fromEnvFile ?? fromBuildConfig ?? DEFAULT_API_BASE_URL;
}

const API_BASE_URL = resolveApiBaseUrl();
console.log(`🌐 API Base URL: ${API_BASE_URL}`);

// Import monitoring server (using require for CommonJS module)
const {
  startMonitoringServer,
  setStudentCredentials,
  clearStudentCredentials,
  mergeDesktopHeartbeatFields,
  setComputerName,
  setGatewayIp,
  setApiBaseUrl,
  registerLockStateCallback,
  registerPresentationStateCallback,
  registerQuizStateCallback,
  getStudentToken,
} = require('./monitoring-server.cjs');

let GATEWAY_IP: string | null = null;
/** Timestamp when student completes PIN (monitoringReady); cleared on logout. */
let monitoringReadyStickyIso: string | null = null;

const IPV4_RE = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/**
 * WHAT: Synchronously detects the Windows PC's IPv4 default gateway address.
 * HOW:  1. First queries PowerShell `Get-NetRoute` for the lowest-metric `0.0.0.0/0`
 *          route's `NextHop` (hidden window, 15s timeout) and validates IPv4 format.
 *       2. If PowerShell fails, falls back to parsing `ipconfig` output for the
 *          last non-zero `Default Gateway` IPv4 line.
 *       Returns `null` if neither method succeeds.
 */
/**
 * default-gateway often fails inside Electron on Windows. Use OS tooling instead.
 */
function resolveGatewayWindowsSync(): string | null {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const ps = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

  try {
    const out = execFileSync(
      fs.existsSync(ps) ? ps : 'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | " +
          "Where-Object { $_.NextHop -and $_.NextHop -ne '0.0.0.0' } | " +
          'Sort-Object RouteMetric | Select-Object -First 1 -ExpandProperty NextHop)',
      ],
      { encoding: 'utf-8', windowsHide: true, timeout: 15000 }
    ).trim();
    if (IPV4_RE.test(out)) return out;
  } catch {
    // fall through to ipconfig
  }

  try {
    const out = execSync('ipconfig', { encoding: 'utf-8', windowsHide: true, timeout: 15000 });
    let last: string | null = null;
    for (const line of out.split(/\r?\n/)) {
      const m = line.match(/Default Gateway[^:]*:\s*(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})/i);
      if (m?.[1] && m[1] !== '0.0.0.0') last = m[1];
    }
    return last;
  } catch {
    return null;
  }
}

/**
 * WHAT: Resolves the lab PC's IPv4 default gateway and propagates it to the monitoring server.
 * HOW:  Uses `resolveGatewayWindowsSync()` on Windows and falls back to the
 *       `default-gateway` npm package on non-Windows (or if Windows sync returns null).
 *       Stores the result in `GATEWAY_IP` and pushes it into `monitoring-server.cjs`
 *       via `setGatewayIp()` so heartbeats and Chrome Extension credentials include it.
 */
async function resolveGatewayIp() {
  try {
    let gw: string | null = null;
    if (process.platform === 'win32') {
      gw = resolveGatewayWindowsSync();
    }
    if (!gw) {
      const { gateway } = await defaultGateway.v4();
      gw = gateway || null;
    }
    GATEWAY_IP = gw;
    setGatewayIp(GATEWAY_IP);
    console.log(`🌐 Default Gateway (IPv4): ${GATEWAY_IP || 'N/A'}`);
  } catch {
    if (process.platform === 'win32') {
      GATEWAY_IP = resolveGatewayWindowsSync();
      setGatewayIp(GATEWAY_IP);
      console.log(`🌐 Default Gateway (IPv4, Windows fallback): ${GATEWAY_IP || 'N/A'}`);
    } else {
      GATEWAY_IP = null;
      setGatewayIp(null);
      console.log('⚠️ Could not resolve default gateway');
    }
  }
}

// Handle creating/removing shortcuts on Windows when installing/uninstalling
try {
  if (require('electron-squirrel-startup')) {
    app.quit();
  }
} catch (e) {
  // electron-squirrel-startup is optional
}

let mainWindow: BrowserWindow | null = null;
let profileWindow: BrowserWindow | null = null;
/** Staff "Exit app" only — allows quitting the process. */
let allowAppQuit = false;
/** Login lock screen fullscreen/kiosk is active. */
let lockScreenEnforced = false;
/** After PIN: student is in session; app must stay running until Logout. */
let studentSessionActive = false;
/** Live screen share presentation from instructor is currently active. */
let presentationActive = false;
/** A quiz is active for this student; screen stays locked until they dismiss the result screen. */
let quizActive = false;
/** Instructor has remotely locked this PC. */
let remoteLockActive = false;

/** Packaged .exe and production builds enforce kiosk-style lock on the login screen. */
const shouldEnforceLockScreen = app.isPackaged || process.env.SIA_LOCK_SCREEN === 'true';

/** Auto-reopen watchdog runs on Windows in packaged builds (or when SIA_WATCHDOG=true). */
const shouldEnableWatchdog =
  process.platform === 'win32' && (app.isPackaged || process.env.SIA_WATCHDOG === 'true');

// Prevent duplicate Desktop App windows if relaunched while already running
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // If a student is actively working in class, keep the floating badge visible instead of flashing mainWindow
    if (studentSessionActive && !remoteLockActive && !presentationActive && !quizActive) {
      if (profileWindow && !profileWindow.isDestroyed()) {
        profileWindow.showInactive();
      }
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

// Paths used by the Windows auto-reopen watchdog and staff-exit safety flag
function getStaffExitFlagPath(): string {
  return path.join(app.getPath('userData'), 'staff-exit.flag');
}

function getWatchdogCrashLogPath(): string {
  return path.join(app.getPath('userData'), 'watchdog-restarts.json');
}

function getWatchdogConfigPath(): string {
  return path.join(app.getPath('userData'), 'watchdog-config.json');
}

function getWatchdogLogPath(): string {
  return path.join(app.getPath('userData'), 'watchdog.log');
}

function getWatchdogLauncherVbsPath(): string {
  return path.join(app.getPath('userData'), 'watchdog-launch.vbs');
}

function getWatchdogScriptPath(): string {
  return app.isPackaged
    ? path.join(process.resourcesPath, 'watchdog.ps1')
    : path.join(__dirname, '../electron/watchdog.ps1');
}

// Re-arm auto-reopen on normal app startup by clearing any previous staff exit flag
function clearStaffExitFlag(): void {
  try {
    const flagPath = getStaffExitFlagPath();
    if (fs.existsSync(flagPath)) {
      fs.unlinkSync(flagPath);
    }
  } catch (err) {
    console.warn('⚠️ Could not clear staff-exit.flag:', err);
  }
}

// Mark a staff-authorized exit so both the built-in watchdog and optional lab task stay stopped
function writeStaffExitFlag(): void {
  try {
    const flagPath = getStaffExitFlagPath();
    fs.mkdirSync(path.dirname(flagPath), { recursive: true });
    fs.writeFileSync(flagPath, `staff-exit ${new Date().toISOString()}\n`, 'utf-8');
  } catch (err) {
    console.warn('⚠️ Could not write staff-exit.flag:', err);
  }
}

// Start the watchdog through Windows Task Scheduler (user-level schtasks, no Admin needed)
// so Task Manager "End Task" on SMART Monitoring cannot kill the watchdog process.
function startAutoReopenWatchdog(): void {
  if (!shouldEnableWatchdog) return;

  const scriptPath = getWatchdogScriptPath();
  if (!fs.existsSync(scriptPath)) {
    console.warn(`⚠️ Watchdog script not found at ${scriptPath}`);
    return;
  }

  try {
    const configPath = getWatchdogConfigPath();
    const vbsPath = getWatchdogLauncherVbsPath();
    fs.mkdirSync(path.dirname(configPath), { recursive: true });

    fs.writeFileSync(
      configPath,
      JSON.stringify(
        {
          targetPid: process.pid,
          exePath: process.execPath,
          flagFile: getStaffExitFlagPath(),
          crashLogFile: getWatchdogCrashLogPath(),
          logFile: getWatchdogLogPath(),
        },
        null,
        2
      ),
      'utf-8'
    );

    // Hidden VBScript wrapper prevents any console window flash when Task Scheduler runs it
    const esc = (p: string) => p.replace(/"/g, '""');
    const vbsContent = [
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Run "powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File ""${esc(scriptPath)}"" -ConfigFile ""${esc(configPath)}""", 0, False`,
    ].join('\r\n');
    fs.writeFileSync(vbsPath, `${vbsContent}\r\n`, 'utf-8');

    const taskName = 'SMART-Monitoring-Watchdog';
    let launchedViaScheduler = false;

    try {
      execFileSync(
        'schtasks.exe',
        ['/Create', '/TN', taskName, '/TR', `wscript.exe "${vbsPath}"`, '/SC', 'ONCE', '/ST', '23:59', '/F'],
        { windowsHide: true, timeout: 8000 }
      );
      execFileSync('schtasks.exe', ['/Run', '/TN', taskName], { windowsHide: true, timeout: 8000 });
      launchedViaScheduler = true;
      console.log(`🛡️ Auto-reopen watchdog started via Task Scheduler for PID ${process.pid}`);
    } catch (schedErr) {
      console.warn('⚠️ Task Scheduler launch unavailable, falling back to wscript:', schedErr);
    }

    if (!launchedViaScheduler) {
      // Fallback: run hidden wscript directly (without detached: true so PowerShell initializes cleanly)
      const fallback = spawn('wscript.exe', [vbsPath], {
        stdio: 'ignore',
        windowsHide: true,
      });
      fallback.unref();
      console.log(`🛡️ Auto-reopen watchdog started via wscript fallback for PID ${process.pid}`);
    }
  } catch (err) {
    console.error('❌ Failed to start auto-reopen watchdog:', err);
  }
}

/**
 * WHAT: Returns whether students are currently blocked from closing/exiting the app.
 * HOW:  True whenever lock-screen enforcement is enabled (packaged or `SIA_LOCK_SCREEN=true`)
 *       and staff have not explicitly invoked the `quit-app` IPC handler (`allowAppQuit`).
 */
function isStudentExitBlocked(): boolean {
  return shouldEnforceLockScreen && !allowAppQuit;
}

/**
 * WHAT: Determines whether OS/browser escape shortcuts (Alt+F4, Alt+Tab, Esc, etc.) should be blocked.
 * HOW:  Returns true when student exit is blocked AND the app is currently enforcing
 *       the lock screen, running an active student session, showing a live presentation,
 *       or administering a locked quiz.
 */
/** Block close shortcuts on lock screen and while a student session or presentation is active. */
function shouldBlockSystemShortcuts(): boolean {
  if (!isStudentExitBlocked()) return false;
  return lockScreenEnforced || studentSessionActive || presentationActive || quizActive;
}

/**
 * WHAT: Forces a BrowserWindow into strict fullscreen kiosk lock-screen mode.
 * HOW:  When `shouldEnforceLockScreen` is false (dev mode), explicitly releases
 *       always-on-top/fullscreen so developers can work normally. Otherwise sets
 *       `lockScreenEnforced = true`, hides the menu bar, disables resize/min/max,
 *       pins the window at `'screen-saver'` always-on-top level, enables kiosk &
 *       fullscreen mode, and focuses the window.
 */
function applyLockScreenMode(win: BrowserWindow) {
  if (!win || win.isDestroyed()) return;
  if (!shouldEnforceLockScreen) {
    lockScreenEnforced = false;
    win.setAlwaysOnTop(false);
    win.setFullScreen(false);
    return;
  }
  lockScreenEnforced = true;
  win.setMenuBarVisibility(false);
  win.setResizable(false);
  win.setMinimizable(false);
  win.setMaximizable(false);
  win.setFullScreenable(false);
  win.setAlwaysOnTop(true, 'screen-saver');
  win.setKiosk(true);
  win.setFullScreen(true);
  win.focus();
}

/**
 * WHAT: Exits fullscreen kiosk mode so the student can access the normal Windows desktop.
 * HOW:  Clears `lockScreenEnforced` and disables kiosk, fullscreen, and always-on-top
 *       on the given window.
 */
function releaseLockScreenMode(win: BrowserWindow) {
  if (!win || win.isDestroyed()) return;
  lockScreenEnforced = false;
  win.setKiosk(false);
  win.setFullScreen(false);
  win.setAlwaysOnTop(false);
}

/**
 * WHAT: Installs keyboard and fullscreen-escape guards on a BrowserWindow.
 * HOW:  1. Listens to `before-input-event` and intercepts F11, F12, Escape, Alt+Tab,
 *          Alt+F4, Ctrl/Cmd+W, Ctrl/Cmd+R, Alt+Enter, and Ctrl+Shift+Esc whenever
 *          `shouldBlockSystemShortcuts()` is true.
 *       2. Listens to `leave-full-screen` and immediately re-applies fullscreen and
 *          kiosk mode if `lockScreenEnforced` is still active.
 */
function attachLockScreenInputGuards(win: BrowserWindow) {
  win.webContents.on('before-input-event', (event, input) => {
    if (!shouldBlockSystemShortcuts()) return;

    const key = input.key?.toLowerCase() ?? '';
    const block =
      key === 'f11' ||
      key === 'f12' ||
      key === 'escape' ||
      (input.alt && key === 'tab') ||
      (input.alt && key === 'f4') ||
      ((input.control || input.meta) && key === 'w') ||
      ((input.control || input.meta) && key === 'r') ||
      (input.alt && key === 'enter') ||
      (input.control && input.shift && key === 'escape');

    if (block) {
      event.preventDefault();
    }
  });

  win.on('leave-full-screen', () => {
    if (lockScreenEnforced && !win.isDestroyed()) {
      win.setFullScreen(true);
      if (shouldEnforceLockScreen) {
        win.setKiosk(true);
      }
    }
  });
}

/**
 * WHAT: Prevents a window from being closed while student exit is blocked.
 * HOW:  Intercepts the Electron window `'close'` event and calls `event.preventDefault()`
 *       in non-dev builds whenever `isStudentExitBlocked()` returns true.
 */
function attachWindowCloseGuard(win: BrowserWindow, isDevBuild: boolean) {
  win.on('close', (event) => {
    if (!isDevBuild && isStudentExitBlocked()) {
      event.preventDefault();
    }
  });
}

/**
 * WHAT: Creates and initializes the primary fullscreen/lock-screen window (`mainWindow`).
 * HOW:  Resolves the compiled `preload.js` and window icon paths for dev vs. packaged
 *       modes, creates a secure (`nodeIntegration: false`, `contextIsolation: true`)
 *       BrowserWindow configured for kiosk lock when `shouldEnforceLockScreen` is true,
 *       attaches input/close guards, loads Vite (`localhost:5173`) in dev or the built
 *       `dist/index.html` in production, and mirrors renderer console logs to stdout.
 */
const createWindow = () => {
  const isDevBuild = process.env.NODE_ENV === 'development' || !app.isPackaged;

  // Determine preload path - always use compiled JS
  const preloadPath = isDevBuild
    ? path.join(__dirname, '../dist-electron/preload.js')
    : path.join(__dirname, 'preload.js');

  const iconFilename = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const windowIconPath = isDevBuild
    ? path.join(__dirname, '../public', iconFilename)
    : path.join(__dirname, '../dist', iconFilename);

  // Create the browser window - frameless, fullscreen for lock screen (unless dev)
  mainWindow = new BrowserWindow({
    width: 1920,
    height: 1080,
    icon: fs.existsSync(windowIconPath) ? windowIconPath : undefined,
    fullscreen: shouldEnforceLockScreen,
    frame: !shouldEnforceLockScreen, // Show window controls in dev
    kiosk: shouldEnforceLockScreen,
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
    backgroundColor: '#1e293b', // Dark background
    alwaysOnTop: shouldEnforceLockScreen, // Keep on top until unlocked (unless dev)
    resizable: !shouldEnforceLockScreen,
    minimizable: !shouldEnforceLockScreen,
    maximizable: !shouldEnforceLockScreen,
    fullscreenable: true, // Allow manual fullscreening in dev
  });

  attachLockScreenInputGuards(mainWindow);
  applyLockScreenMode(mainWindow);

  // Load the app
  if (isDevBuild) {
    mainWindow.loadURL('http://localhost:5173');
    // Open DevTools in development (comment out for production)
    // mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  // Forward renderer console logs to the main process terminal
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Renderer Main] ${message}`);
  });

  // Remove menu bar only if lock screen is enforced
  if (shouldEnforceLockScreen) {
    mainWindow.setMenuBarVisibility(false);
  }

  attachWindowCloseGuard(mainWindow, isDevBuild);
};

const PROFILE_COLLAPSED_WIDTH = 92;
const PROFILE_COLLAPSED_HEIGHT = 92;
const PROFILE_EXPANDED_WIDTH = 348;
const PROFILE_EXPANDED_HEIGHT = 380;

/**
 * WHAT: Creates the compact, transparent floating student profile widget (`profileWindow`).
 * HOW:  Opens a frameless, always-on-top, skip-taskbar BrowserWindow initialized at
 *       collapsed size (`92x92`) and loads the renderer with `?overlay=profile`.
 *       Forwards window blur events to the renderer (`profile-overlay-blur`) so an
 *       expanded dropdown automatically collapses when the student clicks outside it.
 */
const createProfileWindow = () => {
  const isDevBuild = process.env.NODE_ENV === 'development' || !app.isPackaged;

  const preloadPath = isDevBuild
    ? path.join(__dirname, '../dist-electron/preload.js')
    : path.join(__dirname, 'preload.js');

  // Compact floating widget window (does NOT cover the whole screen so mouse never bugs out)
  profileWindow = new BrowserWindow({
    width: PROFILE_COLLAPSED_WIDTH,
    height: PROFILE_COLLAPSED_HEIGHT,
    x: 80,
    y: 80,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    webPreferences: {
      preload: preloadPath,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
    },
    backgroundColor: '#00000000',
    focusable: true,
    hasShadow: false,
  });

  // Load profile overlay page with overlay parameter
  if (isDevBuild) {
    profileWindow.loadURL('http://localhost:5173/?overlay=profile');
  } else {
    profileWindow.loadFile(path.join(__dirname, '../dist/index.html'), { query: { overlay: 'profile' } });
  }

  profileWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Renderer Profile] ${message}`);
  });

  profileWindow.on('blur', () => {
    if (profileWindow && !profileWindow.isDestroyed()) {
      profileWindow.webContents.send('profile-overlay-blur');
    }
  });

  profileWindow.setMenuBarVisibility(false);
  attachLockScreenInputGuards(profileWindow);
  attachWindowCloseGuard(profileWindow, isDevBuild);
};

/**
 * WHAT: IPC `minimize-main-window` — hides the lock screen so the student can use the PC.
 * HOW:  Blocked while `quizActive` is true (student must finish/dismiss quiz first).
 *       Otherwise releases kiosk lock mode and hides `mainWindow`.
 */
// IPC handlers for window control
ipcMain.handle('minimize-main-window', () => {
  if (quizActive) return; // cannot leave the screen during a quiz
  if (mainWindow && !mainWindow.isDestroyed()) {
    releaseLockScreenMode(mainWindow);
    mainWindow.hide();
  }
});

/**
 * WHAT: IPC `show-profile-overlay` — displays the floating student profile badge.
 * HOW:  Lazily creates `profileWindow` if it does not exist (or was destroyed),
 *       otherwise shows it without stealing focus (`showInactive()`).
 */
ipcMain.handle('show-profile-overlay', () => {
  if (!profileWindow || profileWindow.isDestroyed()) {
    createProfileWindow();
  } else {
    profileWindow.showInactive();
  }
});

/**
 * WHAT: IPC `set-profile-overlay-expanded` — resizes the floating profile widget between collapsed and expanded states.
 * HOW:  Switches bounds between `92x92` (avatar pill) and `348x380` (profile card),
 *       clamping `x`/`y` against the primary display's `workArea` so expanding near
 *       a screen edge never pushes the card off-screen.
 */
ipcMain.handle('set-profile-overlay-expanded', (_event, expanded: boolean) => {
  if (!profileWindow || profileWindow.isDestroyed()) return;
  const { screen } = require('electron');
  const primaryDisplay = screen.getPrimaryDisplay();
  const workArea = primaryDisplay.workArea;
  const bounds = profileWindow.getBounds();

  const targetWidth = expanded ? PROFILE_EXPANDED_WIDTH : PROFILE_COLLAPSED_WIDTH;
  const targetHeight = expanded ? PROFILE_EXPANDED_HEIGHT : PROFILE_COLLAPSED_HEIGHT;

  let nextX = bounds.x;
  let nextY = bounds.y;
  if (nextX + targetWidth > workArea.x + workArea.width) {
    nextX = Math.max(workArea.x, workArea.x + workArea.width - targetWidth);
  }
  if (nextY + targetHeight > workArea.y + workArea.height) {
    nextY = Math.max(workArea.y, workArea.y + workArea.height - targetHeight);
  }

  profileWindow.setBounds({
    x: nextX,
    y: nextY,
    width: targetWidth,
    height: targetHeight,
  });
});

/**
 * WHAT: IPC `move-profile-overlay` — drags the floating profile widget across the desktop.
 * HOW:  Applies relative `(deltaX, deltaY)` offsets to the window's current bounds and
 *       clamps the resulting position strictly inside the primary display's `workArea`.
 */
ipcMain.handle('move-profile-overlay', (_event, deltaX: number, deltaY: number) => {
  if (!profileWindow || profileWindow.isDestroyed()) return;
  if (typeof deltaX !== 'number' || typeof deltaY !== 'number') return;
  const { screen } = require('electron');
  const workArea = screen.getPrimaryDisplay().workArea;
  const bounds = profileWindow.getBounds();
  const nextX = Math.min(
    Math.max(workArea.x, Math.round(bounds.x + deltaX)),
    workArea.x + workArea.width - bounds.width
  );
  const nextY = Math.min(
    Math.max(workArea.y, Math.round(bounds.y + deltaY)),
    workArea.y + workArea.height - bounds.height
  );
  profileWindow.setPosition(nextX, nextY);
});

/**
 * WHAT: IPC `set-ignore-mouse-events` — legacy no-op ensuring the profile widget stays interactive.
 * HOW:  Forces `setIgnoreMouseEvents(false)` so click-through states can never lock up pointer input.
 */
// Legacy IPC handler kept as safe no-op so full-screen click-through toggling cannot freeze the desktop
ipcMain.handle('set-ignore-mouse-events', () => {
  if (profileWindow && !profileWindow.isDestroyed()) {
    profileWindow.setIgnoreMouseEvents(false);
  }
});

/**
 * WHAT: IPC `hide-profile-overlay` — temporarily hides the floating profile badge.
 * HOW:  Calls `profileWindow.hide()` without destroying the window.
 */
ipcMain.handle('hide-profile-overlay', () => {
  if (profileWindow) {
    profileWindow.hide();
  }
});

/**
 * WHAT: IPC `logout` — ends the active student session and re-locks the workstation.
 * HOW:  Resets all session/overlay flags (`studentSessionActive`, `quizActive`,
 *       `remoteLockActive`, `monitoringReadyStickyIso`), clears credentials in
 *       `monitoring-server.cjs` (stopping heartbeats/screen capture and signaling
 *       the Chrome Extension to log out), destroys `profileWindow`, re-applies
 *       fullscreen kiosk mode to `mainWindow`, and emits `'lock-screen-reset'`.
 */
ipcMain.handle('logout', () => {
  monitoringReadyStickyIso = null;
  studentSessionActive = false;
  quizActive = false;
  remoteLockActive = false;
  clearStudentCredentials();

  if (profileWindow && !profileWindow.isDestroyed()) {
    profileWindow.destroy();
    profileWindow = null;
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    applyLockScreenMode(mainWindow);
    mainWindow.show();
    mainWindow.focus();
    mainWindow.webContents.send('lock-screen-reset');
  }
});

/**
 * WHAT: IPC `get-student-token` — exposes the in-memory Bearer token to the renderer.
 * HOW:  Delegates to `getStudentToken()` in `monitoring-server.cjs`.
 */
// IPC handler: renderer asks for the student token stored in the main process
ipcMain.handle('get-student-token', () => {
  return getStudentToken();
});

/**
 * WHAT: IPC `student-logged-in` — registers an authenticated student with the monitoring server.
 * HOW:  Re-resolves the PC's default gateway IP, marks `studentSessionActive = true`
 *       and records `monitoringReadyStickyIso` once PIN verification completes
 *       (`monitoringReady === true`), builds desktop telemetry metadata (app version,
 *       Electron version, OS platform), and calls `setStudentCredentials()` in
 *       `monitoring-server.cjs` (which starts direct heartbeats, starts screen capture,
 *       and serves credentials to the Chrome Extension on port 9876).
 */
// IPC handler for student login (for browser monitoring)
ipcMain.handle('student-logged-in', async (_event, studentData: Record<string, unknown>) => {
  await resolveGatewayIp();
  const monitoringReady =
    studentData !== null &&
    typeof studentData === 'object' &&
    studentData.monitoringReady === true;
  if (monitoringReady) {
    studentSessionActive = true;
    lockScreenEnforced = false;
    if (!monitoringReadyStickyIso) {
      monitoringReadyStickyIso = new Date().toISOString();
    }
  }

  const desktopHeartbeat: Record<string, string> = {
    app_version: app.getVersion(),
    electron_version: String(process.versions.electron ?? ''),
    platform: process.platform,
  };
  if (monitoringReady && monitoringReadyStickyIso) {
    desktopHeartbeat.monitoring_ready_at = monitoringReadyStickyIso;
  }

  setStudentCredentials({
    email: studentData.email,
    token: studentData.token,
    userId: studentData.userId,
    fullName: studentData.fullName,
    computerName: COMPUTER_NAME,
    gatewayIp: GATEWAY_IP,
    desktopHeartbeat,
  });
});

/**
 * WHAT: IPC `desktop-screen-changed` — reports which UI screen the Desktop App is showing.
 * HOW:  Sanitizes the screen name (max 64 chars) and merges `current_screen` plus
 *       an ISO timestamp into the next outgoing desktop heartbeat payload.
 */
ipcMain.handle('desktop-screen-changed', (_event, screen: unknown) => {
  const label = typeof screen === 'string' ? screen.slice(0, 64) : 'unknown';
  mergeDesktopHeartbeatFields({
    current_screen: label,
    screen_entered_at: new Date().toISOString(),
  });
});

/**
 * WHAT: IPC `student-logged-out` — clears monitoring credentials without resetting windows.
 * HOW:  Resets session/lock/quiz flags and calls `clearStudentCredentials()` in
 *       `monitoring-server.cjs` to stop heartbeats, stop screen capture, and bump
 *       the logout signal for the Chrome Extension.
 */
// IPC handler for student logout (for browser monitoring)
ipcMain.handle('student-logged-out', () => {
  monitoringReadyStickyIso = null;
  studentSessionActive = false;
  quizActive = false;
  remoteLockActive = false;
  clearStudentCredentials();
});

/**
 * WHAT: IPC `quiz-dismiss` — releases the exam lock screen after the student views their results.
 * HOW:  Clears `quizActive`. If the student is in an active session and neither a live
 *       presentation nor a remote instructor lock is active, restores `profileWindow`
 *       and releases/hides `mainWindow` so the student returns to their desktop.
 */
// Student pressed "Return to desktop" on the quiz result screen — release the lock.
ipcMain.handle('quiz-dismiss', () => {
  quizActive = false;
  if (!studentSessionActive) return; // still on login/PIN screen: keep the window as is
  if (presentationActive || remoteLockActive) return; // other overlays still own the screen
  if (profileWindow && !profileWindow.isDestroyed()) {
    profileWindow.showInactive();
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    releaseLockScreenMode(mainWindow);
    mainWindow.hide();
  }
});

/**
 * WHAT: IPC `quit-app` — staff-authorized full exit of the Desktop App.
 * HOW:  Sets `allowAppQuit = true` so close/before-quit guards permit termination,
 *       destroys `profileWindow` if present, and calls `app.quit()`.
 */
ipcMain.handle('quit-app', () => {
  allowAppQuit = true;
  // Signal the watchdog not to reopen the app after an intentional staff exit
  writeStaffExitFlag();
  if (profileWindow) {
    profileWindow.destroy();
    profileWindow = null;
  }
  app.quit();
});

/**
 * WHAT: IPC `set-api-base-url` — lets staff override the Laravel backend URL from the UI.
 * HOW:  Normalizes the supplied URL and updates `monitoring-server.cjs` (which in turn
 *       updates heartbeats, screen capture uploads, and Chrome Extension credentials).
 */
ipcMain.handle('set-api-base-url', (_event, url: unknown) => {
  if (typeof url === 'string' && url.trim()) {
    const normalized = normalizeApiBaseUrl(url);
    setApiBaseUrl(normalized);
    console.log(`🌐 API Base URL updated via UI: ${normalized}`);
  }
  return true;
});

/**
 * WHAT: Main application startup sequence once Electron is initialized.
 * HOW:  1. Creates the fullscreen lock-screen `mainWindow`.
 *       2. Resolves the PC's default gateway IP and configures hostname + API URL
 *          on `monitoring-server.cjs`, then starts the local Express server on port 9876.
 *       3. Registers three state-change callbacks with `monitoring-server.cjs` so
 *          heartbeat responses from Laravel dynamically control the student's screen:
 *          - Remote PC Lock (`pc-locked` / `pc-unlocked`)
 *          - Live Instructor Screen Share (`presentation-start` / `presentation-end`)
 *          - Remote Quiz Lock (`quiz-start` / `quiz-end`)
 */
// This method will be called when Electron has finished initialization
app.on('ready', async () => {
  if (!gotSingleInstanceLock) return;
  clearStaffExitFlag();
  startAutoReopenWatchdog();
  createWindow();
  await resolveGatewayIp();
  setComputerName(COMPUTER_NAME); // Set the hostname for the monitoring server
  setApiBaseUrl(API_BASE_URL);    // Set the API URL for heartbeats
  startMonitoringServer(); // Start monitoring server on port 9876

  /**
   * WHAT: Handles remote instructor PC lock/unlock transitions from heartbeat polling.
   * HOW:  - When locked: forces kiosk lock screen on `mainWindow`, brings it to front,
   *         hides `profileWindow`, and sends `'pc-locked'` with the instructor's message.
   *       - When unlocked: sends `'pc-unlocked'`, restores `profileWindow` (unless a quiz
   *         or presentation still owns the screen), and either hides `mainWindow` back to
   *         the desktop (active session) or keeps the login lock screen active (logged out).
   */
  // Register PC lock state callback — fires whenever heartbeat lock state changes
  registerLockStateCallback((isLocked: boolean, message: string | null) => {
    remoteLockActive = isLocked;
    if (!mainWindow || mainWindow.isDestroyed()) return;

    if (isLocked) {
      console.log('🔒 PC locked remotely — showing lock overlay');
      // Ensure window is on top and focused so lock overlay is fully visible
      applyLockScreenMode(mainWindow);
      mainWindow.show();
      mainWindow.focus();
      // Hide profile window so it does not float over the lock screen
      if (profileWindow && !profileWindow.isDestroyed()) {
        profileWindow.hide();
      }
      mainWindow.webContents.send('pc-locked', message ?? 'This PC has been locked by your instructor.');
    } else {
      console.log('🔓 PC unlocked remotely — hiding lock overlay');
      mainWindow.webContents.send('pc-unlocked');
      if (!quizActive && !presentationActive && profileWindow && !profileWindow.isDestroyed()) {
        profileWindow.showInactive();
      }
      // Return student to desktop if they are in an active session
      if (!quizActive && !presentationActive && studentSessionActive && !mainWindow.isDestroyed()) {
        releaseLockScreenMode(mainWindow);
        mainWindow.hide();
      } else if (!quizActive && !presentationActive && !studentSessionActive && !mainWindow.isDestroyed()) {
        applyLockScreenMode(mainWindow);
      }
    }
  });

  /**
   * WHAT: Handles remote instructor live screen-share start/end transitions.
   * HOW:  - On start (with valid `sessionUuid`): locks `mainWindow` fullscreen, hides
   *         `profileWindow`, and emits `'presentation-start'` with session metadata
   *         and the student's Bearer token so the renderer can fetch/stream frames.
   *       - On end: emits `'presentation-end'`, restores `profileWindow`, and hides
   *         `mainWindow` back to the desktop if no quiz or remote lock is active.
   */
  // Register Screen Share Presentation callback — fires whenever professor starts/stops sharing
  registerPresentationStateCallback(
    (
      isPresenting: boolean,
      data: {
        sessionUuid: string | null;
        teacherName: string | null;
        subjectName: string | null;
      }
    ) => {
      presentationActive = isPresenting;
      if (!mainWindow || mainWindow.isDestroyed()) return;

      if (isPresenting && data?.sessionUuid) {
        console.log('📡 Live presentation started remotely:', data.sessionUuid, 'by', data.teacherName);
        applyLockScreenMode(mainWindow);
        // If main window was hidden (student in session), bring it back so presentation overlay is visible
        if (!mainWindow.isVisible()) {
          mainWindow.show();
        }
        mainWindow.focus();
        // Hide the profile overlay window so it doesn't float on top of the presentation
        if (profileWindow && !profileWindow.isDestroyed()) {
          profileWindow.hide();
        }
        // Include the student token in the payload so the renderer can authenticate API calls
        const token = getStudentToken();
        mainWindow.webContents.send('presentation-start', { ...data, token });
      } else {
        console.log('📡 Live presentation ended remotely');
        mainWindow.webContents.send('presentation-end');
        // Restore the profile overlay window after presentation ends (unless a quiz or lock owns the screen)
        if (!quizActive && !remoteLockActive && profileWindow && !profileWindow.isDestroyed()) {
          profileWindow.showInactive();
        }
        // If student is logged in and not remotely locked, hide the main window so they return to their normal desktop
        if (!quizActive && studentSessionActive && !remoteLockActive && !mainWindow.isDestroyed()) {
          releaseLockScreenMode(mainWindow);
          mainWindow.hide();
        }
      }
    }
  );

  /**
   * WHAT: Handles remote instructor quiz launch and termination transitions.
   * HOW:  - On quiz start: sets `quizActive = true`, hides `profileWindow`, forces
   *         kiosk lock screen on `mainWindow`, and sends `'quiz-start'` with quiz
   *         details plus the student token.
   *       - On quiz end: sends `'quiz-end'` to the renderer WITHOUT unlocking the
   *         window yet; unlocking is deferred until the student dismisses the result
   *         screen via the `quiz-dismiss` IPC handler.
   */
  // Register Quiz callback — fires when the professor launches a quiz for this student, or it stops being active.
  registerQuizStateCallback(
    (
      isActive: boolean,
      data: {
        quizId: number;
        title: string;
        subjectName: string | null;
        timeLimitMinutes: number;
        totalQuestions: number;
      } | null
    ) => {
      if (isActive && data) {
        console.log('📝 Quiz started remotely:', data.quizId, data.title);
        quizActive = true;
        if (!mainWindow || mainWindow.isDestroyed()) return;

        // Hide the floating profile widget so nothing sits above the exam screen
        if (profileWindow && !profileWindow.isDestroyed()) {
          profileWindow.hide();
        }
        applyLockScreenMode(mainWindow);
        if (!mainWindow.isVisible()) {
          mainWindow.show();
        }
        mainWindow.focus();
        // The renderer's token is cleared on startup, so hand it over with the event
        mainWindow.webContents.send('quiz-start', { ...data, token: getStudentToken() });
      } else {
        console.log('📝 Quiz no longer active on server');
        // Do NOT release the lock here: the renderer shows the result / "quiz ended" screen
        // and calls quiz-dismiss when the student is ready to return to the desktop.
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('quiz-end');
        } else {
          quizActive = false;
        }
      }
    }
  );
});

/**
 * WHAT: App-level quit guard preventing students from terminating the process.
 * HOW:  Cancels `before-quit` when `isStudentExitBlocked()` is true and either the
 *       lock screen or an active student session is running.
 */
app.on('before-quit', (event) => {
  if (isStudentExitBlocked() && (lockScreenEnforced || studentSessionActive)) {
    event.preventDefault();
  }
});

/**
 * WHAT: Controls process exit when all windows close.
 * HOW:  Refuses to quit if student exit is blocked during lock screen or active session;
 *       otherwise follows standard Electron convention (quit on Windows/Linux, stay open on macOS).
 */
// Quit when all windows are closed
app.on('window-all-closed', () => {
  if (isStudentExitBlocked() && (lockScreenEnforced || studentSessionActive)) {
    return;
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

/**
 * WHAT: macOS dock activation handler.
 * HOW:  Recreates `mainWindow` if the app is activated with no open windows.
 */
app.on('activate', () => {
  // On macOS, re-create window when dock icon is clicked
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});

