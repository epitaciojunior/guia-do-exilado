#!/usr/bin/env node
// Usage: node scripts/gde-hotkey.mjs <action-or-accelerator>
// Examples:
//   node scripts/gde-hotkey.mjs priceCheck
//   node scripts/gde-hotkey.mjs Ctrl+D
//   node scripts/gde-hotkey.mjs openGuide
// Sends a trigger to the running Guia do Exilado Unix socket ($XDG_RUNTIME_DIR/guia-do-exilado.sock).

import net from 'node:net';
import path from 'node:path';

const arg = process.argv.slice(2).join(' ').trim();
if (!arg) {
  console.error('Uso: gde-hotkey <acao|atalho> (ex.: priceCheck, priceLocked, openGuide, Ctrl+D, Alt+L)');
  process.exit(2);
}

const runtimeDir = process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`;
const sockPath = process.env.GDE_HOTKEY_SOCK || path.join(runtimeDir, 'guia-do-exilado.sock');

const conn = net.createConnection(sockPath);
conn.setEncoding('utf8');
conn.setTimeout(1000, () => {
  conn.destroy();
  process.exit(1);
});
conn.on('connect', () => {
  conn.end(arg);
});
let reply = '';
conn.on('data', (c) => (reply += c));
conn.on('end', () => {
  process.exit(reply.trim() === 'ok' ? 0 : 1);
});
conn.on('error', (err) => {
  console.error(`Guia do Exilado não está escutando em ${sockPath}: ${err.message}`);
  process.exit(1);
});
