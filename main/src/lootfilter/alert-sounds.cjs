'use strict';
// Sound preview for the Loot Filter tab: the game's 16 alert sounds are read from the installed game on demand
// (never copied to disk); the player's own sounds are the mp3/wav/ogg files next to the filter.
const fs = require('node:fs');
const path = require('node:path');
const shared = require('../app/shared.cjs');
const { gameFolders } = require('../host-files/poe-paths.cjs');
const { isSoundFile } = require('./filter-intents.cjs');

const BANK = path.join('FMOD', 'Desktop', 'Four_ItemFilter.bank');
const WORKER_TIMEOUT_MS = 8000;
const CUSTOM_MAX_BYTES = 10 * 1024 * 1024;
const CUSTOM_MAX_FILES = 200;
const CACHE_MAX = 4;
const MIME = { '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg' };

let installCache = { at: 0, dir: null };
const INSTALL_TTL_MS = 10 * 60 * 1000;
const wavCache = new Map();
// Two quick clicks on the same sound share one decode.
const decoding = new Map();

const FMOD_LIB = process.platform === 'win32' ? 'fmod.dll' : 'libfmod.so';
const fileExists = (p) => fs.promises.access(p).then(() => true, () => false);
const hasSounds = async (dir) => (await fileExists(path.join(dir, FMOD_LIB))) && fileExists(path.join(dir, BANK));

// The install of the log the player picked comes first (`<install>/logs/Client.txt`); then the usual install places.
async function installDir() {
  if (installCache.dir && Date.now() - installCache.at < INSTALL_TTL_MS && (await hasSounds(installCache.dir))) return installCache.dir;
  const manual = shared.config?.log?.file;
  const picked = manual ? [path.dirname(path.dirname(manual))] : [];
  const folders = [...picked, ...(await gameFolders())];
  const found = await Promise.all(folders.map(hasSounds));
  const dir = folders[found.indexOf(true)] || null;
  installCache = { at: Date.now(), dir };
  return dir;
}

function listCustom(filterDir) {
  if (!filterDir) return [];
  try {
    return fs
      .readdirSync(filterDir, { withFileTypes: true })
      .filter((e) => e.isFile() && isSoundFile(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b))
      .slice(0, CUSTOM_MAX_FILES);
  } catch {
    return [];
  }
}

function customSound(filterDir, file) {
  if (!filterDir || !isSoundFile(file)) return { error: 'invalid' };
  // Only a name the folder listing has: no paths, no guessing.
  const name = listCustom(filterDir).find((f) => f.toLowerCase() === file.toLowerCase());
  if (!name) return { error: 'sound-missing' };
  const full = path.join(filterDir, name);
  if (fs.statSync(full).size > CUSTOM_MAX_BYTES) return { error: 'sound-too-big' };
  return { mime: MIME[path.extname(name).toLowerCase()], data: fs.readFileSync(full) };
}

function decodeInWorker(dir, id) {
  const { utilityProcess } = require('electron');
  return new Promise((resolve) => {
    const child = utilityProcess.fork(path.join(__dirname, 'alert-sound-worker.cjs'), [], { serviceName: 'Alert sound preview', stdio: 'ignore' });
    let done = false;
    const finish = (reply) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.kill();
      resolve(reply);
    };
    const timer = setTimeout(() => finish({ error: 'timeout' }), WORKER_TIMEOUT_MS);
    child.once('message', (m) => finish(m && m.wav ? { wav: Buffer.from(m.wav) } : { error: (m && m.error) || 'error' }));
    child.once('exit', () => finish({ error: 'exited' }));
    child.postMessage({ dir, id });
  });
}

async function gameSound(id) {
  if (!Number.isInteger(id) || id < 1 || id > 16) return { error: 'invalid' };
  if (wavCache.has(id)) return { mime: 'audio/wav', data: wavCache.get(id) };
  const dir = await installDir();
  if (!dir) return { error: 'no-game-sounds' };
  if (!decoding.has(id)) decoding.set(id, decodeInWorker(dir, id).finally(() => decoding.delete(id)));
  const reply = await decoding.get(id);
  if (!reply.wav) return { error: 'sound-failed', code: reply.error };
  if (!wavCache.has(id) && wavCache.size >= CACHE_MAX) wavCache.delete(wavCache.keys().next().value);
  wavCache.set(id, reply.wav);
  return { mime: 'audio/wav', data: reply.wav };
}

Object.assign(exports, { installDir, listCustom, customSound, gameSound });
