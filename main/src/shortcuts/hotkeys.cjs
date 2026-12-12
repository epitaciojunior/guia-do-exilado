'use strict';
const { globalShortcut } = require('electron');
const { foregroundInfo, sendItemCopy, isKeyDown, keyRepeatDelayMs, vkOf } = require('../app/win32.cjs');
const { createPressGuard } = require('./one-press.cjs');
const shared = require('../app/shared.cjs');
const { dlog } = require('../app/debug-log.cjs');
const chat = require('./chat.cjs');
const escapeKey = require('./escape-key.cjs');
const gameFocus = require('./game-focus.cjs');
const { guideHoldKey, openGuideKey } = require('./guide-keys.cjs');
const macroMenu = require('../windowing/macro-menu.cjs');
const overlays = require('../windowing/overlays.cjs');
const compareWindow = require('../windowing/compare-window.cjs');
const priceWindow = require('../windowing/price-window.cjs');
const regexMenu = require('../windowing/regex-menu.cjs');
const layoutWindow = require('../windowing/layout-window.cjs');
const overlayExclusive = require('../windowing/overlay-exclusive.cjs');
// --- slot: gems ---
const gemsWindow = require('../windowing/gems-window.cjs');

// --- slot: tree ---
const treeWindow = require('../windowing/tree-window.cjs');

// --- slot: stash ---
const stashWindow = require('../windowing/stash-window.cjs');

// --- slot: runes ---
const runesWindow = require('../windowing/runes-window.cjs');

// --- slot: follow ---
const followWindow = require('../windowing/follow-window.cjs');

// --- slot: live ---
const liveWindow = require('../windowing/live-window.cjs');

// Windows repeats a held hotkey: each one runs once per press (ESC has its own hold logic).
const pressGuard = createPressGuard({ isKeyDown, vkOf, repeatDelayMs: keyRepeatDelayMs });

// Keys the app sends to the game, and the game's own copy keys: as a hotkey they would trigger on every copy or paste.
const SENT_KEYS = new Set(['ctrl+alt+c', 'ctrl+c', 'ctrl+v', 'ctrl+f', 'ctrl+a']);
const activeHandlers = new Map();

function normAccelKey(accel) {
  const parts = String(accel || '')
    .split('+')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (!parts.length) return '';
  const mods = parts.slice(0, -1).map((m) => (m === 'control' ? 'ctrl' : m)).sort();
  return [...mods, parts[parts.length - 1]].join('+');
}

function tryRegister(accel, fn) {
  if (SENT_KEYS.has(String(accel).toLowerCase().replace(/\s+/g, ''))) {
    dlog('atalho ignorado (tecla que o app manda ao jogo)', { key: accel });
    return false;
  }
  const onKey = () => {
    shared.lastHotkeyAt = Date.now();
    fn();
  };
  const key = normAccelKey(accel);
  if (key && !activeHandlers.has(key)) activeHandlers.set(key, onKey);
  try {
    // register() returns false (no error) when another program already uses the combination.
    if (globalShortcut.register(accel, onKey)) return true;
    dlog('atalho NÃO registrado (outro programa usa a tecla?)', { key: accel });
  } catch (err) {
    dlog('atalho falhou', { key: accel, err: err.message });
  }
  shared.hotkeyConflicts.add(accel);
  return false;
}

function triggerHotkey(accelOrAction) {
  if (!shared.hotkeysActive) return false;
  const raw = String(accelOrAction || '').trim();
  if (!raw) return false;
  const hk = shared.config?.hotkeys || {};
  const mapped =
    raw === 'openGuide'
      ? OPEN_GUIDE_KEY
      : raw === 'escape'
        ? 'Escape'
        : typeof hk[raw] === 'string' && hk[raw]
          ? hk[raw]
          : raw;
  const fn = activeHandlers.get(normAccelKey(mapped));
  if (!fn) return false;
  fn();
  return true;
}

function registerHotkeys() {
  macroMenu.closeMacroMenu();
  regexMenu.closeRegexMenu();
  if (!layoutWindow.isLayoutsPinned() || shared.config?.layouts?.enabled === false) layoutWindow.closeLayouts();
  // --- slot: gems ---
  if (!gemsWindow.isGemsPinned() || shared.config?.gems?.enabled === false) gemsWindow.closeGems();

  // --- slot: tree ---
  if (!overlayExclusive.isPinned('tree') || shared.config?.tree?.enabled === false) treeWindow.closeTree();

  // --- slot: stash ---
  stashWindow.hideStash();

  // --- slot: runes ---
  // Not on every registration: the keys go off while the player types in the panel's search.
  if (shared.config?.runes?.enabled === false) runesWindow.closeRunes();

  // --- slot: follow ---
  if (!followWindow.isFollowPinned() || shared.config?.follow?.enabled === false) followWindow.closeFollow();

  globalShortcut.unregisterAll();
  activeHandlers.clear();
  pressGuard.reset();
  if (!shared.hotkeysActive) return;
  shared.hotkeyConflicts = new Set(); // only rebuilt on a real registration: the warning stays visible when the player opens the Guide
  const hk = shared.config?.hotkeys || {};
  const bindFn = (accel, fn, opts) => (accel ? tryRegister(accel, pressGuard.oncePerPress(accel, fn, opts)) : false);
  const bindHeld = (accel, onDown, onUp) => (accel ? tryRegister(accel, pressGuard.whileHeld(accel, onDown, onUp)) : false);
  bindFn(hk.hideout, () => chat.sendChatCommand('/hideout', hk.hideout).catch((err) => dlog('hideout: erro', { msg: err.message })));
  if (shared.config?.window?.escMenu !== false) {
    // The hold key tells a tap from a hold by itself, so it skips the press guard.
    const holdKey = guideHoldKey();
    if (holdKey) tryRegister(holdKey, escapeKey.onEscHotkey);
    // Old configs may give the open key to another action too: that one wins, with no conflict warning.
    const openKey = openGuideKey();
    const others = Object.entries(hk)
      .filter(([k]) => k !== 'openGuide' && k !== 'guideHold')
      .map(([, v]) => String(v || '').toLowerCase());
    if (openKey && openKey.toLowerCase() !== holdKey.toLowerCase() && !others.includes(openKey.toLowerCase())) bindFn(openKey, escapeKey.onOpenHotkey);
  }
  // Logged, so "pressed and nothing opened" can be explained.
  bindFn(hk.macroMenu, () => {
    if (!macroMenu.isMacroOpen()) return void macroMenu.openMacroMenu();
    dlog('macros: menu fechado pela tecla');
    macroMenu.closeMacroMenu();
  });
  bindFn(hk.regexMenu, () => {
    if (!regexMenu.isRegexOpen()) return void regexMenu.openRegexMenu();
    dlog('regex rapida: menu fechado pela tecla');
    regexMenu.closeRegexMenu();
  });
  if (shared.config?.layouts?.enabled !== false) bindFn(hk.zoneLayouts, () => layoutWindow.toggleLayouts());
  // --- slot: gems ---

  // --- slot: tree ---
  if (shared.config?.tree?.enabled !== false) bindFn(hk.passiveTree, () => treeWindow.toggleTree());

  // --- slot: stash ---
  if (shared.config?.stash?.enabled !== false) bindHeld(hk.stashPrices, () => stashWindow.showStash().catch((err) => dlog('baú: erro', { msg: err.message })), () => stashWindow.hideStash());

  // --- slot: runes ---
  if (shared.config?.runes?.enabled !== false) bindFn(hk.runeshape, () => runesWindow.toggleRunes());

  // --- slot: follow ---
  if (shared.config?.follow?.enabled !== false) bindFn(hk.followBuild ?? 'Alt+B', () => followWindow.toggleFollow());

  // --- slot: live ---
  bindFn(hk.liveSearch ?? 'F8', () => liveWindow.toggleLivePanel());

  if (shared.config?.price?.enabled !== false) {
    if (hk.priceLocked && hk.priceLocked === hk.priceCheck) dlog('atalhos de preço iguais: só o primeiro vale', { key: hk.priceLocked });
    // The item copy fakes a key-up of the hotkey's letter, so the guard waits for the repeats to stop.
    bindFn(hk.priceLocked, () => priceWindow.startPriceCheck(true), { fakesRelease: true });
    bindFn(hk.priceCheck, () => priceWindow.startPriceCheck(false), { fakesRelease: true });
  }
  if (shared.config?.pob?.enabled === true) bindFn(hk.pobCompare, () => compareWindow.startCompareCheck(), { fakesRelease: true });
  const bind = (accel, cmd) => bindFn(accel, () => overlays.send(shared.mainWin, 'hud:command', cmd));
  bind(hk.prev, { type: 'prev' });
  bind(hk.next, { type: 'next' });
  bind(hk.pause, { type: 'pause' });
  const omnikey = hk.omnikey ?? 'Capslock';
  if (omnikey && shared.config?.itemInfo?.omnikey !== false) {
    const ok = bindFn(omnikey, () => {
      // One player key = one Ctrl+C, only with PoE2 in front.
      const fg = foregroundInfo();
      dlog('omnikey', { poeFocused: fg.poeFocused, cls: fg.className });
      if (!fg.poeFocused) return;
      shared.forceShowUntil = Date.now() + 1500;
      sendItemCopy();
    });
    dlog('omnikey registrada', { key: omnikey, ok });
  }
  if (hk.toggleHud) {
    bindFn(hk.toggleHud, () => {
      shared.config.hud = { ...(shared.config.hud || {}), enabled: shared.config?.hud?.enabled === false };
      shared.configStore.write(shared.config);
      overlays.broadcastConfig();
      shared.lastEnvKey = '';
      gameFocus.pollEnv();
    });
  }
}

Object.assign(exports, { registerHotkeys, triggerHotkey });
