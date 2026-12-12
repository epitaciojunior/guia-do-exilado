'use strict';
// Reads only class/title of the foreground window (exe name as a last resort); no memory reads or injection.
// Keys are sent only from ONE player action and only with PoE2 focused.

const _koffiCached = (() => {
  try {
    return require.cache[require.resolve('koffi')];
  } catch {
    return null;
  }
})();
const _koffiMocked = !!(_koffiCached && typeof _koffiCached.exports?.version !== 'string');

if (process.platform === 'linux' && !_koffiMocked && !process.env.GDE_TEST_WIN32) {
  module.exports = require('./linux-hyprland.cjs');
  return;
}

let api = null;

function load() {
  if (api !== null) return api;
  api = false;
  if (process.platform !== 'win32' && !_koffiMocked) return api;
  try {
    const koffi = require('koffi');
    const user32 = koffi.load('user32.dll');
    api = {
      koffi,
      GetForegroundWindow: user32.func('void* __stdcall GetForegroundWindow()'),
      GetClassNameW: user32.func('int __stdcall GetClassNameW(void* hWnd, _Out_ uint16_t* buf, int max)'),
      GetWindowTextW: user32.func('int __stdcall GetWindowTextW(void* hWnd, _Out_ uint16_t* buf, int max)'),
      SetForegroundWindow: user32.func('bool __stdcall SetForegroundWindow(void* hWnd)'),
      GetClipboardSequenceNumber: user32.func('uint32_t __stdcall GetClipboardSequenceNumber()'),
      IsClipboardFormatAvailable: user32.func('bool __stdcall IsClipboardFormatAvailable(uint32_t format)'),
      GetAsyncKeyState: user32.func('int16_t __stdcall GetAsyncKeyState(int vKey)'),
      keybd_event: user32.func('void __stdcall keybd_event(uint8_t vk, uint8_t scan, uint32_t flags, uintptr_t extra)'),
      MapVirtualKeyW: user32.func('uint32_t __stdcall MapVirtualKeyW(uint32_t code, uint32_t mapType)'),
      GetWindowThreadProcessId: user32.func('uint32_t __stdcall GetWindowThreadProcessId(void* hWnd, _Out_ uint32_t* pid)'),
      FindWindowW: user32.func('void* __stdcall FindWindowW(str16 cls, str16 title)'),
      SystemParametersInfoW: user32.func('bool __stdcall SystemParametersInfoW(uint32_t action, uint32_t param, _Out_ uint32_t* pv, uint32_t winIni)'),
      // Read only: draws the app's windows in OBS in the same order.
      GetTopWindow: user32.func('void* __stdcall GetTopWindow(void* hWnd)'),
      GetWindow: user32.func('void* __stdcall GetWindow(void* hWnd, uint32_t cmd)'),
      IsWindowVisible: user32.func('bool __stdcall IsWindowVisible(void* hWnd)'),
    };
    // Read only: places overlays next to the game's own panels.
    try {
      koffi.struct('GdeRect', { left: 'int32_t', top: 'int32_t', right: 'int32_t', bottom: 'int32_t' });
      koffi.struct('GdePoint', { x: 'int32_t', y: 'int32_t' });
      api.GetClientRect = user32.func('bool __stdcall GetClientRect(void* hWnd, _Out_ GdeRect* rect)');
      api.ClientToScreen = user32.func('bool __stdcall ClientToScreen(void* hWnd, _Inout_ GdePoint* point)');
      api.IsIconic = user32.func('bool __stdcall IsIconic(void* hWnd)');
      api.GetWindowRect = user32.func('bool __stdcall GetWindowRect(void* hWnd, _Out_ GdeRect* rect)');
      api.GetWindowLongPtrW = user32.func('intptr_t __stdcall GetWindowLongPtrW(void* hWnd, int nIndex)');
    } catch (err) {
      console.warn('[win32] tamanho da janela do jogo indisponível:', err.message);
    }
    // Hidden app windows (other desktops, suspended apps) still report as visible.
    try {
      const dwm = koffi.load('dwmapi.dll');
      api.DwmGetWindowAttribute = dwm.func('int32_t __stdcall DwmGetWindowAttribute(void* hWnd, uint32_t attr, _Out_ uint32_t* value, uint32_t size)');
      api.DwmSetWindowAttribute = dwm.func('int32_t __stdcall DwmSetWindowAttribute(intptr_t hWnd, uint32_t attr, _In_ int32_t* value, uint32_t size)');
    } catch (err) {
      console.warn('[win32] estado das janelas indisponível:', err.message);
    }
    try {
      const kernel32 = koffi.load('kernel32.dll');
      api.OpenProcess = kernel32.func('void* __stdcall OpenProcess(uint32_t access, bool inherit, uint32_t pid)');
      api.CloseHandle = kernel32.func('bool __stdcall CloseHandle(void* h)');
      api.GetCurrentProcess = kernel32.func('void* __stdcall GetCurrentProcess()');
      api.QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(void* h, uint32_t flags, _Out_ uint16_t* buf, _Inout_ uint32_t* size)');
    } catch (err) {
      console.warn('[win32] consulta do executável indisponível:', err.message);
    }
    // Only to warn "the game runs as administrator": reads the token elevation bit (TOKEN_QUERY), nothing else.
    try {
      const advapi32 = koffi.load('advapi32.dll');
      api.OpenProcessToken = advapi32.func('bool __stdcall OpenProcessToken(void* process, uint32_t access, _Out_ uintptr_t* token)');
      api.GetTokenInformation = advapi32.func('bool __stdcall GetTokenInformation(uintptr_t token, int cls, _Out_ uint32_t* info, uint32_t len, _Out_ uint32_t* ret)');
      api.CloseHandleN = koffi.load('kernel32.dll').func('bool __stdcall CloseHandle(uintptr_t h)');
    } catch (err) {
      console.warn('[win32] consulta de elevação indisponível:', err.message);
    }
  } catch (err) {
    console.warn('[win32] koffi indisponível, detecção de foco desativada:', err.message);
  }
  return api;
}

/** Presses/releases a key sending the virtual code AND the scancode (like a real keyboard). */
function kb(a, vk, flags) {
  let scan = 0;
  try {
    scan = a.MapVirtualKeyW(vk, 0) & 0xff;
  } catch {
    scan = 0;
  }
  a.keybd_event(vk, scan, flags, 0);
}

function readWide(fn, hwnd) {
  const buf = new Uint16Array(256);
  const len = fn(hwnd, buf, buf.length);
  return len > 0 ? String.fromCharCode(...buf.subarray(0, len)) : '';
}

let extraTitle = '';
function setExtraTitle(text) {
  extraTitle = String(text || '').trim().toLowerCase();
}

// Browser and chat windows whose title may name the game.
const BROWSER_TITLE = /(google chrome|microsoft.{0,2}edge|mozilla firefox|brave|opera|vivaldi|chromium|\barc\b|youtube|twitch|discord|reddit|\bpáginas?\b|\bpages?\b)/i;

// Explorer opened on the game folder (also named "Path of Exile 2") and text editors are never the game.
const NOT_GAME_CLASS = /^(CabinetWClass|ExploreWClass|Notepad|Notepad\+\+|#32770)$/;

function matchGame(className, title) {
  const t = String(title || '');
  const isPoeClass = className === 'POEWindowClass';
  if (isPoeClass && /path of exile 2/i.test(t)) return 'classe+título';
  if (NOT_GAME_CLASS.test(String(className || ''))) return '';
  if (extraTitle && t.toLowerCase().includes(extraTitle) && !BROWSER_TITLE.test(t)) return 'título do jogador';
  // A browser tab with the game name in its title is not the game (the real title is short, no browser brand).
  if (/^path of exile 2\b/i.test(t.trim()) && t.length <= 60 && !BROWSER_TITLE.test(t)) return 'só título';
  // PoE class with an unexpected title (e.g. translated or empty). PoE1 is called just "Path of Exile".
  if (isPoeClass && !/^path of exile\s*$/i.test(t.trim())) return 'só classe';
  return '';
}

// Standalone, Steam, Epic.
const POE_EXE = /^pathofexile(_x64)?(steam|egs)?(_kg)?\.exe$/i;
const exeCache = new Map();

// Last resort: opens the process once with PROCESS_QUERY_LIMITED_INFORMATION (no memory access) and closes it.
function exePathOf(a, hwnd) {
  if (!a.OpenProcess || !a.QueryFullProcessImageNameW) return '';
  const pidBuf = [0];
  a.GetWindowThreadProcessId(hwnd, pidBuf);
  const pid = pidBuf[0];
  if (!pid) return '';
  const key = String(pid);
  if (exeCache.has(key)) return exeCache.get(key);
  let out = '';
  const h = a.OpenProcess(0x1000, false, pid); // PROCESS_QUERY_LIMITED_INFORMATION
  if (h) {
    try {
      const buf = new Uint16Array(520);
      const size = [buf.length];
      if (a.QueryFullProcessImageNameW(h, 0, buf, size)) out = String.fromCharCode(...buf.subarray(0, size[0]));
    } catch {
      out = '';
    } finally {
      a.CloseHandle(h);
    }
  }
  if (exeCache.size > 200) exeCache.clear();
  exeCache.set(key, out);
  return out;
}

const elevCache = new Map();
let selfElev = null;

function tokenElevated(a, proc) {
  const tok = [0];
  if (!a.OpenProcessToken(proc, 0x0008, tok) || !tok[0]) return null; // TOKEN_QUERY
  try {
    const info = [0];
    const ret = [0];
    return a.GetTokenInformation(tok[0], 20, info, 4, ret) ? info[0] !== 0 : null; // TokenElevation
  } finally {
    a.CloseHandleN(tok[0]);
  }
}

// Windows does not deliver global keys to the Guide when the game runs elevated; reads only the token bit.
function gameElevatedOver(a, hwnd) {
  if (!a.OpenProcess || !a.OpenProcessToken || !a.GetTokenInformation || !a.CloseHandleN || !a.GetCurrentProcess) return false;
  const pidBuf = [0];
  a.GetWindowThreadProcessId(hwnd, pidBuf);
  const pid = pidBuf[0];
  if (!pid) return false;
  if (elevCache.has(pid)) return elevCache.get(pid);
  let out = false;
  let decided = false;
  try {
    if (selfElev === null) selfElev = tokenElevated(a, a.GetCurrentProcess()) === true;
    if (!selfElev) {
      const h = a.OpenProcess(0x1000, false, pid);
      if (h) {
        try {
          const e = tokenElevated(a, h);
          out = e === null ? true : e; // denied when reading the token = more privileged than the Guide
          decided = true;
        } finally {
          a.CloseHandle(h);
        }
      }
    }
  } catch {
    out = false;
  }
  if (selfElev || decided) {
    // A transient error when opening the process does not stay cached.
    if (elevCache.size > 50) elevCache.clear();
    elevCache.set(pid, out);
  }
  return out;
}

// Only called when the game is in front and none of the Guide's hotkeys has arrived for a while.
function foregroundGameElevated() {
  const a = load();
  if (!a) return false;
  try {
    const hwnd = a.GetForegroundWindow();
    return !!hwnd && gameElevatedOver(a, hwnd);
  } catch {
    return false;
  }
}

// PoE1 is excluded by the "Path of Exile" title or by the folder.
// Other programs' processes are only looked at when no window has the game class (game with an unknown class).
function matchByExe(a, hwnd, className, title) {
  if (className !== 'POEWindowClass' && (BROWSER_TITLE.test(String(title)) || gameWindowExists() !== false)) return '';
  const full = exePathOf(a, hwnd);
  if (!full) return '';
  const name = full.split(/[\\/]/).pop();
  if (!POE_EXE.test(name)) return '';
  if (/path of exile 2/i.test(full) || /path of exile 2/i.test(title)) return 'executável';
  return /^path of exile\s*$/i.test(String(title).trim()) ? '' : 'executável';
}

// Finds the window by class only (the process is not opened); null = could not check.
function gameWindowExists() {
  const a = load();
  if (!a || !a.FindWindowW) return null;
  try {
    return !!a.FindWindowW('POEWindowClass', null);
  } catch {
    return null;
  }
}

// Install folder of the open game, from its executable path (the process is only queried, never read): finds installs
// outside the usual folders. PoE1 (title "Path of Exile", no "2" in the path) is left out.
function runningGameFolder() {
  const a = load();
  if (!a || !a.FindWindowW) return '';
  try {
    const hwnd = a.FindWindowW('POEWindowClass', null);
    if (!hwnd) return '';
    const full = exePathOf(a, hwnd);
    const name = full.split(/[\\/]/).pop() || '';
    if (!POE_EXE.test(name)) return '';
    const title = readWide(a.GetWindowTextW, hwnd);
    if (/^path of exile\s*$/i.test(title.trim()) && !/path ?of ?exile ?2/i.test(full)) return '';
    return full.slice(0, full.length - name.length).replace(/[\\/]+$/, '');
  } catch {
    return '';
  }
}

// Windows only allows this right after a player click in the Guide.
function focusGameWindow() {
  const a = load();
  if (!a || !a.FindWindowW) return false;
  try {
    const hwnd = a.FindWindowW('POEWindowClass', null);
    return !!hwnd && !!a.SetForegroundWindow(hwnd);
  } catch {
    return false;
  }
}

// Client area in physical screen pixels, or null.
function gameClientRect() {
  const a = load();
  if (!a || !a.GetClientRect || !a.ClientToScreen) return null;
  try {
    const fg = a.GetForegroundWindow();
    const fgClass = fg ? readWide(a.GetClassNameW, fg) : '';
    const fgTitle = fg ? readWide(a.GetWindowTextW, fg) : '';
    const fgIsGame = !!fg && !!(matchGame(fgClass, fgTitle) || matchByExe(a, fg, fgClass, fgTitle));
    const hwnd = fgIsGame ? fg : a.FindWindowW('POEWindowClass', null);
    if (!hwnd || a.IsIconic(hwnd)) return null;
    const rect = {};
    if (!a.GetClientRect(hwnd, rect)) return null;
    const origin = { x: 0, y: 0 };
    if (!a.ClientToScreen(hwnd, origin)) return null;
    const width = rect.right - rect.left;
    const height = rect.bottom - rect.top;
    return width > 0 && height > 0 ? { x: origin.x, y: origin.y, width, height } : null;
  } catch {
    return null;
  }
}

function foregroundInfo() {
  const a = load();
  // Fails closed: without focus detection nothing counts as the game (no keys sent, no clipboard read outside PoE2).
  if (!a) return { available: false, poeFocused: false, title: '', className: '' };
  try {
    const hwnd = a.GetForegroundWindow();
    if (!hwnd) return { available: true, poeFocused: false, title: '', className: '' };
    const className = readWide(a.GetClassNameW, hwnd);
    const title = readWide(a.GetWindowTextW, hwnd);
    const via = matchGame(className, title) || matchByExe(a, hwnd, className, title);
    return { available: true, poeFocused: !!via, via: via || '', title, className };
  } catch {
    return { available: true, poeFocused: false, title: '', className: '' };
  }
}

// The game copies the full item text (advanced mods included) with plain Ctrl+C, no Alt.
// Ctrl is pressed only if not already down, and let go 10 ms later (the game was dropping an instant release).
const CTRL_RELEASE_MS = 10;
function tapCtrlC(a) {
  const pressCtrl = !isKeyDown(0x11);
  // Release scheduled first: a key call that throws must not leave Ctrl down in the game.
  if (pressCtrl) setTimeout(() => kb(a, 0x11, 0x0002), CTRL_RELEASE_MS);
  if (pressCtrl) kb(a, 0x11, 0);
  kb(a, 0x43, 0);
  kb(a, 0x43, 0x0002);
  return pressCtrl;
}

// OMNIKEY: ONE Ctrl+C per key press, only with PoE2 in front.
let copyBusy = false;
function sendItemCopy() {
  const a = load();
  if (!a) return false;
  // A held key repeats the hotkey: ignored while the previous copy is still finishing.
  if (copyBusy) return false;
  copyBusy = true;
  // Scheduled first: a key call that throws must not leave the omnikey locked until restart.
  setTimeout(() => {
    copyBusy = false;
  }, 260);
  tapCtrlC(a);
  return true;
}

const MOD_VK = { ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10 };
const VK_SHIFT = 0x10;
const VK_CTRL = 0x11;

function vkOf(token) {
  const t = String(token).trim();
  const low = t.toLowerCase();
  if (MOD_VK[low]) return MOD_VK[low];
  if (/^[a-z]$/i.test(t)) return t.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(t)) return t.charCodeAt(0);
  const f = /^f(\d{1,2})$/i.exec(t);
  if (f && Number(f[1]) >= 1 && Number(f[1]) <= 24) return 0x70 + Number(f[1]) - 1;
  const num = /^num([0-9])$/.exec(low);
  if (num) return 0x60 + Number(num[1]);
  const map = { space: 0x20, tab: 0x09, enter: 0x0d, return: 0x0d, backspace: 0x08, delete: 0x2e, insert: 0x2d, home: 0x24, end: 0x23, pageup: 0x21, pagedown: 0x22, up: 0x26, down: 0x28, left: 0x25, right: 0x27, capslock: 0x14, escape: 0x1b, esc: 0x1b };
  const extra = { '=': 0xbb, plus: 0xbb, '-': 0xbd, minus: 0xbd, numadd: 0x6b, numsub: 0x6d };
  return map[low] || extra[low] || 0;
}

function modifiersOf(accelerator) {
  return String(accelerator || '')
    .split('+')
    .map((x) => x.trim().toLowerCase())
    .filter((x) => x === 'ctrl' || x === 'control' || x === 'alt' || x === 'shift')
    .map((x) => (x === 'control' ? 'ctrl' : x));
}

const MOD_NAME = { 0x10: 'shift', 0x11: 'ctrl', 0x12: 'alt' };

// keepMods (the hold-to-keep price check): only the letter is lifted and the player's Ctrl stays
// down. Otherwise (locked price check) every key of the hotkey is lifted, Alt included, and a clean Ctrl+C is sent.
// `report` gets the modifiers still down at the copy and whether Ctrl was pressed by the app (debug log).
function copyItemForPrice(accelerator, keepMods, report) {
  const a = load();
  if (!a) return false;
  const vks = String(accelerator || '').split('+').map((x) => vkOf(x)).filter(Boolean);
  const lift = keepMods ? vks.filter((vk) => !MOD_NAME[vk]) : [...vks].reverse();
  for (const vk of lift) kb(a, vk, 0x0002);
  const held = [VK_SHIFT, VK_CTRL, 0x12].filter((vk) => isKeyDown(vk)).map((vk) => MOD_NAME[vk]);
  const pressedCtrl = tapCtrlC(a);
  report?.({ held, pressedCtrl });
  return true;
}

// Hotkeys with Shift (Ctrl+Shift+C): while the chord is held the game did not copy. The copy waits until the player lets go
// of the letter, then lifts the hotkey's remaining keys and sends one clean Ctrl+C.
const RELEASE_POLL_MS = 10;
// A copy still finishing (sendItemCopy busy for 260 ms) is waited for, not dropped.
const BUSY_RETRY_MS = 400;
let releaseWait = null;
let releaseId = 0;

// With an id, only that wait is cancelled (price and compare share the waiter).
function cancelCopyAfterRelease(id) {
  if (id !== undefined && id !== releaseId) return;
  if (releaseWait) clearInterval(releaseWait);
  releaseWait = null;
}

// canSend is asked at release time: the game may have lost focus meanwhile.
function copyItemAfterRelease(accelerator, onSent, canSend = () => true) {
  if (!load()) return 0;
  const tokens = String(accelerator || '').split('+').map((x) => x.trim()).filter(Boolean);
  const letter = vkOf(tokens.filter((t) => !MOD_VK[t.toLowerCase()]).pop() || '');
  const mods = modifiersOf(accelerator).map((m) => MOD_VK[m]);
  cancelCopyAfterRelease();
  const id = ++releaseId;
  const started = Date.now();
  let releasedAt = 0;
  releaseWait = setInterval(() => {
    const now = Date.now();
    if (!releasedAt) {
      if (letter && isKeyDown(letter) && now - started < COPY_HOLD_MAX_MS) return;
      releasedAt = now;
    }
    if (!canSend()) return cancelCopyAfterRelease();
    const a = load();
    for (const vk of [...mods].reverse()) if (isKeyDown(vk)) kb(a, vk, 0x0002);
    if (sendItemCopy()) {
      cancelCopyAfterRelease();
      if (onSent) onSent();
    } else if (now - releasedAt > BUSY_RETRY_MS) cancelCopyAfterRelease();
  }, RELEASE_POLL_MS);
  return id;
}

function foregroundHandle() {
  const a = load();
  if (!a) return null;
  try {
    return a.GetForegroundWindow() || null;
  } catch {
    return null;
  }
}

// Handles come back as pointer objects: compared by address.
function sameWindow(h1, h2) {
  const a = load();
  if (!a || !h1 || !h2) return false;
  try {
    return BigInt(a.koffi.address(h1)) === BigInt(a.koffi.address(h2));
  } catch {
    return false;
  }
}

function restoreForeground(hwnd) {
  const a = load();
  if (!a || !hwnd) return false;
  try {
    return !!a.SetForegroundWindow(hwnd);
  } catch {
    return false;
  }
}

// CHAT MACRO: Enter, Ctrl+V, Enter. One player key = one message, only with PoE2 in front.
function sendChatPaste(heldAccelerator = '') {
  const a = load();
  if (!a) return false;
  const VK_RETURN = 0x0d;
  const VK_CONTROL = 0x11;
  const VK_V = 0x56;
  const KEYUP = 0x0002;
  // The hotkey's own modifiers may still be held: release them first, or the game gets Alt+Enter / Ctrl+Alt+V.
  for (const m of modifiersOf(heldAccelerator)) kb(a, MOD_VK[m], KEYUP);
  kb(a, VK_RETURN, 0);
  kb(a, VK_RETURN, KEYUP);
  kb(a, VK_CONTROL, 0);
  kb(a, VK_V, 0);
  kb(a, VK_V, KEYUP);
  kb(a, VK_CONTROL, KEYUP);
  kb(a, VK_RETURN, 0);
  kb(a, VK_RETURN, KEYUP);
  return true;
}

// Increments on each copy, even a repeated one.
function clipboardSequence() {
  const a = load();
  if (!a) return null;
  try {
    return a.GetClipboardSequenceNumber();
  } catch {
    return null;
  }
}

const DWMWA_TRANSITIONS_FORCEDISABLED = 3;

// Windows fades windows in and out; the backdrop must just appear.
function disableWindowTransitions(handle) {
  const a = load();
  if (!a || !a.DwmSetWindowAttribute || !handle) return false;
  try {
    const hwnd = handle.length >= 8 ? handle.readBigInt64LE(0) : BigInt(handle.readInt32LE(0));
    return a.DwmSetWindowAttribute(hwnd, DWMWA_TRANSITIONS_FORCEDISABLED, [1], 4) === 0;
  } catch {
    return false;
  }
}

// CF_HDROP: files copied in Explorer, which Chromium's clipboard does not list.
function clipboardHasFiles() {
  const a = load();
  if (!a) return false;
  try {
    return !!a.IsClipboardFormatAvailable(15);
  } catch {
    return false;
  }
}

const COPY_WAIT_MS = 1500;
/** Upper limit while the hotkey stays held (a stuck key must not keep the wait open forever). */
const COPY_HOLD_MAX_MS = 10000;

// The game may only copy once held modifiers are let go, so the wait starts after the release.
function copyDeadline(pending, accelerator, now = Date.now()) {
  const keys = String(accelerator || '').split('+').map((t) => vkOf(t)).filter(Boolean);
  const held = keys.some((vk) => isKeyDown(vk));
  if (held && now - pending.since < COPY_HOLD_MAX_MS) return Math.max(pending.until, now + COPY_WAIT_MS);
  return pending.until;
}

/** Windows "repeat delay" setting (0 to 3) is 250 ms steps from 250 to 1000 ms; unknown = the longest. */
const SPI_GETKEYBOARDDELAY = 0x0016;
const REPEAT_DELAY_STEP_MS = 250;

function keyRepeatDelayMs() {
  const a = load();
  const out = new Uint32Array(1);
  try {
    if (a && a.SystemParametersInfoW(SPI_GETKEYBOARDDELAY, 0, out, 0)) return (Math.min(out[0], 3) + 1) * REPEAT_DELAY_STEP_MS;
  } catch {
    /* falls through to the longest delay */
  }
  return 4 * REPEAT_DELAY_STEP_MS;
}

// Only reads the key state; the game still receives the key.
function isKeyDown(vk) {
  const a = load();
  if (!a) return false;
  try {
    return (a.GetAsyncKeyState(vk) & 0x8000) !== 0;
  } catch {
    return false;
  }
}

// Forwards ONE key the player pressed (ESC tap); creates no new game action.
function sendKeyTap(vk) {
  const a = load();
  if (!a) return false;
  kb(a, vk, 0);
  kb(a, vk, 0x0002);
  return true;
}

// Only after the player picks a search in the quick menu: one choice = one key pair.
function sendCtrlTap(vk) {
  const a = load();
  if (!a) return false;
  const VK_CONTROL = 0x11;
  const KEYUP = 0x0002;
  kb(a, VK_CONTROL, 0);
  kb(a, vk, 0);
  kb(a, vk, KEYUP);
  kb(a, VK_CONTROL, KEYUP);
  return true;
}

// Without this hook, hotkeys came back 0-400 ms after the game got focus and the first key was lost.
// Out of context: Windows only notifies this process; nothing is injected.
let fgHook = null;
function watchForeground(onChange) {
  const a = load();
  if (!a || fgHook) return !!fgHook;
  try {
    const { koffi } = a;
    const user32 = koffi.load('user32.dll');
    const WinEventProc = koffi.proto('void __stdcall GdeWinEventProc(void* hook, uint32_t event, void* hwnd, int32_t idObject, int32_t idChild, uint32_t thread, uint32_t time)');
    const SetWinEventHook = user32.func('void* __stdcall SetWinEventHook(uint32_t min, uint32_t max, void* mod, GdeWinEventProc* cb, uint32_t pid, uint32_t tid, uint32_t flags)');
    const EVENT_SYSTEM_FOREGROUND = 0x0003;
    const WINEVENT_OUTOFCONTEXT = 0x0000;
    // Runs on the main thread's message loop: the work is deferred so the notice returns right away.
    const cb = koffi.register(() => setImmediate(onChange), koffi.pointer(WinEventProc));
    const hook = SetWinEventHook(EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND, null, cb, 0, 0, WINEVENT_OUTOFCONTEXT);
    if (!hook) {
      koffi.unregister(cb);
      return false;
    }
    fgHook = { hook, cb }; // kept referenced for the whole run (a collected callback would crash the process)
    return true;
  } catch (err) {
    console.warn('[win32] aviso de troca de janela indisponível:', err.message);
    return false;
  }
}

const GW_HWNDNEXT = 2;
/** Safety limit when walking the desktop windows (a normal desktop has a few hundred). */
const MAX_WINDOWS = 20000;

// Rank from the top (0 = front), -1 when not found, null without Windows.
function windowZOrder(handles) {
  const a = load();
  if (!a || !handles.length) return null;
  try {
    const want = new Map(handles.map((b, i) => [b.length >= 8 ? b.readBigUInt64LE(0) : BigInt(b.readUInt32LE(0)), i]));
    const rank = handles.map(() => -1);
    let found = 0;
    for (let h = a.GetTopWindow(null), n = 0; h && n < MAX_WINDOWS && found < handles.length; h = a.GetWindow(h, GW_HWNDNEXT), n++) {
      const i = want.get(BigInt(a.koffi.address(h)));
      if (i !== undefined && rank[i] < 0) rank[i] = found++;
    }
    return rank;
  } catch {
    return null;
  }
}

const DWMWA_CLOAKED = 14;
const GWL_EXSTYLE = -20;
const WS_EX_TOPMOST = 0x8;

function shownOnScreen(a, h) {
  if (!a.IsWindowVisible(h) || a.IsIconic(h)) return false;
  const cloaked = [0];
  if (a.DwmGetWindowAttribute && a.DwmGetWindowAttribute(h, DWMWA_CLOAKED, cloaked, 4) === 0 && cloaked[0]) return false;
  const r = {};
  return !!a.GetWindowRect(h, r) && r.right > r.left && r.bottom > r.top;
}

// The game, only when it is the first window on screen under ours (never pulled over another program); null otherwise.
function gameWindowBelow(handle) {
  const a = load();
  if (!a || !a.IsIconic || !a.GetWindowRect || !handle) return null;
  try {
    const start = handle.length >= 8 ? handle.readBigUInt64LE(0) : BigInt(handle.readUInt32LE(0));
    let passed = false;
    for (let h = a.GetTopWindow(null), n = 0; h && n < MAX_WINDOWS; h = a.GetWindow(h, GW_HWNDNEXT), n++) {
      if (!passed) {
        passed = BigInt(a.koffi.address(h)) === start;
        continue;
      }
      const pid = [0];
      a.GetWindowThreadProcessId(h, pid);
      if (pid[0] === process.pid || !shownOnScreen(a, h)) continue;
      const title = readWide(a.GetWindowTextW, h);
      const cls = readWide(a.GetClassNameW, h);
      if (matchGame(cls, title) || matchByExe(a, h, cls, title)) return h;
      // Always-on-top overlays (GPU, other tools) may sit between the Guide and the game; a normal window stops the search.
      if (a.GetWindowLongPtrW && Number(a.GetWindowLongPtrW(h, GWL_EXSTYLE)) & WS_EX_TOPMOST) continue;
      return null;
    }
  } catch {
    /* not found */
  }
  return null;
}

module.exports = { runningGameFolder, copyItemAfterRelease, cancelCopyAfterRelease, sameWindow, gameWindowBelow, gameClientRect, windowZOrder, watchForeground, setExtraTitle, foregroundHandle, restoreForeground, focusGameWindow, copyItemForPrice, copyDeadline, COPY_WAIT_MS, modifiersOf, foregroundInfo, foregroundGameElevated, gameWindowExists, sendItemCopy, clipboardSequence,
  clipboardHasFiles,
  disableWindowTransitions, sendChatPaste, isKeyDown, keyRepeatDelayMs, vkOf, sendKeyTap, sendCtrlTap };
