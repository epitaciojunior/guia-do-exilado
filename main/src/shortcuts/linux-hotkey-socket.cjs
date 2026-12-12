'use strict';
// Local Unix domain socket on Linux so Hyprland keybinds or CLI scripts can trigger Guide hotkeys
// even if the game runs in native Wayland mode (where XWayland globalShortcut cannot grab keys).

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const hotkeys = require('./hotkeys.cjs');
const { dlog } = require('../app/debug-log.cjs');

let server = null;
let socketFile = '';

function defaultSocketPath() {
  const dir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
  return path.join(dir, 'guia-do-exilado.sock');
}

function startHotkeySocket() {
  if (process.platform !== 'linux' || server) return;
  socketFile = process.env.GDE_HOTKEY_SOCK || defaultSocketPath();
  try {
    fs.rmSync(socketFile, { force: true });
  } catch {
    /* ignore */
  }
  server = net.createServer((conn) => {
    conn.setEncoding('utf8');
    let data = '';
    conn.on('data', (chunk) => {
      data += chunk;
      if (data.length > 256) conn.destroy();
    });
    conn.on('end', () => {
      const cmd = data.trim();
      const ok = cmd ? hotkeys.triggerHotkey(cmd) : false;
      try {
        conn.end(ok ? 'ok\n' : 'ignored\n');
      } catch {
        /* ignore */
      }
    });
    conn.on('error', () => {});
  });
  server.on('error', (err) => {
    dlog('linux-hotkey-sock erro', { msg: err.message });
  });
  server.listen(socketFile, () => {
    try {
      fs.chmodSync(socketFile, 0o600);
    } catch {
      /* ignore */
    }
  });
  server.unref?.();
}

function stopHotkeySocket() {
  if (server) {
    try {
      server.close();
    } catch {
      /* ignore */
    }
    server = null;
  }
  if (socketFile) {
    try {
      fs.rmSync(socketFile, { force: true });
    } catch {
      /* ignore */
    }
    socketFile = '';
  }
}

module.exports = { startHotkeySocket, stopHotkeySocket, defaultSocketPath };
