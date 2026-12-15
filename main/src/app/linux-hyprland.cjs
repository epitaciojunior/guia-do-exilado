'use strict';
// Linux / Omarchy (Hyprland + XWayland) platform backend matching win32.cjs exports.
// Reads only window metadata (Hyprland IPC + /proc/<pid>/environ|cwd) and XWayland key/button state.
// Never reads game memory or injects into processes; sends keys only from ONE player action with PoE2 focused.

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const BROWSER_TITLE = /(google chrome|microsoft.{0,2}edge|mozilla firefox|brave|opera|vivaldi|chromium|\barc\b|youtube|twitch|discord|reddit|\bpáginas?\b|\bpages?\b|ghostty|alacritty|kitty|foot|wezterm|code|antigravity)/i;
const POE_EXE = /^pathofexile(_x64)?(steam|egs)?(_kg)?\.exe$/i;
const POE2_STEAM_CLASS = 'steam_app_2694490';
const POE1_STEAM_CLASS = 'steam_app_238960';

const COPY_WAIT_MS = 1500;
const COPY_HOLD_MAX_MS = 10000;
const COPY_MODS_HOLD_MS = 50;
const RELEASE_POLL_MS = 10;
const BUSY_RETRY_MS = 400;
const KEYUP = 0x0002;

const MOD_VK = { ctrl: 0x11, control: 0x11, alt: 0x12, shift: 0x10 };
const VK_SHIFT = 0x10;
const VK_CTRL = 0x11;
const VK_ALT = 0x12;

let extraTitle = '';
function setExtraTitle(text) {
  extraTitle = String(text || '').trim().toLowerCase();
}

function normAddr(raw) {
  const s = String(raw || '').trim().toLowerCase().replace(/^0x/, '').replace(/^0+/, '');
  return s ? '0x' + s : '';
}

// ---------- Test / mock hook ----------
let mockBackend = null;
function _setMockBackend(mock) {
  mockBackend = mock || null;
  copyBusy = false;
}

// ---------- Hyprland IPC state ----------
const hypr = {
  checkedAt: 0,
  cmdSock: '',
  eventSock: '',
  available: false,
  bootstrapped: false,
  eventConn: null,
  eventReconnectTimer: null,
  pollTimer: null,
  refreshing: false,
  activeAddr: '',
  activeRawAddr: '',
  activeClass: '',
  activeTitle: '',
  activeWorkspaceId: 0,
  clients: [],
  clientsByAddr: new Map(),
  onChangeCallbacks: new Set(),
  // Last active window that is not one of ours (see ownOverlayOverGame).
  lastForeignAddr: '',
  ownClasses: new Set(),
};

// ---------- Our own overlays ----------
// On Windows a non-focusable overlay never becomes the foreground window. Hyprland still makes it the active
// window when the pointer enters it (follow_mouse), so "active window is not the game" would hide the HUD under
// the cursor, give the focus back to the game, show the HUD again, and so on.
let ownPid = process.pid;
let ownFocusedProbe = null;

// A window of ours that really holds the keyboard (main window, price search, runes search) is known to Electron.
function ownWindowFocused() {
  if (ownFocusedProbe) return !!ownFocusedProbe();
  try {
    const { BrowserWindow } = require('electron');
    return !!BrowserWindow?.getFocusedWindow?.();
  } catch {
    return false;
  }
}

function isOwnClient(client) {
  return !!client && Number(client.pid) === ownPid;
}

function activeIsOwn() {
  if (!hypr.activeAddr) return false;
  const client = hypr.clientsByAddr.get(hypr.activeAddr);
  // A window mapped just now is not in the client list yet: only its class is known.
  return client ? isOwnClient(client) : !!hypr.activeClass && hypr.ownClasses.has(hypr.activeClass);
}

function noteActiveWindow() {
  if (!hypr.activeAddr) hypr.lastForeignAddr = '';
  else if (!activeIsOwn()) hypr.lastForeignAddr = hypr.activeAddr;
}

// The game client when the active window is a non-focusable overlay of ours that took the place of the game.
function ownOverlayOverGame() {
  if (!activeIsOwn() || !hypr.lastForeignAddr || ownWindowFocused()) return null;
  const game = hypr.clientsByAddr.get(hypr.lastForeignAddr);
  return game && game.mapped !== false && matchClient(game) ? game : null;
}

function findHyprSockets() {
  if (process.env.GDE_DISABLE_LIVE_BACKEND === '1') return null;
  const now = Date.now();
  if (hypr.cmdSock && fs.existsSync(hypr.cmdSock)) {
    return { cmdSock: hypr.cmdSock, eventSock: hypr.eventSock };
  }
  if (now - hypr.checkedAt < 3000) return null;
  hypr.checkedAt = now;

  const sig = String(process.env.HYPRLAND_INSTANCE_SIGNATURE || '').trim();
  const runtimeDir = String(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`).trim();
  const bases = [];
  if (sig) {
    bases.push(path.join(runtimeDir, 'hypr', sig), path.join('/tmp/hypr', sig));
  } else {
    for (const root of [path.join(runtimeDir, 'hypr'), '/tmp/hypr']) {
      try {
        const dirs = fs
          .readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => {
            const full = path.join(root, d.name);
            let mtime = 0;
            try {
              mtime = fs.statSync(path.join(full, '.socket.sock')).mtimeMs;
            } catch {
              mtime = 0;
            }
            return { full, mtime };
          })
          .filter((d) => d.mtime > 0)
          .sort((a, b) => b.mtime - a.mtime);
        for (const d of dirs) bases.push(d.full);
      } catch {
        /* ignore */
      }
    }
  }

  for (const base of bases) {
    const cmdSock = path.join(base, '.socket.sock');
    const eventSock = path.join(base, '.socket2.sock');
    if (fs.existsSync(cmdSock)) {
      hypr.cmdSock = cmdSock;
      hypr.eventSock = fs.existsSync(eventSock) ? eventSock : '';
      hypr.available = true;
      return { cmdSock: hypr.cmdSock, eventSock: hypr.eventSock };
    }
  }
  hypr.available = false;
  return null;
}

function hyprRequest(command, timeoutMs = 400) {
  return new Promise((resolve) => {
    const socks = findHyprSockets();
    if (!socks) return resolve('');
    let out = '';
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      resolve(val);
    };
    const conn = net.createConnection(socks.cmdSock);
    conn.setEncoding('utf8');
    conn.setTimeout(timeoutMs, () => {
      conn.destroy();
      finish('');
    });
    conn.on('connect', () => {
      conn.write(command);
    });
    conn.on('data', (chunk) => {
      out += chunk;
    });
    conn.on('end', () => finish(out));
    conn.on('error', () => finish(''));
    conn.on('close', () => finish(out));
  });
}

function applyClientsList(list) {
  if (!Array.isArray(list)) return;
  hypr.clients = list;
  const map = new Map();
  for (const c of list) {
    if (!c || typeof c !== 'object') continue;
    const key = normAddr(c.address);
    if (key) map.set(key, c);
    if (isOwnClient(c) && c.class) hypr.ownClasses.add(String(c.class));
  }
  hypr.clientsByAddr = map;
  if (hypr.activeAddr && map.has(hypr.activeAddr)) {
    const fg = map.get(hypr.activeAddr);
    hypr.activeRawAddr = String(fg.address || hypr.activeRawAddr);
    hypr.activeClass = String(fg.class || fg.initialClass || '');
    hypr.activeTitle = String(fg.title || fg.initialTitle || '');
    hypr.activeWorkspaceId = Number(fg.workspace?.id) || hypr.activeWorkspaceId;
  }
  noteActiveWindow();
}

function applyActiveWindow(aw) {
  if (!aw || typeof aw !== 'object') return;
  const key = normAddr(aw.address);
  hypr.activeAddr = key;
  hypr.activeRawAddr = key ? String(aw.address || key) : '';
  hypr.activeClass = String(aw.class || aw.initialClass || '');
  hypr.activeTitle = String(aw.title || aw.initialTitle || '');
  if (aw.workspace?.id) hypr.activeWorkspaceId = Number(aw.workspace.id) || 0;
  noteActiveWindow();
}

async function refreshHyprState() {
  if (hypr.refreshing || !findHyprSockets()) return;
  hypr.refreshing = true;
  try {
    const [awRaw, clRaw] = await Promise.all([hyprRequest('j/activewindow'), hyprRequest('j/clients')]);
    if (awRaw) {
      try {
        applyActiveWindow(JSON.parse(awRaw));
      } catch {
        /* ignore malformed frame */
      }
    }
    if (clRaw) {
      try {
        applyClientsList(JSON.parse(clRaw));
      } catch {
        /* ignore malformed frame */
      }
    }
  } finally {
    hypr.refreshing = false;
  }
}

function bootstrapHyprOnce() {
  if (mockBackend) return true;
  if (hypr.bootstrapped) return hypr.available;
  const socks = findHyprSockets();
  if (!socks) return false;
  hypr.bootstrapped = true;
  try {
    const awOut = execFileSync('hyprctl', ['-j', 'activewindow'], {
      encoding: 'utf8',
      timeout: 350,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (awOut) applyActiveWindow(JSON.parse(awOut));
    const clOut = execFileSync('hyprctl', ['-j', 'clients'], {
      encoding: 'utf8',
      timeout: 350,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (clOut) applyClientsList(JSON.parse(clOut));
  } catch {
    /* fallback to async socket */
  }
  startHyprBackgroundLoop();
  return hypr.available;
}

function emitForegroundChange() {
  for (const cb of hypr.onChangeCallbacks) {
    setImmediate(() => {
      try {
        cb();
      } catch {
        /* ignore */
      }
    });
  }
}

function handleHyprEventLine(line) {
  const idx = line.indexOf('>>');
  if (idx <= 0) return;
  const ev = line.slice(0, idx);
  const data = line.slice(idx + 2);
  if (ev === 'activewindowv2') {
    const next = normAddr(data);
    const changed = next !== hypr.activeAddr;
    hypr.activeAddr = next;
    if (!next) {
      hypr.activeRawAddr = '';
      hypr.activeClass = '';
      hypr.activeTitle = '';
    } else if (hypr.clientsByAddr.has(next)) {
      const c = hypr.clientsByAddr.get(next);
      hypr.activeRawAddr = String(c.address || next);
      hypr.activeClass = String(c.class || c.initialClass || '');
      hypr.activeTitle = String(c.title || c.initialTitle || '');
      if (c.workspace?.id) hypr.activeWorkspaceId = Number(c.workspace.id) || hypr.activeWorkspaceId;
    } else {
      hypr.activeRawAddr = next;
      void refreshHyprState();
    }
    noteActiveWindow();
    if (changed) emitForegroundChange();
  } else if (ev === 'activewindow') {
    const comma = data.indexOf(',');
    if (comma >= 0) {
      hypr.activeClass = data.slice(0, comma);
      hypr.activeTitle = data.slice(comma + 1);
      emitForegroundChange();
    }
  } else if (ev === 'workspacev2') {
    const comma = data.indexOf(',');
    const id = Number(comma >= 0 ? data.slice(0, comma) : data);
    if (id) hypr.activeWorkspaceId = id;
  } else if (
    ev === 'openwindow' ||
    ev === 'closewindow' ||
    ev === 'windowtitlev2' ||
    ev === 'movewindowv2' ||
    ev === 'fullscreen'
  ) {
    void refreshHyprState();
  }
}

function connectHyprEvents() {
  if (hypr.eventConn || process.env.GDE_DISABLE_LIVE_BACKEND === '1') return;
  const socks = findHyprSockets();
  if (!socks || !socks.eventSock) return;

  let buf = '';
  const conn = net.createConnection(socks.eventSock);
  conn.setEncoding('utf8');
  conn.unref?.();
  hypr.eventConn = conn;

  conn.on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) handleHyprEventLine(line);
    }
  });

  const scheduleReconnect = () => {
    if (hypr.eventConn === conn) hypr.eventConn = null;
    if (hypr.eventReconnectTimer) return;
    hypr.eventReconnectTimer = setTimeout(() => {
      hypr.eventReconnectTimer = null;
      void refreshHyprState();
      connectHyprEvents();
    }, 2000);
    hypr.eventReconnectTimer.unref?.();
  };

  conn.on('error', scheduleReconnect);
  conn.on('close', scheduleReconnect);
}

function startHyprBackgroundLoop() {
  connectHyprEvents();
  if (!hypr.pollTimer) {
    hypr.pollTimer = setInterval(() => {
      void refreshHyprState();
    }, 1500);
    hypr.pollTimer.unref?.();
  }
}

// ---------- Process folder inspection (/proc/<pid>) ----------
const procFolderCache = new Map();

function resolveProcGameFolder(pid) {
  const nPid = Number(pid) || 0;
  if (nPid <= 0) return '';
  if (procFolderCache.has(nPid)) return procFolderCache.get(nPid);

  let folder = '';
  try {
    const envRaw = fs.readFileSync(`/proc/${nPid}/environ`, 'utf8');
    for (const entry of envRaw.split('\0')) {
      if (entry.startsWith('STEAM_COMPAT_INSTALL_PATH=')) {
        const val = entry.slice('STEAM_COMPAT_INSTALL_PATH='.length).trim();
        if (val && /path\s*of\s*exile\s*2/i.test(val) && fs.existsSync(val)) {
          folder = val;
          break;
        }
      }
    }
  } catch {
    /* process may have exited or belong to another namespace */
  }

  if (!folder) {
    try {
      const cwd = fs.readlinkSync(`/proc/${nPid}/cwd`);
      if (cwd && /path\s*of\s*exile\s*2/i.test(cwd) && fs.existsSync(cwd)) folder = cwd;
    } catch {
      /* ignore */
    }
  }

  if (!folder) {
    try {
      const cmdRaw = fs.readFileSync(`/proc/${nPid}/cmdline`, 'utf8');
      for (const arg of cmdRaw.split('\0')) {
        if (!arg) continue;
        const posix = arg.replace(/^[zZ]:[\\/]/, '/').replace(/\\/g, '/');
        const base = path.posix.basename(posix);
        if (POE_EXE.test(base) && /path\s*of\s*exile\s*2/i.test(posix)) {
          const dir = path.posix.dirname(posix);
          if (fs.existsSync(dir)) {
            folder = dir;
            break;
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  if (procFolderCache.size > 128) procFolderCache.clear();
  if (folder) procFolderCache.set(nPid, folder);
  return folder;
}

function matchGame(className, title, initialClass = '') {
  const cls = String(className || '').trim();
  const initCls = String(initialClass || '').trim();
  const t = String(title || '');
  const lowCls = cls.toLowerCase();
  const lowInit = initCls.toLowerCase();

  if (lowCls === POE1_STEAM_CLASS || lowInit === POE1_STEAM_CLASS) return '';

  const isPoe2Class =
    cls === 'POEWindowClass' ||
    lowCls === POE2_STEAM_CLASS ||
    lowInit === POE2_STEAM_CLASS ||
    POE_EXE.test(cls) ||
    POE_EXE.test(initCls);

  if (isPoe2Class && /path of exile 2/i.test(t)) return 'classe+título';
  if (extraTitle && t.toLowerCase().includes(extraTitle) && !BROWSER_TITLE.test(t)) return 'título do jogador';
  if (/^path of exile 2\b/i.test(t.trim()) && t.length <= 60 && !BROWSER_TITLE.test(t)) return 'só título';
  if ((lowCls === POE2_STEAM_CLASS || lowInit === POE2_STEAM_CLASS) && !BROWSER_TITLE.test(t)) return 'só classe';
  if (cls === 'POEWindowClass' && !/^path of exile\s*$/i.test(t.trim())) return 'só classe';
  return '';
}

function matchClient(client) {
  if (!client || typeof client !== 'object') return '';
  const via = matchGame(client.class, client.title, client.initialClass);
  if (via) return via;
  if (BROWSER_TITLE.test(String(client.title || ''))) return '';
  if (client.pid && resolveProcGameFolder(client.pid)) return 'executável';
  return '';
}

function findPoeClient() {
  if (mockBackend?.findPoeClient) return mockBackend.findPoeClient();
  bootstrapHyprOnce();
  if (hypr.activeAddr && hypr.clientsByAddr.has(hypr.activeAddr)) {
    const active = hypr.clientsByAddr.get(hypr.activeAddr);
    if (matchClient(active)) return active;
  }
  for (const c of hypr.clients) {
    if (c && c.mapped !== false && matchClient(c)) return c;
  }
  return null;
}

// ---------- X11 + XTest keyboard & pointer state via koffi ----------
let x11Api = null;
let x11LastTryAt = 0;

function loadX11() {
  if (mockBackend?.x11) return mockBackend.x11;
  if (process.env.GDE_DISABLE_LIVE_BACKEND === '1') return null;
  if (x11Api) return x11Api;
  if (!process.env.DISPLAY) return null;
  const now = Date.now();
  if (now - x11LastTryAt < 3000) return null;
  x11LastTryAt = now;

  try {
    const koffi = require('koffi');
    const x11 = koffi.load('libX11.so.6');
    let xtst = null;
    try {
      xtst = koffi.load('libXtst.so.6');
    } catch {
      xtst = null;
    }

    const XErrorHandler = koffi.proto('int GdeX11ErrHandler(void* display, void* err)');
    const XSetErrorHandler = x11.func('void* XSetErrorHandler(GdeX11ErrHandler* handler)');
    const errCb = koffi.register(() => 0, koffi.pointer(XErrorHandler));
    XSetErrorHandler(errCb);

    const XOpenDisplay = x11.func('void* XOpenDisplay(const char* name)');
    const dpy = XOpenDisplay(null);
    if (!dpy) {
      koffi.unregister(errCb);
      return null;
    }

    const XDefaultRootWindow = x11.func('uintptr_t XDefaultRootWindow(void* dpy)');
    const root = XDefaultRootWindow(dpy);

    x11Api = {
      dpy,
      root,
      errCb,
      XQueryPointer: x11.func(
        'int XQueryPointer(void* dpy, uintptr_t w, _Out_ uintptr_t* root_ret, _Out_ uintptr_t* child_ret, _Out_ int* rx, _Out_ int* ry, _Out_ int* wx, _Out_ int* wy, _Out_ uint32_t* mask_ret)',
      ),
      XQueryKeymap: x11.func('int XQueryKeymap(void* dpy, _Out_ uint8_t* keys_ret)'),
      XKeysymToKeycode: x11.func('uint8_t XKeysymToKeycode(void* dpy, uintptr_t keysym)'),
      XFlush: x11.func('int XFlush(void* dpy)'),
      XTestFakeKeyEvent: xtst
        ? xtst.func('int XTestFakeKeyEvent(void* dpy, uint32_t keycode, int is_press, uintptr_t delay)')
        : null,
      keycodeCache: new Map(),
    };
    return x11Api;
  } catch (err) {
    console.warn('[linux-hyprland] X11/XTest indisponível:', err.message);
    return null;
  }
}

const VK_TO_KEYSYMS = new Map([
  [0x08, [0xff08]], // BackSpace
  [0x09, [0xff09]], // Tab
  [0x0d, [0xff0d]], // Return
  [0x10, [0xffe1, 0xffe2]], // Shift_L, Shift_R
  [0x11, [0xffe3, 0xffe4]], // Control_L, Control_R
  [0x12, [0xffe9, 0xffea]], // Alt_L, Alt_R
  [0x14, [0xffe5]], // Caps_Lock
  [0x1b, [0xff1b]], // Escape
  [0x20, [0x0020]], // space
  [0x21, [0xff55]], // Page_Up
  [0x22, [0xff56]], // Page_Down
  [0x23, [0xff57]], // End
  [0x24, [0xff50]], // Home
  [0x25, [0xff51]], // Left
  [0x26, [0xff52]], // Up
  [0x27, [0xff53]], // Right
  [0x28, [0xff54]], // Down
  [0x2d, [0xff63]], // Insert
  [0x2e, [0xffff]], // Delete
  [0x6b, [0xffab]], // KP_Add
  [0x6d, [0xffad]], // KP_Subtract
  [0xbb, [0x003d]], // equal / plus
  [0xbd, [0x002d]], // minus
]);

function vkToKeysyms(vk) {
  if (VK_TO_KEYSYMS.has(vk)) return VK_TO_KEYSYMS.get(vk);
  if (vk >= 0x41 && vk <= 0x5a) return [vk + 0x20]; // 'A'..'Z' -> XK_a..XK_z
  if (vk >= 0x30 && vk <= 0x39) return [vk]; // '0'..'9'
  if (vk >= 0x70 && vk <= 0x87) return [0xffbe + (vk - 0x70)]; // F1..F24
  if (vk >= 0x60 && vk <= 0x69) return [0xffb0 + (vk - 0x60)]; // KP_0..KP_9
  return [];
}

function vkToHyprKeyName(vk) {
  if (vk >= 0x41 && vk <= 0x5a) return String.fromCharCode(vk + 0x20);
  if (vk >= 0x30 && vk <= 0x39) return String.fromCharCode(vk);
  if (vk >= 0x70 && vk <= 0x87) return 'F' + String(vk - 0x70 + 1);
  if (vk >= 0x60 && vk <= 0x69) return 'KP_' + String(vk - 0x60);
  const names = {
    0x08: 'BackSpace',
    0x09: 'Tab',
    0x0d: 'Return',
    0x14: 'Caps_Lock',
    0x1b: 'Escape',
    0x20: 'space',
    0x21: 'Prior',
    0x22: 'Next',
    0x23: 'End',
    0x24: 'Home',
    0x25: 'Left',
    0x26: 'Up',
    0x27: 'Right',
    0x28: 'Down',
    0x2d: 'Insert',
    0x2e: 'Delete',
    0x6b: 'KP_Add',
    0x6d: 'KP_Subtract',
    0xbb: 'equal',
    0xbd: 'minus',
  };
  return names[vk] || '';
}

function keycodesForVk(x, vk) {
  if (x.keycodeCache.has(vk)) return x.keycodeCache.get(vk);
  const syms = vkToKeysyms(vk);
  const codes = [];
  for (const sym of syms) {
    const kc = x.XKeysymToKeycode(x.dpy, sym);
    if (kc) codes.push(kc);
  }
  x.keycodeCache.set(vk, codes);
  return codes;
}

function queryPointerMask(x) {
  const rr = [0], cr = [0], rx = [0], ry = [0], wx = [0], wy = [0], mask = [0];
  if (!x.XQueryPointer(x.dpy, x.root, rr, cr, rx, ry, wx, wy, mask)) return null;
  return mask[0] >>> 0;
}

function isKeyDown(vk) {
  if (mockBackend?.isKeyDown) return !!mockBackend.isKeyDown(vk);
  const x = loadX11();
  if (!x) return false;
  try {
    if (vk === 0x01 || vk === 0x02 || vk === 0x04) {
      const mask = queryPointerMask(x);
      if (mask === null) return false;
      if (vk === 0x01) return (mask & (1 << 8)) !== 0; // Button1Mask
      if (vk === 0x02) return (mask & (1 << 10)) !== 0; // Button3Mask
      return (mask & (1 << 9)) !== 0; // Button2Mask
    }
    const codes = keycodesForVk(x, vk);
    if (!codes.length) return false;
    const map = new Uint8Array(32);
    x.XQueryKeymap(x.dpy, map);
    for (const kc of codes) {
      if ((map[kc >> 3] & (1 << (kc & 7))) !== 0) return true;
    }
    return false;
  } catch {
    return false;
  }
}

function sendXTestKey(vk, flags) {
  if (mockBackend?.kb) {
    mockBackend.kb(vk, flags);
    return true;
  }
  const x = loadX11();
  if (!x || !x.XTestFakeKeyEvent) return false;
  const codes = keycodesForVk(x, vk);
  if (!codes.length) return false;
  const isPress = (flags & KEYUP) === 0 ? 1 : 0;
  try {
    x.XTestFakeKeyEvent(x.dpy, codes[0], isPress, 0);
    x.XFlush(x.dpy);
    return true;
  } catch {
    return false;
  }
}

function poeUsesNativeWayland() {
  const poe = findPoeClient();
  return !!(poe && poe.xwayland === false);
}

function sendHyprShortcut(mods, keyName) {
  if (mockBackend?.sendHyprShortcut) {
    mockBackend.sendHyprShortcut(mods, keyName);
    return true;
  }
  const poe = findPoeClient();
  const target = poe?.address ? `, address:${poe.address}` : ', activewindow';
  const modStr = mods.join(' ');
  void hyprRequest(`dispatch sendshortcut ${modStr}, ${keyName}${target}`);
  return true;
}

function vkOf(token) {
  const t = String(token || '').trim();
  const low = t.toLowerCase();
  if (MOD_VK[low]) return MOD_VK[low];
  if (/^[a-z]$/i.test(t)) return t.toUpperCase().charCodeAt(0);
  if (/^[0-9]$/.test(t)) return t.charCodeAt(0);
  const f = /^f(\d{1,2})$/i.exec(t);
  if (f && Number(f[1]) >= 1 && Number(f[1]) <= 24) return 0x70 + Number(f[1]) - 1;
  const num = /^num([0-9])$/.exec(low);
  if (num) return 0x60 + Number(num[1]);
  const map = {
    space: 0x20,
    tab: 0x09,
    enter: 0x0d,
    return: 0x0d,
    backspace: 0x08,
    delete: 0x2e,
    insert: 0x2d,
    home: 0x24,
    end: 0x23,
    pageup: 0x21,
    pagedown: 0x22,
    up: 0x26,
    down: 0x28,
    left: 0x25,
    right: 0x27,
    capslock: 0x14,
    escape: 0x1b,
    esc: 0x1b,
  };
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

// ---------- Public win32-compatible API ----------

function foregroundInfo() {
  if (mockBackend?.foregroundInfo) return mockBackend.foregroundInfo();
  if (!bootstrapHyprOnce()) {
    return { available: false, poeFocused: false, title: '', className: '' };
  }
  return currentForeground();
}

function currentForeground() {
  // An overlay of ours over the game: the game is still the window the player is using.
  const client = ownOverlayOverGame() || (hypr.activeAddr ? hypr.clientsByAddr.get(hypr.activeAddr) : null);
  const className = client ? String(client.class || client.initialClass || '') : hypr.activeClass;
  const title = client ? String(client.title || client.initialTitle || '') : hypr.activeTitle;
  const via = client ? matchClient(client) : matchGame(className, title);
  return {
    available: true,
    poeFocused: !!via,
    via: via || '',
    title,
    className,
  };
}

function foregroundGameElevated() {
  return false;
}

function gameWindowExists() {
  if (mockBackend?.gameWindowExists) return mockBackend.gameWindowExists();
  if (!bootstrapHyprOnce()) return null;
  return !!findPoeClient();
}

function runningGameFolder() {
  if (mockBackend?.runningGameFolder) return mockBackend.runningGameFolder();
  const poe = findPoeClient();
  if (!poe || !poe.pid) return '';
  return resolveProcGameFolder(poe.pid);
}

function focusGameWindow() {
  if (mockBackend?.focusGameWindow) return mockBackend.focusGameWindow();
  const poe = findPoeClient();
  if (!poe || !poe.address) return false;
  void hyprRequest(`dispatch focuswindow address:${poe.address}`);
  return true;
}

function gameClientRect() {
  if (mockBackend?.gameClientRect) return mockBackend.gameClientRect();
  const poe = findPoeClient();
  if (!poe || poe.hidden || !Array.isArray(poe.at) || !Array.isArray(poe.size)) return null;
  const [x, y] = poe.at;
  const [width, height] = poe.size;
  return width > 0 && height > 0 ? { x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) } : null;
}

function foregroundHandle() {
  if (mockBackend?.foregroundHandle) return mockBackend.foregroundHandle();
  if (!bootstrapHyprOnce() || !hypr.activeAddr) return null;
  // Never an overlay of ours in place of the game: this handle is what gets the focus back later.
  const game = ownOverlayOverGame();
  if (game) return { addr: normAddr(game.address), raw: String(game.address) };
  return { addr: hypr.activeAddr, raw: hypr.activeRawAddr || hypr.activeAddr };
}

function handleAddr(h) {
  if (!h) return '';
  if (typeof h === 'string') return normAddr(h);
  if (typeof h === 'object' && h.addr) return normAddr(h.addr);
  return '';
}

function sameWindow(h1, h2) {
  const a1 = handleAddr(h1);
  const a2 = handleAddr(h2);
  if (a1 && a2) return a1 === a2;
  if (Buffer.isBuffer(h1) && Buffer.isBuffer(h2) && h1.length === h2.length) return h1.equals(h2);
  return false;
}

function restoreForeground(hwnd) {
  if (mockBackend?.restoreForeground) return mockBackend.restoreForeground(hwnd);
  const raw = (hwnd && typeof hwnd === 'object' && hwnd.raw) || handleAddr(hwnd);
  if (!raw) return false;
  void hyprRequest(`dispatch focuswindow address:${raw}`);
  return true;
}

function gameWindowBelow(_handle) {
  const poe = findPoeClient();
  if (!poe || poe.hidden || poe.mapped === false) return null;
  if (hypr.activeWorkspaceId && poe.workspace?.id && poe.workspace.id !== hypr.activeWorkspaceId) return null;
  return { addr: normAddr(poe.address), raw: String(poe.address) };
}

function windowZOrder(_handles) {
  return null;
}

function watchForeground(onChange) {
  if (typeof onChange !== 'function') return false;
  hypr.onChangeCallbacks.add(onChange);
  if (mockBackend) return true;
  if (!bootstrapHyprOnce()) return false;
  connectHyprEvents();
  return !!hypr.eventConn || hypr.available;
}

// ---------- Key actions (1 player action = 1 game action, PoE2 focused) ----------
let copyBusy = false;

function canUseXTest() {
  if (mockBackend?.kb) return true;
  if (poeUsesNativeWayland()) return false;
  const x = loadX11();
  return !!(x && x.XTestFakeKeyEvent);
}

function sendItemCopy() {
  if (copyBusy) return false;
  copyBusy = true;
  setTimeout(() => {
    copyBusy = false;
  }, 260);

  if (!canUseXTest()) {
    return sendHyprShortcut(['CTRL', 'ALT'], 'c');
  }

  sendXTestKey(VK_CTRL, 0);
  setTimeout(() => sendXTestKey(VK_ALT, 0), 8);
  setTimeout(() => sendXTestKey(0x43, 0), 16);
  setTimeout(() => sendXTestKey(0x43, KEYUP), 28);
  setTimeout(() => sendXTestKey(VK_ALT, KEYUP), 48);
  setTimeout(() => sendXTestKey(VK_CTRL, KEYUP), 58);
  setTimeout(() => {
    if (!isKeyDown(VK_ALT)) sendXTestKey(VK_ALT, KEYUP);
    if (!isKeyDown(VK_CTRL)) sendXTestKey(VK_CTRL, KEYUP);
  }, 110);
  return true;
}

const MOD_LABEL = { [VK_SHIFT]: 'Shift', [VK_CTRL]: 'Ctrl', [VK_ALT]: 'Alt' };

function copyItemForPrice(accelerator, _keepMods, report) {
  if (!canUseXTest()) {
    return sendHyprShortcut(['CTRL', 'ALT'], 'c');
  }
  const tokens = String(accelerator || '').split('+').map((x) => x.trim()).filter(Boolean);
  for (const t of tokens) {
    if (MOD_VK[t.toLowerCase()]) continue;
    const vk = vkOf(t);
    if (vk) sendXTestKey(vk, KEYUP);
  }
  if (isKeyDown(VK_SHIFT)) sendXTestKey(VK_SHIFT, KEYUP);
  const held = [VK_SHIFT, VK_CTRL, VK_ALT].filter((vk) => isKeyDown(vk)).map((vk) => MOD_LABEL[vk]);
  const need = [VK_CTRL, VK_ALT].filter((vk) => !isKeyDown(vk));
  for (const vk of need) sendXTestKey(vk, 0);
  sendXTestKey(0x43, 0);
  sendXTestKey(0x43, KEYUP);
  if (need.length) {
    setTimeout(() => {
      for (const vk of [...need].reverse()) sendXTestKey(vk, KEYUP);
    }, COPY_MODS_HOLD_MS);
  }
  report?.({ held, pressedCtrl: need.includes(VK_CTRL) });
  return true;
}

function disableWindowTransitions(_handle) {
  return false;
}

function clipboardHasFiles() {
  return false;
}

let releaseWait = null;
let releaseId = 0;

function cancelCopyAfterRelease(id) {
  if (id !== undefined && id !== releaseId) return;
  if (releaseWait) clearInterval(releaseWait);
  releaseWait = null;
}

function copyItemAfterRelease(accelerator, onSent, canSend = () => true) {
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
    if (canUseXTest()) {
      for (const vk of [...mods].reverse()) if (isKeyDown(vk)) sendXTestKey(vk, KEYUP);
    }
    if (sendItemCopy()) {
      cancelCopyAfterRelease();
      if (onSent) onSent();
    } else if (now - releasedAt > BUSY_RETRY_MS) {
      cancelCopyAfterRelease();
    }
  }, RELEASE_POLL_MS);
  return id;
}

function sendChatPaste(heldAccelerator = '') {
  if (!canUseXTest()) {
    sendHyprShortcut([], 'Return');
    setTimeout(() => sendHyprShortcut(['CTRL'], 'v'), 20);
    setTimeout(() => sendHyprShortcut([], 'Return'), 45);
    return true;
  }
  for (const m of modifiersOf(heldAccelerator)) sendXTestKey(MOD_VK[m], KEYUP);
  sendXTestKey(0x0d, 0);
  sendXTestKey(0x0d, KEYUP);
  sendXTestKey(VK_CTRL, 0);
  sendXTestKey(0x56, 0);
  sendXTestKey(0x56, KEYUP);
  sendXTestKey(VK_CTRL, KEYUP);
  sendXTestKey(0x0d, 0);
  sendXTestKey(0x0d, KEYUP);
  return true;
}

const KEY_TAP_HOLD_MS = 20;

function sendKeyTap(vk) {
  if (!canUseXTest()) {
    const name = vkToHyprKeyName(vk);
    return name ? sendHyprShortcut([], name) : false;
  }
  sendXTestKey(vk, 0);
  setTimeout(() => sendXTestKey(vk, KEYUP), KEY_TAP_HOLD_MS);
  return true;
}

function sendCtrlTap(vk) {
  if (!canUseXTest()) {
    const name = vkToHyprKeyName(vk);
    return name ? sendHyprShortcut(['CTRL'], name) : false;
  }
  sendXTestKey(VK_CTRL, 0);
  sendXTestKey(vk, 0);
  sendXTestKey(vk, KEYUP);
  sendXTestKey(VK_CTRL, KEYUP);
  return true;
}

// ---------- Clipboard change counter (XFixes) ----------
// Stands in for GetClipboardSequenceNumber: without it a copy only counts when its text differs from the last
// one, so asking again for the same item does nothing. Counts owner changes only; never reads the clipboard.
const XFIXES_SELECTION_NOTIFY = 0;
const XFIXES_SET_OWNER_MASK = 1;
const XEVENT_BYTES = 192;
let clipSeq = null;
let clipSeqLastTryAt = 0;

function loadClipSeq(selection = 'CLIPBOARD') {
  if (clipSeq) return clipSeq;
  if (process.env.GDE_DISABLE_LIVE_BACKEND === '1' || !process.env.DISPLAY) return null;
  const now = Date.now();
  if (now - clipSeqLastTryAt < 3000) return null;
  clipSeqLastTryAt = now;
  // The error handler must be in place before any request of ours.
  if (!loadX11()) return null;
  try {
    const koffi = require('koffi');
    const x11 = koffi.load('libX11.so.6');
    const xfixes = koffi.load('libXfixes.so.3');
    // Its own connection: draining its events never touches the key/pointer one.
    const dpy = x11.func('void* XOpenDisplay(const char* name)')(null);
    if (!dpy) return null;
    const base = [0];
    const err = [0];
    if (!xfixes.func('int XFixesQueryExtension(void* dpy, _Out_ int* event_base, _Out_ int* error_base)')(dpy, base, err)) {
      x11.func('int XCloseDisplay(void* dpy)')(dpy);
      return null;
    }
    const atom = x11.func('uintptr_t XInternAtom(void* dpy, const char* name, int only_if_exists)')(dpy, selection, 0);
    const root = x11.func('uintptr_t XDefaultRootWindow(void* dpy)')(dpy);
    xfixes.func('void XFixesSelectSelectionInput(void* dpy, uintptr_t win, uintptr_t selection, unsigned long mask)')(dpy, root, atom, XFIXES_SET_OWNER_MASK);
    const XPending = x11.func('int XPending(void* dpy)');
    XPending(dpy);
    clipSeq = {
      dpy,
      seq: 1,
      notifyType: base[0] + XFIXES_SELECTION_NOTIFY,
      XPending,
      XNextEvent: x11.func('int XNextEvent(void* dpy, void* event)'),
      event: Buffer.alloc(XEVENT_BYTES),
    };
    return clipSeq;
  } catch (err) {
    console.warn('[linux-hyprland] XFixes indisponível:', err.message);
    return null;
  }
}

// null = no counter (callers then compare the text, as before).
function clipboardSequence() {
  if (mockBackend?.clipboardSequence) return mockBackend.clipboardSequence();
  const c = loadClipSeq();
  if (!c) return null;
  try {
    // Bounded: a flood of events must not hold the main process.
    for (let i = 0; i < 256 && c.XPending(c.dpy) > 0; i++) {
      c.XNextEvent(c.dpy, c.event);
      if (c.event.readInt32LE(0) === c.notifyType) c.seq++;
    }
  } catch {
    return null;
  }
  return c.seq;
}

function copyDeadline(pending, accelerator, now = Date.now()) {
  const keys = String(accelerator || '').split('+').map((t) => vkOf(t)).filter(Boolean);
  const held = keys.some((vk) => isKeyDown(vk));
  if (held && now - pending.since < COPY_HOLD_MAX_MS) return Math.max(pending.until, now + COPY_WAIT_MS);
  return pending.until;
}

function keyRepeatDelayMs() {
  return 500;
}

module.exports = {
  runningGameFolder,
  copyItemAfterRelease,
  cancelCopyAfterRelease,
  sameWindow,
  gameWindowBelow,
  gameClientRect,
  windowZOrder,
  watchForeground,
  setExtraTitle,
  foregroundHandle,
  restoreForeground,
  focusGameWindow,
  copyItemForPrice,
  copyDeadline,
  COPY_WAIT_MS,
  modifiersOf,
  foregroundInfo,
  foregroundGameElevated,
  gameWindowExists,
  sendItemCopy,
  clipboardSequence,
  clipboardHasFiles,
  disableWindowTransitions,
  sendChatPaste,
  isKeyDown,
  keyRepeatDelayMs,
  vkOf,
  sendKeyTap,
  sendCtrlTap,
  _internals: {
    normAddr,
    matchGame,
    matchClient,
    applyClientsList,
    applyActiveWindow,
    handleHyprEventLine,
    currentForeground,
    loadClipSeq,
    _setOwnProcess(pid, focusedProbe) {
      ownPid = pid || process.pid;
      ownFocusedProbe = focusedProbe || null;
    },
    vkToKeysyms,
    vkToHyprKeyName,
    resolveProcGameFolder,
    _setMockBackend,
    hypr,
  },
};
