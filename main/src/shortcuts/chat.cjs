'use strict';
const { foregroundInfo, sendChatPaste, clipboardSequence } = require('../app/win32.cjs');
const { clipboard, ClipboardItem } = require('electron');
const shared = require('../app/shared.cjs');
const { dlog } = require('../app/debug-log.cjs');
const clipboardWatch = require('./clipboard-watch.cjs');

// Long enough for a game hitch: a Ctrl+V queued after the restore would paste (and send) the player's old clipboard.
const RESTORE_MS = 1500;

let clipRestore = null;

function cancelClipRestore() {
  if (clipRestore) clearTimeout(clipRestore.timer);
  clipRestore = null;
}

// A format Electron cannot read is simply not kept and never blocks the message.
async function saveClipboard() {
  const text = await clipboardWatch.readClipboardText();
  if (text) return { text, items: null };
  try {
    const rawItems = typeof clipboard.read === 'function' ? await clipboard.read() : null;
    if (!Array.isArray(rawItems) || !rawItems.length || typeof ClipboardItem !== 'function') {
      return { text: '', items: null };
    }
    // Electron requires a freshly constructed ClipboardItem for clipboard.write(),
    // and payloads must be read before the chat macro overwrites the OS clipboard.
    const items = [];
    for (const item of rawItems) {
      const record = {};
      for (const type of item.types || []) {
        try {
          record[type] = await item.getType(type);
        } catch {
          /* skip unreadable MIME type */
        }
      }
      if (Object.keys(record).length) items.push(new ClipboardItem(record));
    }
    return { text: '', items: items.length ? items : null };
  } catch (err) {
    dlog('chat: clipboard not saved', { msg: err.message });
    return { text: '', items: null };
  }
}

async function restoreClipboard(saved) {
  try {
    if (saved.items) await clipboard.write(saved.items);
    else await clipboard.writeText(saved.text);
  } catch (err) {
    dlog('chat: clipboard not restored', { msg: err.message });
  }
}

let sending = Promise.resolve();

function sendChatCommand(command, heldAccelerator = '') {
  const next = sending.then(() => sendOne(command, heldAccelerator));
  sending = next.catch(() => {});
  return next;
}

async function sendOne(command, heldAccelerator) {
  // One key = one message: only the first line counts (a line break in the text would send more than one message).
  const text = String(command || '').split(/\r?\n/)[0].trim().slice(0, 256);
  if (!text || !foregroundInfo().poeFocused) return false;
  shared.suppressClipUntil = Date.now() + RESTORE_MS + 1000;
  // A second message right after another: the clipboard still holds the first one, so keep what was saved before it.
  const saved = clipRestore ? clipRestore.saved : await saveClipboard();
  cancelClipRestore();
  await clipboard.writeText(text);
  const ourSeq = clipboardSequence();
  // The clipboard calls above can take a moment: if the game lost focus meanwhile, nothing is typed elsewhere.
  if (!foregroundInfo().poeFocused) {
    await restoreClipboard(saved);
    return false;
  }
  sendChatPaste(heldAccelerator);
  dlog('chat macro', { command: text.startsWith('@') ? 'whisper' : text.split(' ')[0] });
  const timer = setTimeout(async () => {
    clipRestore = null;
    if (!saved.text && !saved.items) return;
    const changed = ourSeq !== null ? clipboardSequence() !== ourSeq : (await clipboardWatch.readClipboardText()) !== text;
    if (!changed) await restoreClipboard(saved);
  }, RESTORE_MS);
  clipRestore = { saved, timer };
  return true;
}

Object.assign(exports, { sendChatCommand, cancelClipRestore });
