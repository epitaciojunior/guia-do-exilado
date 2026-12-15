'use strict';
const { foregroundInfo, isKeyDown, sendKeyTap, vkOf } = require('../app/win32.cjs');
const { BrowserWindow, globalShortcut } = require('electron');
const shared = require('../app/shared.cjs');
const { dlog } = require('../app/debug-log.cjs');
const { guideHoldKey, hasModifier } = require('./guide-keys.cjs');
const itemWindow = require('../windowing/item-window.cjs');
const macroMenu = require('../windowing/macro-menu.cjs');
const mainWindow = require('../windowing/main-window.cjs');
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
const noticeWindow = require('../windowing/notice-window.cjs');

// --- slot: live ---
const liveWindow = require('../windowing/live-window.cjs');

// Hold key (ESC by default) held 250 ms: opens the Guide (the game gets no key). Quick tap: closes ours first, else forwards ONE tap.
let escWatch = null;

// Our small overlays would sit on top of the Guide.
function openGuideOverGame() {
  itemWindow.hideItem();
  priceWindow.hidePrice();
  if (macroMenu.isMacroOpen()) macroMenu.closeMacroMenu();
  if (regexMenu.isRegexOpen()) regexMenu.closeRegexMenu();
  layoutWindow.closeLayouts();
  // --- slot: gems ---
  gemsWindow.closeGems();

  // --- slot: tree ---
  treeWindow.closeTree();

  // --- slot: stash ---
  stashWindow.hideStash();

  // --- slot: runes ---
  runesWindow.closeRunes();

  // --- slot: follow ---
  followWindow.closeFollow();
  noticeWindow.hideNotice();

  // --- slot: live ---
  liveWindow.closeLive();

  mainWindow.showMainOverGame();
}

// One key = one action.
function onOpenHotkey() {
  // The shortcut lingers ~0.7 s after an Alt+Tab: the Guide never pops over another program.
  const fg = foregroundInfo();
  if (fg.available && !fg.poeFocused && !BrowserWindow.getFocusedWindow()) return dlog('guia: atalho ignorado', { motivo: 'jogo sem foco' });
  openGuideOverGame();
}

function onEscHotkey() {
  if (escWatch) return; // auto-repeat while the key is held down
  const started = Date.now();
  const holdMs = shared.config?.window?.escHoldMs || 250;
  const vk = holdVk();
  let opened = false;
  shared.escHeld = true;
  escWatch = setInterval(() => {
    // A key whose state cannot be read counts as held only until the hold time, so it opens on press.
    const down = vk ? isKeyDown(vk) : Date.now() - started < holdMs + 40;
    if (down && !opened && Date.now() - started >= holdMs) {
      opened = true;
      openGuideOverGame();
    }
    if (!down || Date.now() - started > 10000) {
      clearInterval(escWatch);
      escWatch = null;
      shared.escHeld = false;
      if (opened) return;
      if (macroMenu.isMacroOpen()) macroMenu.closeMacroMenu();
      else if (regexMenu.isRegexOpen()) regexMenu.closeRegexMenu();
      // A pinned overlay ignores the quick Esc.
      else if (closeKeyOverlays()) return;
      else if (itemWindow.isItemVisible()) {
        itemWindow.hideItem();
        dlog('esc: fechou', { janelas: 'item' });
      } else if (priceWindow.isPriceVisible()) {
        priceWindow.hidePrice();
        dlog('esc: fechou', { janelas: 'preço' });
      } else passEscToGame();
    }
  }, 20);
}

// Logged, so "Esc did nothing" can be explained.
function closeKeyOverlays() {
  const closed = overlayExclusive.closeUnpinned();
  if (closed.length) dlog('esc: fechou', { janelas: closed.join(',') });
  return closed.length > 0;
}

function holdVk() {
  const parts = guideHoldKey().split('+');
  return vkOf(parts[parts.length - 1]);
}

// On Linux/X11, globalShortcut.unregister() queues XUngrabKey on Electron's X11 connection while
// sendKeyTap() writes to a separate XTest connection: wait briefly so XWayland releases the grab first.
const UNGRAB_SETTLE_MS = process.platform === 'linux' ? 20 : 0;
const REGRAB_AFTER_MS = process.platform === 'linux' ? 80 : 60;

function passEscToGame() {
  if (!foregroundInfo().poeFocused) return dlog('esc: não repassado', { motivo: 'jogo sem foco' });
  const key = guideHoldKey();
  const vk = holdVk();
  // A combination is not a game key: the tap only closes our overlays.
  if (!key || !vk || hasModifier(key)) return dlog('esc: não repassado', { motivo: 'atalho com modificador', key });
  try {
    globalShortcut.unregister(key);
  } catch {
    /* ignore */
  }
  const fire = () => {
    if (foregroundInfo().poeFocused) sendKeyTap(vk);
    setTimeout(() => {
      if (shared.hotkeysActive && shared.config?.window?.escMenu !== false && guideHoldKey() === key) {
        try {
          globalShortcut.register(key, onEscHotkey);
        } catch {
          /* ignore */
        }
      }
    }, REGRAB_AFTER_MS);
  };
  if (UNGRAB_SETTLE_MS > 0) setTimeout(fire, UNGRAB_SETTLE_MS);
  else fire();
}

Object.assign(exports, { onEscHotkey, onOpenHotkey });
