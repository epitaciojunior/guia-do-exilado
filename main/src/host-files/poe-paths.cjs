'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const LOG_NAMES = ['LatestClient.txt', 'Client.txt', 'KakaoClient.txt'];

// All disk access here is async: a sync check on a sleeping or disconnected drive blocks the main
// process, and Electron's mouse hook then lags the whole system's mouse while it waits.
const CHECK_TIMEOUT_MS = 3000;
const FOLDERS_TTL_MS = 10 * 60 * 1000;
// A check that timed out is not a real miss (a drive may still be spinning up): retry soon.
const RETRY_AFTER_TIMEOUT_MS = 30 * 1000;
let sawTimeout = false;

function withTimeout(promise, fallback) {
  let timer;
  const late = new Promise((resolve) => (timer = setTimeout(() => {
    sawTimeout = true;
    resolve(fallback);
  }, CHECK_TIMEOUT_MS)));
  return Promise.race([promise.catch(() => fallback), late]).finally(() => clearTimeout(timer));
}

const exists = (p) => withTimeout(fs.promises.access(p).then(() => true), false);
const statOf = (p) => withTimeout(fs.promises.stat(p), null);

async function drives() {
  const letters = [];
  for (let c = 67; c <= 90; c++) letters.push(String.fromCharCode(c) + ':\\');
  // One at a time: a hung network drive holds a libuv thread until the OS gives up, and there are only 4.
  const found = [];
  for (const d of letters) if (await exists(d)) found.push(d);
  return found;
}

async function steamLibraries(driveList) {
  const candidates = [
    'C:\\Program Files (x86)\\Steam',
    'C:\\Program Files\\Steam',
    ...driveList.map((d) => path.join(d, 'Steam')),
    ...driveList.map((d) => path.join(d, 'SteamLibrary')),
  ];
  const found = await Promise.all(
    candidates.map(async (root) => {
      const roots = [];
      if (await exists(path.join(root, 'steamapps'))) roots.push(root);
      const text = await withTimeout(fs.promises.readFile(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8'), null);
      if (text) for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) roots.push(m[1].replace(/\\\\/g, '\\'));
      return roots;
    }),
  );
  return [...new Set(found.flat())];
}

function folderList(libs, driveList) {
  const folders = libs.map((lib) => path.join(lib, 'steamapps', 'common', 'Path of Exile 2'));
  for (const d of driveList) {
    folders.push(path.join(d, 'Program Files (x86)', 'Grinding Gear Games', 'Path of Exile 2'));
    folders.push(path.join(d, 'Program Files', 'Grinding Gear Games', 'Path of Exile 2'));
    folders.push(path.join(d, 'Grinding Gear Games', 'Path of Exile 2'));
    folders.push(path.join(d, 'Games', 'Path of Exile 2'));
    folders.push(path.join(d, 'Jogos', 'Path of Exile 2'));
    folders.push(path.join(d, 'Jogos', 'Grinding Gear Games', 'Path of Exile 2'));
    folders.push(path.join(d, 'Program Files', 'Epic Games', 'PathOfExile2'));
    folders.push(path.join(d, 'Epic Games', 'PathOfExile2'));
  }
  return [...new Set(folders)];
}

async function linuxSteamLibraries(home = os.homedir()) {
  const candidates = [
    path.join(home, '.local', 'share', 'Steam'),
    path.join(home, '.steam', 'steam'),
    path.join(home, '.steam', 'root'),
    path.join(home, '.var', 'app', 'com.valvesoftware.Steam', '.local', 'share', 'Steam'),
    path.join(home, 'Steam'),
    path.join(home, 'Games', 'Steam'),
  ];
  const found = await Promise.all(
    candidates.map(async (root) => {
      const roots = [];
      if (await exists(path.join(root, 'steamapps'))) roots.push(root);
      const text = await withTimeout(fs.promises.readFile(path.join(root, 'steamapps', 'libraryfolders.vdf'), 'utf8'), null);
      if (text) for (const m of text.matchAll(/"path"\s+"([^"]+)"/g)) roots.push(m[1].replace(/\\\\/g, '\\'));
      return roots;
    }),
  );
  const real = await Promise.all(
    [...new Set(found.flat())].map((p) => withTimeout(fs.promises.realpath(p), p)),
  );
  return [...new Set(real)];
}

async function linuxGameFolders(home = os.homedir()) {
  const libs = await linuxSteamLibraries(home);
  const folders = [
    ...libs.map((lib) => path.join(lib, 'steamapps', 'common', 'Path of Exile 2')),
    path.join(home, 'Games', 'Path of Exile 2'),
    path.join(home, 'Jogos', 'Path of Exile 2'),
    path.join(home, 'Games', 'path-of-exile-2', 'drive_c', 'Program Files (x86)', 'Grinding Gear Games', 'Path of Exile 2'),
    path.join(home, '.wine', 'drive_c', 'Program Files (x86)', 'Grinding Gear Games', 'Path of Exile 2'),
  ];
  return [...new Set(folders)];
}

let foldersCache = { at: 0, list: [] };
let foldersScan = null;

/** Possible install folders; rescans in the background at most every 10 minutes. */
function gameFolders() {
  const fresh = foldersCache.list.length && Date.now() - foldersCache.at < FOLDERS_TTL_MS;
  if (fresh) return Promise.resolve(foldersCache.list);
  foldersScan ??= (async () => {
    sawTimeout = false;
    const list =
      process.platform === 'linux'
        ? await linuxGameFolders()
        : await (async () => {
            const driveList = await drives();
            return folderList(await steamLibraries(driveList), driveList);
          })();
    const ttl = sawTimeout ? RETRY_AFTER_TIMEOUT_MS : FOLDERS_TTL_MS;
    foldersCache = { at: Date.now() - (FOLDERS_TTL_MS - ttl), list };
    return foldersCache.list;
  })().finally(() => (foldersScan = null));
  return foldersScan;
}

/** A log this much older than the newest one in its folder is treated as abandoned. */
const STALE_MS = 24 * 60 * 60 * 1000;

// Only Client.txt has the level lines of earlier sessions; LatestClient.txt is the current session only.
const NAME_RANK = { 'client.txt': 0, 'kakaoclient.txt': 1, 'latestclient.txt': 2 };

function nameRank(file) {
  const r = NAME_RANK[path.basename(file).toLowerCase()];
  return r == null ? 9 : r;
}

function rankClientLogs(found) {
  const folderMtime = new Map();
  for (const f of found) {
    const dir = path.dirname(f.file).toLowerCase();
    folderMtime.set(dir, Math.max(folderMtime.get(dir) ?? 0, f.mtime));
  }
  return [...found].sort((a, b) => {
    const da = path.dirname(a.file).toLowerCase();
    const db = path.dirname(b.file).toLowerCase();
    if (da !== db) return folderMtime.get(db) - folderMtime.get(da) || (da < db ? -1 : 1);
    // A leftover file the game no longer writes (much older than its sibling) goes last.
    const stale = (f, dir) => (folderMtime.get(dir) - f.mtime > STALE_MS ? 1 : 0);
    return stale(a, da) - stale(b, db) || nameRank(a.file) - nameRank(b.file) || b.mtime - a.mtime;
  });
}

async function findClientLogs(folders) {
  const list = folders ?? (await gameFolders());
  const files = list.flatMap((folder) => LOG_NAMES.map((name) => path.join(folder, 'logs', name)));
  const stats = await Promise.all(files.map(statOf));
  const found = [];
  stats.forEach((st, i) => {
    if (st?.isFile()) found.push({ file: files[i], mtime: st.mtimeMs, size: st.size });
  });
  return rankClientLogs(found);
}

module.exports = { findClientLogs, rankClientLogs, gameFolders, linuxSteamLibraries, linuxGameFolders };
