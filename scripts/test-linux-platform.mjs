// Usage: npm run test:linux
// Hermetic tests for Linux / Omarchy (Hyprland + Steam Proton + LuaJIT) platform support.
// Never connects to the live Hyprland compositor or X11 display (GDE_DISABLE_LIVE_BACKEND=1).

process.env.GDE_DISABLE_LIVE_BACKEND = '1';

import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

const platform = require('../main/src/app/win32.cjs');
const linux = require('../main/src/app/linux-hyprland.cjs');
const poePaths = require('../main/src/host-files/poe-paths.cjs');
const filterPaths = require('../main/src/lootfilter/filter-paths.cjs');
const pobDiscovery = require('../main/src/pob/pob-discovery.cjs');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log('ok -', name);
  } catch (err) {
    failed++;
    console.error('FALHOU -', name, '\n ', err?.stack || err);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await test('win32.cjs delegates to linux-hyprland.cjs on Linux with all 27 public exports', () => {
  assert.equal(platform.foregroundInfo, linux.foregroundInfo);
  const expected = [
    'runningGameFolder', 'copyItemAfterRelease', 'cancelCopyAfterRelease', 'sameWindow',
    'gameWindowBelow', 'gameClientRect', 'windowZOrder', 'watchForeground', 'setExtraTitle',
    'foregroundHandle', 'restoreForeground', 'focusGameWindow', 'copyItemForPrice', 'copyDeadline',
    'COPY_WAIT_MS', 'modifiersOf', 'foregroundInfo', 'foregroundGameElevated', 'gameWindowExists',
    'sendItemCopy', 'clipboardSequence', 'clipboardHasFiles', 'disableWindowTransitions',
    'sendChatPaste', 'isKeyDown', 'keyRepeatDelayMs',
    'vkOf', 'sendKeyTap', 'sendCtrlTap',
  ];
  for (const k of expected) {
    assert.ok(k in platform, `missing export: ${k}`);
  }
});

await test('matchGame recognizes Steam Proton PoE 2 and excludes PoE 1, browsers and terminals', () => {
  const { matchGame } = linux._internals;
  assert.equal(matchGame('steam_app_2694490', 'Path of Exile 2'), 'classe+título');
  assert.equal(matchGame('steam_app_2694490', ''), 'só classe');
  assert.equal(matchGame('POEWindowClass', 'Path of Exile 2'), 'classe+título');
  assert.equal(matchGame('steam_app_238960', 'Path of Exile'), '');
  assert.equal(matchGame('POEWindowClass', 'Path of Exile'), '');
  assert.equal(matchGame('firefox', 'Path of Exile 2 - Mozilla Firefox'), '');
  assert.equal(matchGame('com.mitchellh.ghostty', 'Path of Exile 2 - Ghostty'), '');
  linux.setExtraTitle('Meu PoE Custom');
  assert.equal(matchGame('custom_wm_class', 'Meu PoE Custom'), 'título do jogador');
  assert.equal(matchGame('firefox', 'Meu PoE Custom - Chromium'), '');
  linux.setExtraTitle('');
});

await test('Hyprland clients + activewindowv2 address normalization + geometry + focus events', async () => {
  const { applyClientsList, handleHyprEventLine, hypr } = linux._internals;
  hypr.available = true;
  hypr.bootstrapped = true;

  applyClientsList([
    {
      address: '0x55d8f4c2a1b0',
      mapped: true,
      hidden: false,
      at: [0, 0],
      size: [2560, 1440],
      workspace: { id: 1, name: '1' },
      class: 'steam_app_2694490',
      initialClass: 'steam_app_2694490',
      title: 'Path of Exile 2',
      pid: -1,
      xwayland: true,
    },
    {
      address: '0x55d8f4c2ffff',
      mapped: true,
      hidden: false,
      at: [100, 100],
      size: [1200, 800],
      workspace: { id: 2, name: '2' },
      class: 'com.mitchellh.ghostty',
      title: 'Ghostty',
      pid: -1,
      xwayland: false,
    },
  ]);

  let changes = 0;
  linux.watchForeground(() => changes++);

  // Hyprland socket2 sends activewindowv2 WITHOUT 0x prefix
  handleHyprEventLine('activewindowv2>>55d8f4c2a1b0');
  await sleep(15);
  assert.equal(changes, 1);

  const fg1 = linux.foregroundInfo();
  assert.equal(fg1.available, true);
  assert.equal(fg1.poeFocused, true);
  assert.equal(fg1.className, 'steam_app_2694490');
  assert.deepEqual(linux.gameClientRect(), { x: 0, y: 0, width: 2560, height: 1440 });

  const h1 = linux.foregroundHandle();
  assert.ok(h1 && linux.sameWindow(h1, '0x0055d8f4c2a1b0'));

  // Switch focus to Ghostty
  handleHyprEventLine('activewindowv2>>55d8f4c2ffff');
  await sleep(15);
  assert.equal(changes, 2);
  const fg2 = linux.foregroundInfo();
  assert.equal(fg2.poeFocused, false);
  assert.equal(fg2.className, 'com.mitchellh.ghostty');
});

await test('own non-focusable overlay active over the game still counts as the game in front', async () => {
  const { applyClientsList, handleHyprEventLine, hypr, _setOwnProcess } = linux._internals;
  hypr.available = true;
  hypr.bootstrapped = true;
  let focused = false;
  _setOwnProcess(4242, () => focused);
  try {
    const game = { address: '0x55d8f4c2a1b0', mapped: true, class: 'steam_app_2694490', title: 'Path of Exile 2', pid: 100, at: [0, 0], size: [2560, 1080] };
    const main = { address: '0x55d8f4c20001', mapped: true, class: 'guia-do-exilado', title: 'Guia do Exilado', pid: 4242 };
    const hud = { address: '0x55d8f4c20002', mapped: true, class: 'guia-do-exilado', title: 'Guia do Exilado', pid: 4242 };
    const term = { address: '0x55d8f4c2ffff', mapped: true, class: 'com.mitchellh.ghostty', title: 'Ghostty', pid: 200 };
    applyClientsList([game, main, hud, term]);

    handleHyprEventLine('activewindowv2>>55d8f4c2a1b0');
    assert.equal(linux.foregroundInfo().poeFocused, true);

    // The pointer enters the HUD: Hyprland makes it the active window.
    handleHyprEventLine('activewindow>>guia-do-exilado,Guia do Exilado');
    handleHyprEventLine('activewindowv2>>55d8f4c20002');
    const overHud = linux.foregroundInfo();
    assert.equal(overHud.poeFocused, true);
    assert.equal(overHud.className, 'steam_app_2694490');
    assert.ok(linux.sameWindow(linux.foregroundHandle(), game.address), 'handle is the game, not the overlay');

    // A window of ours that really has the keyboard (main window, price search) is not the game.
    focused = true;
    assert.equal(linux.foregroundInfo().poeFocused, false);
    assert.equal(linux.foregroundInfo().className, 'guia-do-exilado');
    assert.ok(linux.sameWindow(linux.foregroundHandle(), hud.address));
    focused = false;

    // An overlay mapped just now is not in the client list yet: only its class is known.
    handleHyprEventLine('activewindowv2>>55d8f4c2a1b0');
    handleHyprEventLine('activewindow>>guia-do-exilado,Guia do Exilado');
    handleHyprEventLine('activewindowv2>>55d8f4c20099');
    assert.equal(linux.foregroundInfo().poeFocused, true);

    // Coming from another program, an overlay of ours does not make the game focused.
    handleHyprEventLine('activewindowv2>>55d8f4c2ffff');
    handleHyprEventLine('activewindowv2>>55d8f4c20002');
    assert.equal(linux.foregroundInfo().poeFocused, false);

    // The game closed while the overlay was active.
    handleHyprEventLine('activewindowv2>>55d8f4c2a1b0');
    handleHyprEventLine('activewindowv2>>55d8f4c20002');
    applyClientsList([main, hud, term]);
    assert.equal(linux.foregroundInfo().poeFocused, false);

    // No active window at all.
    applyClientsList([game, main, hud, term]);
    handleHyprEventLine('activewindowv2>>55d8f4c2a1b0');
    handleHyprEventLine('activewindowv2>>');
    handleHyprEventLine('activewindowv2>>55d8f4c20002');
    assert.equal(linux.foregroundInfo().poeFocused, false);
  } finally {
    _setOwnProcess(0, null);
  }
});

await test('clipboardSequence has no counter without a live display and follows the backend when mocked', () => {
  assert.equal(linux.clipboardSequence(), null);
  let n = 7;
  linux._internals._setMockBackend({ clipboardSequence: () => n });
  try {
    assert.equal(linux.clipboardSequence(), 7);
    n = 8;
    assert.equal(linux.clipboardSequence(), 8);
  } finally {
    linux._internals._setMockBackend(null);
  }
});

await test('XTest key sequences and Wayland sendshortcut fallback', async () => {
  const down = new Set();
  const sent = [];
  const shortcuts = [];

  linux._internals._setMockBackend({
    isKeyDown: (vk) => down.has(vk),
    kb: (vk, flags) => {
      const up = (flags & 2) !== 0;
      sent.push(`${up ? '-' : '+'}${vk}`);
      if (up) down.delete(vk);
      else down.add(vk);
    },
    sendHyprShortcut: (mods, key) => shortcuts.push([mods, key]),
  });

  try {
    down.add(0x11); // Ctrl held
    linux.copyItemForPrice('Ctrl+D');
    assert.ok(down.has(0x12), 'Alt pressed during copy');
    await sleep(80);
    assert.ok(!down.has(0x12), 'Alt released after hold window');
    assert.ok(sent.includes('+67') && sent.includes('-67'), 'C tapped');

    // Wayland fallback when kb is absent
    linux._internals._setMockBackend({
      isKeyDown: () => false,
      sendHyprShortcut: (mods, key) => shortcuts.push([mods, key]),
    });
    await sleep(280); // wait for copyBusy reset
    linux.sendItemCopy();
    assert.deepEqual(shortcuts[0], [['CTRL', 'ALT'], 'c']);
    linux.sendKeyTap(0x1b);
    assert.deepEqual(shortcuts[1], [[], 'Escape']);
    linux.sendCtrlTap(0x46);
    assert.deepEqual(shortcuts[2], [['CTRL'], 'f']);
  } finally {
    linux._internals._setMockBackend(null);
  }
});

await test('Steam Linux libraryfolders.vdf discovery finds external PoE 2 Client.txt', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gde-steam-home-'));
  const extDrive = fs.mkdtempSync(path.join(os.tmpdir(), 'gde-steam-nvme-'));
  try {
    const steamApps = path.join(tmpHome, '.local', 'share', 'Steam', 'steamapps');
    fs.mkdirSync(steamApps, { recursive: true });
    fs.writeFileSync(
      path.join(steamApps, 'libraryfolders.vdf'),
      `"libraryfolders"\n{\n  "0"\n  {\n    "path" "${path.join(tmpHome, '.local', 'share', 'Steam')}"\n  }\n  "1"\n  {\n    "path" "${extDrive}"\n  }\n}\n`,
    );

    const poeLogs = path.join(extDrive, 'steamapps', 'common', 'Path of Exile 2', 'logs');
    fs.mkdirSync(poeLogs, { recursive: true });
    const clientTxt = path.join(poeLogs, 'Client.txt');
    fs.writeFileSync(clientTxt, '2026/12/12 12:00:00 1 2 [INFO Client 1] Generating level 1 area "g1_1" with seed 1\n');

    const folders = await poePaths.linuxGameFolders(tmpHome);
    const logs = await poePaths.findClientLogs(folders);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].file, fs.realpathSync(clientTxt));
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(extDrive, { recursive: true, force: true });
  }
});

await test('Proton compatdata 2694490 lootfilter directory is discovered automatically', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'gde-filter-home-'));
  try {
    const steamApps = path.join(tmpHome, '.local', 'share', 'Steam', 'steamapps');
    const protonFilterDir = path.join(
      steamApps,
      'compatdata',
      '2694490',
      'pfx',
      'drive_c',
      'users',
      'steamuser',
      'Documents',
      'My Games',
      'Path of Exile 2',
    );
    fs.mkdirSync(path.join(protonFilterDir, 'OnlineFilters'), { recursive: true });
    const cands = filterPaths.gameDirCandidates(path.join(tmpHome, 'Documents'), { HOME: tmpHome });
    const picked = filterPaths.findGameDir(cands);
    assert.equal(picked, protonFilterDir);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

await test('PoB2 Linux discovery validates source/portable layouts with system libluajit-5.1.so', () => {
  const luajitSo = pobDiscovery.findLinuxLuaJitSo();
  assert.ok(luajitSo && fs.existsSync(luajitSo), `libluajit-5.1.so not found: ${luajitSo}`);

  const tmpPob = fs.mkdtempSync(path.join(os.tmpdir(), 'gde-pob2-linux-'));
  try {
    fs.mkdirSync(path.join(tmpPob, 'src', 'Modules'), { recursive: true });
    fs.mkdirSync(path.join(tmpPob, 'src', 'Data'), { recursive: true });
    fs.mkdirSync(path.join(tmpPob, 'runtime', 'lua'), { recursive: true });
    fs.writeFileSync(
      path.join(tmpPob, 'manifest.xml'),
      '<PoBVersion><Version number="0.25.0"/><Source url="https://github.com/PathOfBuildingCommunity/PathOfBuilding-PoE2/"/></PoBVersion>',
    );
    fs.writeFileSync(path.join(tmpPob, 'src', 'Launch.lua'), '-- stub\n');
    fs.writeFileSync(path.join(tmpPob, 'src', 'Modules', 'Main.lua'), '-- stub\n');
    fs.writeFileSync(path.join(tmpPob, 'src', 'Modules', 'Build.lua'), '-- stub\n');
    fs.writeFileSync(path.join(tmpPob, 'src', 'Data', 'ModItem.lua'), '-- stub\n');
    fs.writeFileSync(path.join(tmpPob, 'runtime', 'lua', 'xml.lua'), 'return {}\n');

    const val = pobDiscovery.validatePobPath(tmpPob);
    assert.equal(val.valid, true, val.message);
    assert.equal(val.layout, 'source');
    assert.equal(val.version, '0.25.0');
    assert.equal(val.luaDll, luajitSo);
  } finally {
    fs.rmSync(tmpPob, { recursive: true, force: true });
  }
});

await test('koffi executes Lua 5.1 code in-memory via system libluajit-5.1.so', () => {
  const koffi = require('koffi');
  const luajitSo = pobDiscovery.findLinuxLuaJitSo();
  const lua = koffi.load(luajitSo);
  const luaL_newstate = lua.func('void* __cdecl luaL_newstate()');
  const luaL_openlibs = lua.func('void __cdecl luaL_openlibs(void* L)');
  const luaL_loadstring = lua.func('int __cdecl luaL_loadstring(void* L, const char* s)');
  const lua_pcall = lua.func('int __cdecl lua_pcall(void* L, int nargs, int nresults, int errfunc)');
  const lua_tolstring = lua.func('const char* __cdecl lua_tolstring(void* L, int idx, void* len)');
  const lua_close = lua.func('void __cdecl lua_close(void* L)');

  const L = luaL_newstate();
  assert.ok(L);
  try {
    luaL_openlibs(L);
    assert.equal(luaL_loadstring(L, 'return "omarchy-" .. tostring(20 + 22)'), 0);
    assert.equal(lua_pcall(L, 0, 1, 0), 0);
    assert.equal(lua_tolstring(L, -1, null), 'omarchy-42');
  } finally {
    lua_close(L);
  }
});

await test('Unix domain socket hotkey server dispatches registered hotkeys when active', async () => {
  const Module = require('node:module');
  const origLoad = Module._load;
  const fakeElectron = {
    globalShortcut: {
      register: () => false, // simulates Wayland refusing X11 grab; socket trigger still works!
      unregisterAll: () => {},
      unregister: () => {},
    },
    BrowserWindow: { getFocusedWindow: () => null },
    screen: { getCursorScreenPoint: () => ({ x: 0, y: 0 }), getPrimaryDisplay: () => ({ bounds: { x: 0, y: 0, width: 1920, height: 1080 }, workArea: { x: 0, y: 0, width: 1920, height: 1080 } }) },
    ipcMain: { on: () => {}, handle: () => {} },
    app: { getPath: () => os.tmpdir(), getVersion: () => '0.8.6' },
    clipboard: { readText: async () => '', writeText: async () => {} },
    shell: { openExternal: () => {} },
    protocol: { handle: () => {} },
    net: { fetch: async () => ({}) },
  };
  const tmpSock = path.join(os.tmpdir(), `gde-test-${process.pid}-${Date.now()}.sock`);
  process.env.GDE_HOTKEY_SOCK = tmpSock;

  let socketMod;
  try {
    Module._load = function (req, ...rest) {
      return req === 'electron' ? fakeElectron : origLoad.call(this, req, ...rest);
    };
    const shared = require('../main/src/app/shared.cjs');
    const hotkeys = require('../main/src/shortcuts/hotkeys.cjs');
    socketMod = require('../main/src/shortcuts/linux-hotkey-socket.cjs');

    let copies = 0;
    linux._internals._setMockBackend({
      foregroundInfo: () => ({ available: true, poeFocused: true, className: 'steam_app_2694490', title: 'Path of Exile 2' }),
      isKeyDown: () => false,
      kb: (vk, flags) => {
        if (vk === 0x43 && flags === 0) copies++;
      },
    });

    shared.config = { hotkeys: { omnikey: 'Capslock' }, itemInfo: { omnikey: true } };
    shared.hotkeysActive = true;
    hotkeys.registerHotkeys();
    socketMod.startHotkeySocket();
    await sleep(30);

    const sendCmd = (cmd) =>
      new Promise((resolve, reject) => {
        const c = net.createConnection(tmpSock);
        c.setEncoding('utf8');
        let out = '';
        c.on('connect', () => c.end(cmd));
        c.on('data', (d) => (out += d));
        c.on('end', () => resolve(out.trim()));
        c.on('error', reject);
      });

    assert.equal(await sendCmd('omnikey'), 'ok');
    await sleep(40);
    assert.equal(copies, 1);

    shared.hotkeysActive = false;
    assert.equal(await sendCmd('omnikey'), 'ignored');
  } finally {
    Module._load = origLoad;
    linux._internals._setMockBackend(null);
    socketMod?.stopHotkeySocket();
    delete process.env.GDE_HOTKEY_SOCK;
  }
});

console.log(`\nlinux/omarchy: ${passed} testes OK${failed ? `, ${failed} falharam` : ''}`);
process.exit(failed ? 1 : 0);
