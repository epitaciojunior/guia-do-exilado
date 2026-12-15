'use strict';
// Anti-cheat: reads only Client.txt and the foreground window; no memory reads, injection or screen capture.
// Keys and clipboard reads only come from ONE player action with PoE2 focused.
const { app, protocol, globalShortcut } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { JsonStore } = require('./host-files/store.cjs');
const storeProblem = require('./host-files/store-problem.cjs');
const { foregroundInfo, watchForeground } = require('./app/win32.cjs');
const { TradeClient } = require('./trade/trade.cjs');
const { Updater } = require('./app/updater.cjs');
const { ChannelWatcher } = require('./app/channel.cjs');
const shared = require('./app/shared.cjs');
const { dlog } = require('./app/debug-log.cjs');
const appIpc = require('./app/ipc.cjs');
const snapshot = require('./app/snapshot.cjs');
const logSession = require('./host-files/log-session.cjs');
const obsMirror = require('./server/obs-mirror.cjs');
const clipboardWatch = require('./shortcuts/clipboard-watch.cjs');
const gameFocus = require('./shortcuts/game-focus.cjs');
const hotkeys = require('./shortcuts/hotkeys.cjs');
const linuxHotkeySocket = require('./shortcuts/linux-hotkey-socket.cjs');
const pobIpc = require('./pob/pob-ipc.cjs');
const lootfilterIpc = require('./lootfilter/lootfilter-ipc.cjs');
const tradeIpc = require('./trade/trade-ipc.cjs');
const tradeAuth = require('./trade/trade-auth.cjs');
const compareWindow = require('./windowing/compare-window.cjs');
const hudWindow = require('./windowing/hud-window.cjs');
const itemWindow = require('./windowing/item-window.cjs');
const macroMenu = require('./windowing/macro-menu.cjs');
const mainWindow = require('./windowing/main-window.cjs');
const overlays = require('./windowing/overlays.cjs');
const priceTipWindow = require('./windowing/price-tip.cjs');
const priceWindow = require('./windowing/price-window.cjs');
const regexMenu = require('./windowing/regex-menu.cjs');
const layoutWindow = require('./windowing/layout-window.cjs');
const splashWindow = require('./windowing/splash-window.cjs');
const trayMenu = require('./windowing/tray.cjs');
const widgets = require('./windowing/widgets.cjs');

// Keep the blank lines between slots.
// --- slot: anoints ---
const anointsIpc = require('./anoints/anoints-ipc.cjs');

// --- slot: gems ---
const gemsWindow = require('./windowing/gems-window.cjs');

// --- slot: tree ---
const treeWindow = require('./windowing/tree-window.cjs');

// --- slot: stash ---
const stashWindow = require('./windowing/stash-window.cjs');

// --- slot: runes ---
const runesWindow = require('./windowing/runes-window.cjs');

// --- slot: follow ---
const followWindow = require('./windowing/follow-window.cjs');
const noticeWindow = require('./windowing/notice-window.cjs');
const followIpc = require('./follow/follow-ipc.cjs');
const followPages = require('./follow/page-window.cjs');

// --- slot: live ---
const tradeLiveIpc = require('./trade/trade-live-ipc.cjs');

// Test-only switches that loosen the focus and clipboard checks never apply to a release build.
if (app.isPackaged) {
  delete process.env.GDE_SNAPSHOT_DIR;
  delete process.env.GDE_FAKE_ELEVATED;
}

// Development/tests: separate data folder (does not touch the real settings).
if (process.env.GDE_USER_DATA) app.setPath('userData', process.env.GDE_USER_DATA);

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

let updateTimer = null;
let envTimer = null;
let focusTimer = null;

// With the game maxing out the GPU, a large app window competing for it froze both.
try {
  const cfgFile = path.join(app.getPath('userData'), 'config.json');
  if (fs.existsSync(cfgFile) && JSON.parse(fs.readFileSync(cfgFile, 'utf8'))?.window?.disableGpu === true) app.disableHardwareAcceleration();
} catch {
  /* no config yet: keep using the graphics card */
}

// One process fewer (~55 MB).
app.commandLine.appendSwitch('enable-features', 'NetworkServiceInProcess2');

// Linux / Wayland (Omarchy Hyprland): XWayland enables window setBounds(x,y), cursor screen coords,
// transparent click-through regions (setIgnoreMouseEvents) and X11 globalShortcut over Proton games.
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform', process.env.GDE_OZONE_PLATFORM || 'x11');
  app.commandLine.appendSwitch('enable-transparent-visuals');
  // Mesa 25+/26+ on Arch/Omarchy loads /usr/lib/gbm/dri_gbm.so, which Chromium's GPU broker blocks with EACCES,
  // crashing the GPU process (exit 139) and falling back to non-transparent X11 software rendering.
  app.commandLine.appendSwitch('disable-gpu-sandbox');
}

protocol.registerSchemesAsPrivileged([{ scheme: 'gde', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);

function registerIpc() {
  appIpc.registerAppIpc();
  logSession.registerLogIpc();
  itemWindow.registerItemIpc();
  compareWindow.registerCompareIpc();
  pobIpc.registerPobIpc();
  lootfilterIpc.registerLootfilterIpc();
  priceWindow.registerPriceIpc();
  priceTipWindow.registerPriceTipIpc();
  tradeIpc.registerTradeIpc();
  macroMenu.registerMacroIpc();
  regexMenu.registerRegexIpc();
  layoutWindow.registerLayoutIpc();
  widgets.registerWidgetIpc();
  hudWindow.registerHudIpc();
  obsMirror.registerObsIpc();
  // --- slot: anoints ---
  anointsIpc.registerAnointsIpc();

  // --- slot: gems ---
  gemsWindow.registerGemsIpc();
  // Omnikey on a gem or an uncut gem: only taken with the feature on and a PoB2 build added (else the item popup opens).
  clipboardWatch.registerItemRoute('gem', gemsWindow.onGemCopied, gemsWindow.routeEnabled);
  clipboardWatch.registerItemRoute('uncutGem', gemsWindow.onUncutCopied, gemsWindow.routeEnabled);

  // --- slot: tree ---
  treeWindow.registerTreeIpc();

  // --- slot: stash ---
  stashWindow.registerStashIpc();

  // --- slot: runes ---
  runesWindow.registerRunesIpc();

  // --- slot: follow ---
  followIpc.registerFollowIpc();
  followWindow.registerFollowWindowIpc();
  noticeWindow.registerNoticeIpc();

  // --- slot: live ---
  tradeLiveIpc.registerTradeLiveIpc();
}

app.on('second-instance', () => mainWindow.showMain());

// No app window may leave the app's pages or open windows; the trade login window has its own rules.
const APP_URL = /^(gde:\/\/|file:\/\/|data:|https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/)/i;
app.on('web-contents-created', (_e, wc) => {
  wc.on('will-navigate', (ev, url) => {
    if (!APP_URL.test(url) && !tradeAuth.isLoginContents(wc) && !followPages.isPageContents(wc)) ev.preventDefault();
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.on('before-quit', () => {
  shared.quitting = true;
  void pobIpc.shutdownPobWorker();
});

const loggedTickErrors = new Set();
/** Messages that change on every tick (with a number in them) stop being logged after this many. */
const MAX_TICK_ERRORS = 50;
function safeTick(name, fn) {
  return () => {
    try {
      fn();
    } catch (err) {
      const msg = String(err?.message || err);
      if (loggedTickErrors.has(name + msg) || loggedTickErrors.size >= MAX_TICK_ERRORS) return;
      loggedTickErrors.add(name + msg);
      dlog('erro no timer', { timer: name, msg, at: String(err?.stack || '').split(/\r?\n/)[1]?.trim() || '' });
    }
  };
}

// Last net for errors outside any try: logged (Electron would otherwise show an error dialog over the game).
process.on('uncaughtException', (err) => dlog('erro não tratado', { msg: String(err?.message || err), at: String(err?.stack || '').split(/\r?\n/)[1]?.trim() || '' }));
process.on('unhandledRejection', (err) => dlog('promessa rejeitada sem tratamento', { msg: String(err?.message || err) }));

app.whenReady().then(() => {
  splashWindow.showSplash();
  const dataDir = app.getPath('userData');
  shared.configStore = new JsonStore(dataDir, 'config', storeProblem.report);
  shared.stateStore = new JsonStore(dataDir, 'state', storeProblem.report);
  widgets.loadWidgetPositions(dataDir);
  shared.config = shared.configStore.read() || {};
  trayMenu.applyLang();
  storeProblem.ready();
  dlog('inicio', { version: app.getVersion(), focus: foregroundInfo().available });

  logSession.createWatcher();

  if (process.platform === 'linux') {
    app.on('browser-window-created', (_e, win) => {
      setImmediate(() => {
        if (!win || win.isDestroyed() || win === shared.mainWin) return;
        // Distinct title so Hyprland window rules (no_initial_focus, no_blur, no_shadow, border_size)
        // match overlays without affecting the main window ("Guia do Exilado").
        win.setTitle('Guia do Exilado Overlay');
        win.on('page-title-updated', (ev) => ev.preventDefault());
        if (win.isAlwaysOnTop()) {
          win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
        }
      });
    });
  }

  registerIpc();
  overlays.registerOverlayProtocol();
  mainWindow.createMainWindow();
  trayMenu.createTray();
  hudWindow.createHudWindow();
  pobIpc.initPobWorker();
  shared.trade = new TradeClient(dlog);
  if (shared.config?.price?.enabled !== false) setTimeout(() => shared.trade.warmUp(shared.config?.price?.league || '', shared.config?.ui?.gameNames === 'pt').catch((err) => dlog('preço: aquecimento falhou', { msg: err.message })), 4000);
  hotkeys.registerHotkeys();
  linuxHotkeySocket.startHotkeySocket();

  shared.updater = new Updater((st) => overlays.send(shared.mainWin, 'update:status', st), dlog);
  const autoCheck = () => {
    if (shared.config?.updates?.autoCheck !== false) void shared.updater.check();
  };
  setTimeout(autoCheck, 8000);
  updateTimer = setInterval(autoCheck, 6 * 60 * 60 * 1000);
  shared.channel = new ChannelWatcher((st) => overlays.send(shared.mainWin, 'channel:status', st), dlog, () => true);
  shared.channel.start();
  obsMirror.startObs();
  clipboardWatch.startClipboardWatch();

  // Log reading starts when the UI calls `log:restart` (ready to receive events).
  envTimer = setInterval(safeTick('pollEnv', () => gameFocus.pollEnv()), 1000);
  focusTimer = setInterval(safeTick('syncHotkeys', () => gameFocus.syncHotkeys()), 250);
  // Instant foreground-change notice; the two timers above stay as a fallback.
  dlog('aviso de troca de janela', { ativo: watchForeground(safeTick('foreground', () => gameFocus.syncHotkeys())) });

  if (process.env.GDE_SNAPSHOT_DIR) snapshot.runSnapshot();
});

app.on('will-quit', () => {
  linuxHotkeySocket.stopHotkeySocket();
  globalShortcut.unregisterAll();
  if (envTimer) clearInterval(envTimer);
  if (focusTimer) clearInterval(focusTimer);
  clipboardWatch.stopClipboardWatch();
  if (updateTimer) clearInterval(updateTimer);
  shared.channel?.stop();
  shared.obs?.stop();
  obsMirror.stopObsMirror();
  tradeLiveIpc.stopTradeLive();
  logSession.stopWatcher();
});

app.on('window-all-closed', () => app.quit());
