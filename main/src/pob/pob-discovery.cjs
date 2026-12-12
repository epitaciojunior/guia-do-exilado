'use strict';
/** Local PoB2 discovery and path validation; build import is in pob-import.cjs. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const POB_VERSION_RE = /^\d+\.\d+\.\d+(?:[A-Za-z0-9.+-]*)?$/;
const NAME_LOOKS_LIKE_POB_RE = /path\s*of\s*building|pathofbuilding|\bpob\b|pob2|pob-?poe2/i;
const POB2_REPO_MARKER = 'pathofbuildingcommunity/pathofbuilding-poe2/';
const POB1_REPO_MARKER = 'pathofbuildingcommunity/pathofbuilding/';
const POB2_EXE = 'Path of Building-PoE2.exe';
const POB_DIR_NAMES = ['Path of Building Community (PoE2)', 'PathOfBuilding-PoE2'];

const SOURCE_PRIORITY = {
  explicit: 0,
  saved: 1,
  registry: 2,
  app_paths: 3,
  standard: 4,
  shortcut: 5,
  scan: 6,
};
const USER_INTENT_SOURCES = new Set(['explicit', 'saved']);

const SCAN_MAX_CHILDREN_PER_ROOT = 400;
const SCAN_MAX_MATCHES_PER_ROOT = 8;
const SHORTCUT_MAX_FILES = 64;
const SHORTCUT_MAX_BYTES = 64 * 1024;
const DISCOVERY_TIME_BUDGET_MS = 3000;


const LUA_FILES = [
  'bridge.lua',
  'pob_headless_wrapper.lua',
  'pob_simplegraphic.def.lua',
  'worker_init.lua',
];

function resolveLuaDir() {
  return path.join(__dirname, 'lua').replace(/app\.asar([\\/])/i, 'app.asar.unpacked$1');
}

function canonicalKey(p) {
  try {
    let raw = path.resolve(String(p || ''));
    try {
      raw = fs.realpathSync(raw);
    } catch {
      /* keep resolved path */
    }
    return path.normalize(raw).toLowerCase();
  } catch {
    return path.normalize(String(p || '')).toLowerCase();
  }
}

function shortenPath(p, limit = 56) {
  const text = String(p || '');
  if (text.length <= limit) return text;
  return `${text.slice(0, 18)}…${text.slice(-(limit - 19))}`;
}

function versionParts(v) {
  if (!v || v === 'unknown') return [];
  const matches = String(v).match(/\d+/g);
  return matches ? matches.slice(0, 4).map((n) => Number(n) || 0) : [];
}

function formatDisplay(candidate) {
  const kind =
    candidate.layout === 'installed'
      ? 'Installed application'
      : candidate.layout === 'source'
        ? 'Developer checkout'
        : 'Installation';
  const ver = candidate.version && candidate.version !== 'unknown' ? `Version ${candidate.version}` : 'Version unknown';
  return `${ver} · ${kind} · ${shortenPath(candidate.path)}`;
}

function analyzeManifest(xmlText) {
  if (!/<PoBVersion\b/i.test(xmlText)) {
    return { version: 'unknown', status: 'malformed', manifestVersion: 'unknown', reason: 'manifest.xml does not contain a PoBVersion root' };
  }
  const verMatch = xmlText.match(/<Version\b[^>]*\bnumber\s*=\s*["']([^"']*)["']/i);
  const version = (verMatch?.[1] || '').trim();
  if (!POB_VERSION_RE.test(version)) {
    return {
      version: 'unknown',
      status: 'malformed',
      manifestVersion: version || 'unknown',
      reason: 'manifest.xml version is missing or malformed',
    };
  }

  const provenanceValues = [];
  const tagRe = /<(Source|Repository|Repo|RepositoryUrl|App|Application)\b([^>]*)>([^<]*)/gi;
  let m;
  while ((m = tagRe.exec(xmlText)) !== null) {
    const attrs = m[2] || '';
    const text = (m[3] || '').trim();
    if (text) provenanceValues.push(text);
    const attrRe = /\b(?:url|href|value|name)\s*=\s*["']([^"']+)["']/gi;
    let am;
    while ((am = attrRe.exec(attrs)) !== null) {
      if (am[1]) provenanceValues.push(am[1].trim());
    }
  }

  let provenance = 'none';
  for (const val of provenanceValues) {
    const lower = val.toLowerCase();
    if (lower.includes(POB2_REPO_MARKER)) {
      provenance = 'official';
      break;
    }
    if (lower.includes(POB1_REPO_MARKER)) {
      provenance = 'mismatch';
      break;
    }
    if (val && (val.includes('://') || val.includes('/') || val.includes('@') || val.includes('.'))) {
      provenance = 'mismatch';
      break;
    }
  }

  if (provenance !== 'official') {
    return {
      version: 'unknown',
      status: 'unverified',
      manifestVersion: version,
      reason:
        provenance === 'mismatch'
          ? 'manifest identity does not match a validated PoB2 installation'
          : 'manifest has no trusted PoB2 provenance field',
    };
  }

  return { version, status: 'verified', manifestVersion: version, reason: '' };
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function detectPobIdentity(pobPath) {
  const root = String(pobPath || '');
  let layout = 'unknown';
  if (isFile(path.join(root, 'src', 'Launch.lua'))) {
    layout = 'source';
  } else if (isFile(path.join(root, 'Launch.lua'))) {
    layout = 'installed';
  }

  const manifestPath = path.join(root, 'manifest.xml');
  let meta = { version: 'unknown', status: 'missing', manifestVersion: 'unknown', reason: 'manifest.xml is missing or unreadable' };
  try {
    const st = fs.statSync(manifestPath);
    if (st.size > 1_000_000) {
      meta = { version: 'unknown', status: 'unverified', manifestVersion: 'unknown', reason: 'manifest.xml is larger than the safe size limit' };
    } else {
      const text = fs.readFileSync(manifestPath, 'utf8');
      meta = analyzeManifest(text);
    }
  } catch {
    /* keep missing default */
  }

  return {
    layout,
    version: meta.version,
    status: meta.status,
    manifestVersion: meta.manifestVersion,
    reason: meta.reason,
  };
}

const LINUX_LUAJIT_CANDIDATES = [
  '/usr/lib/libluajit-5.1.so',
  '/usr/lib/libluajit-5.1.so.2',
  '/usr/lib64/libluajit-5.1.so',
  '/usr/lib64/libluajit-5.1.so.2',
  '/usr/lib/x86_64-linux-gnu/libluajit-5.1.so.2',
  '/usr/local/lib/libluajit-5.1.so',
];

function findLinuxLuaJitSo() {
  const custom = String(process.env.GDE_LUAJIT_LIB || '').trim();
  if (custom && isFile(custom)) return custom;
  for (const p of LINUX_LUAJIT_CANDIDATES) {
    if (isFile(p)) return p;
  }
  return '';
}

function resolvePobLayout(rawPath) {
  const pobPath = path.resolve(String(rawPath || '').trim());
  const ident = detectPobIdentity(pobPath);
  const programPath = ident.layout === 'source' ? path.join(pobPath, 'src') : pobPath;

  const primaryRuntime = ident.layout === 'source' ? path.join(pobPath, 'runtime') : pobPath;
  const altRuntime = ident.layout === 'source' ? pobPath : path.join(pobPath, 'runtime');
  let runtimePath = primaryRuntime;
  if (process.platform === 'linux') {
    if (!isFile(path.join(primaryRuntime, 'lua', 'xml.lua')) && isFile(path.join(altRuntime, 'lua', 'xml.lua'))) {
      runtimePath = altRuntime;
    }
  } else if (!isFile(path.join(primaryRuntime, 'lua51.dll')) && isFile(path.join(altRuntime, 'lua51.dll'))) {
    runtimePath = altRuntime;
  }

  const luaModulesPath = path.join(runtimePath, 'lua');
  const luaDll = process.platform === 'linux' ? findLinuxLuaJitSo() : path.join(runtimePath, 'lua51.dll');
  return {
    pobPath,
    layout: ident.layout,
    identity: ident,
    programPath,
    runtimePath,
    luaModulesPath,
    luaDll,
  };
}

function validatePobPath(rawPath) {
  const clean = String(rawPath || '').trim();
  if (!clean) {
    return { valid: false, code: 'POB_PATH_INVALID', message: 'No PoB2 path provided.', details: null };
  }

  const resolved = resolvePobLayout(clean);
  const luaDir = resolveLuaDir();
  const luaLibLabel = process.platform === 'linux' ? 'libluajit-5.1.so' : 'lua51.dll';
  const required = [
    ['pob_root', resolved.pobPath, isDir],
    ['Launch.lua', path.join(resolved.programPath, 'Launch.lua'), isFile],
    ['Modules/Main.lua', path.join(resolved.programPath, 'Modules', 'Main.lua'), isFile],
    ['Modules/Build.lua', path.join(resolved.programPath, 'Modules', 'Build.lua'), isFile],
    ['Data/ModItem.lua', path.join(resolved.programPath, 'Data', 'ModItem.lua'), isFile],
    [luaLibLabel, resolved.luaDll, (p) => Boolean(p) && isFile(p)],
    ['lua/xml.lua', path.join(resolved.luaModulesPath, 'xml.lua'), isFile],
  ];
  for (const name of LUA_FILES) {
    required.push([`runtime/${name}`, path.join(luaDir, name), isFile]);
  }

  const missing = [];
  for (const [label, target, check] of required) {
    if (!check(target)) missing.push(label);
  }

  if (missing.length > 0) {
    const looksLikePob = ['Data', 'Modules', 'Assets', 'Launch.lua'].some((d) => fs.existsSync(path.join(resolved.pobPath, d)));
    const message = looksLikePob
      ? `This folder looks like a Path of Building installation, but required runtime files could not be found: ${missing.join(', ')}`
      : `Path of Building files could not be found. Choose the installation folder that contains Launch.lua and lua51.dll (missing: ${missing.join(', ')}).`;
    return {
      valid: false,
      code: 'POB_PATH_INVALID',
      message,
      details: { missing, pob_path: resolved.pobPath, layout: resolved.layout },
    };
  }

  if (resolved.identity.status === 'unverified' && resolved.identity.reason.includes('does not match')) {
    return {
      valid: false,
      code: 'POB_PATH_INVALID',
      message: 'This folder belongs to Path of Building 1 or an unrecognized repository, not Path of Building (PoE2).',
      details: { pob_path: resolved.pobPath, layout: resolved.layout },
    };
  }

  if (isFile(path.join(resolved.pobPath, 'Path of Building.exe')) && !isFile(path.join(resolved.pobPath, POB2_EXE))) {
    return {
      valid: false,
      code: 'POB_PATH_INVALID',
      message: 'This folder contains Path of Building 1 instead of Path of Building (PoE2).',
      details: { pob_path: resolved.pobPath, layout: resolved.layout },
    };
  }

  return {
    valid: true,
    path: resolved.pobPath,
    version: resolved.identity.version,
    layout: resolved.layout,
    status: resolved.identity.status,
    programPath: resolved.programPath,
    runtimePath: resolved.runtimePath,
    luaModulesPath: resolved.luaModulesPath,
    luaDll: resolved.luaDll,
  };
}

function directoryOfRegistryValue(raw) {
  let text = String(raw || '').trim();
  if (!text) return '';
  if (text.startsWith('"')) {
    const end = text.indexOf('"', 1);
    text = end > 0 ? text.slice(1, end) : text.slice(1);
  } else {
    text = text.replace(/,\s*-?\d+$/, '');
    const exeIdx = text.toLowerCase().indexOf('.exe');
    if (exeIdx !== -1) text = text.slice(0, exeIdx + 4);
  }
  return text.toLowerCase().endsWith('.exe') ? path.dirname(text) : text;
}

function runRegQuery(args) {
  if (process.platform !== 'win32') return '';
  try {
    return execFileSync('reg.exe', ['query', ...args], {
      encoding: 'utf8',
      timeout: 2000,
      // The Uninstall list passes the default 1 MB on PCs with many programs (ENOBUFS = PoB2 not found).
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return '';
  }
}

function registryInstallLocations() {
  if (process.platform !== 'win32') return [];
  const found = [];
  const base = 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall';
  const queries = [
    [`HKCU\\${base}`, '/s'],
    [`HKLM\\${base}`, '/s', '/reg:64'],
    [`HKLM\\${base}`, '/s', '/reg:32'],
  ];
  for (const args of queries) {
    const out = runRegQuery(args);
    if (!out) continue;
    let displayName = '';
    let location = '';
    const flush = () => {
      if (displayName && NAME_LOOKS_LIKE_POB_RE.test(displayName) && location) {
        found.push(location);
      }
      displayName = '';
      location = '';
    };
    for (const line of out.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/^HKEY_/i.test(trimmed)) {
        flush();
        continue;
      }
      const m = trimmed.match(/^([^\s]+)\s+REG_\w+\s+(.*)$/);
      if (!m) continue;
      const valName = m[1];
      const valData = m[2].trim();
      if (valName.toLowerCase() === 'displayname') {
        displayName = valData;
      } else if (!location && /^(InstallLocation|DisplayIcon|UninstallString)$/i.test(valName)) {
        const dir = directoryOfRegistryValue(valData);
        if (dir) location = dir;
      }
    }
    flush();
  }
  return found;
}

function appPathsLocations() {
  if (process.platform !== 'win32') return [];
  const found = [];
  for (const hive of ['HKCU', 'HKLM']) {
    const key = `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${POB2_EXE}`;
    const out = runRegQuery([key]);
    if (!out) continue;
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^(Path|\(Default\))\s+REG_\w+\s+(.*)$/i);
      if (m && m[2]) {
        const dir = directoryOfRegistryValue(m[2]);
        if (dir) {
          found.push(dir);
          break;
        }
      }
    }
  }
  return found;
}

function parseLnkTarget(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 0x4c || buf.readUInt32LE(0) !== 0x4c) return '';
    const flags = buf.readUInt32LE(0x14);
    let offset = 0x4c;
    if (flags & 0x01) {
      if (offset + 2 > buf.length) return '';
      offset += 2 + buf.readUInt16LE(offset);
    }
    if (!(flags & 0x02)) return '';
    if (offset + 20 > buf.length) return '';
    const infoFlags = buf.readUInt32LE(offset + 8);
    const localBase = buf.readUInt32LE(offset + 16);
    if (!(infoFlags & 0x01) || !localBase) return '';
    const start = offset + localBase;
    if (start >= buf.length) return '';
    const end = buf.indexOf(0, start);
    const slice = buf.subarray(start, end === -1 ? buf.length : end);
    return slice.toString('latin1').trim();
  } catch {
    return '';
  }
}

function shortcutLocations(env = process.env) {
  const roots = [];
  for (const key of ['APPDATA', 'PROGRAMDATA']) {
    const base = String(env[key] || '').trim();
    if (base) roots.push(path.join(base, 'Microsoft', 'Windows', 'Start Menu', 'Programs'));
  }
  const found = [];
  let inspected = 0;
  for (const root of roots) {
    const folders = [root];
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (let i = 0; i < entries.length && i < SCAN_MAX_CHILDREN_PER_ROOT; i++) {
        const ent = entries[i];
        if (ent.isDirectory() && NAME_LOOKS_LIKE_POB_RE.test(ent.name)) {
          folders.push(path.join(root, ent.name));
        }
      }
    } catch {
      continue;
    }

    for (const folder of folders) {
      try {
        const entries = fs.readdirSync(folder, { withFileTypes: true });
        for (let i = 0; i < entries.length && i < SCAN_MAX_CHILDREN_PER_ROOT && inspected < SHORTCUT_MAX_FILES; i++) {
          const ent = entries[i];
          if (!ent.name.toLowerCase().endsWith('.lnk') || !NAME_LOOKS_LIKE_POB_RE.test(ent.name)) continue;
          inspected++;
          const lnkPath = path.join(folder, ent.name);
          try {
            const st = fs.statSync(lnkPath);
            if (st.size > SHORTCUT_MAX_BYTES) continue;
            const target = parseLnkTarget(fs.readFileSync(lnkPath));
            if (target) {
              found.push(target.toLowerCase().endsWith('.exe') ? path.dirname(target) : target);
            }
          } catch {
            /* ignore broken shortcut */
          }
        }
      } catch {
        /* ignore unreadable folder */
      }
    }
  }
  return found;
}

function standardLocations(env = process.env) {
  const candidates = [];
  const stdName = POB_DIR_NAMES[0];
  for (const [varName, suffix] of [
    ['APPDATA', stdName],
    ['LOCALAPPDATA', stdName],
    ['LOCALAPPDATA', path.join('Programs', stdName)],
    ['ProgramFiles', stdName],
    ['ProgramFiles(x86)', stdName],
  ]) {
    const base = String(env[varName] || '').trim();
    if (base) candidates.push(path.join(base, suffix));
  }

  const portableRoots = [];
  const profile = String(env.USERPROFILE || '').trim();
  if (profile) {
    portableRoots.push(
      path.join(profile, 'Documents'),
      profile,
      path.join(profile, 'Downloads'),
      path.join(profile, 'Desktop'),
    );
  }
  for (const v of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const base = String(env[v] || '').trim();
    if (base) portableRoots.push(path.join(base, 'Documents'));
  }

  for (const root of portableRoots) {
    for (const dirName of POB_DIR_NAMES) {
      candidates.push(path.join(root, dirName));
    }
  }

  if (process.platform === 'linux') {
    const home = String(env.HOME || os.homedir() || '').trim();
    if (home) {
      const linuxRoots = [
        path.join(home, 'Games'),
        path.join(home, 'Jogos'),
        path.join(home, '.local', 'share'),
        home,
        path.join(home, 'Documents'),
        path.join(home, 'Downloads'),
        path.join(home, '.wine', 'drive_c', 'ProgramData'),
        path.join(home, '.wine', 'drive_c', 'users', path.basename(home), 'AppData', 'Roaming'),
      ];
      for (const root of linuxRoots) {
        for (const dirName of [...POB_DIR_NAMES, 'pob2', 'path-of-building-poe2']) {
          candidates.push(path.join(root, dirName));
        }
      }
    }
  }
  return candidates;
}

function shallowScanLocations(env = process.env, deadlineMs = Date.now() + DISCOVERY_TIME_BUDGET_MS) {
  const roots = [];
  const local = String(env.LOCALAPPDATA || '').trim();
  if (local) roots.push(path.join(local, 'Programs'));
  for (const v of ['ProgramFiles', 'ProgramFiles(x86)']) {
    const base = String(env[v] || '').trim();
    if (base) roots.push(base);
  }
  const profile = String(env.USERPROFILE || '').trim();
  if (profile) {
    roots.push(path.join(profile, 'Documents'), path.join(profile, 'Downloads'), path.join(profile, 'Desktop'));
  }
  if (process.platform === 'linux') {
    const home = String(env.HOME || os.homedir() || '').trim();
    if (home) {
      roots.push(
        path.join(home, 'Games'),
        path.join(home, 'Jogos'),
        path.join(home, '.local', 'share'),
        path.join(home, 'Documents'),
        path.join(home, 'Downloads'),
        home,
      );
    }
  }
  for (const v of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const base = String(env[v] || '').trim();
    if (base) roots.push(path.join(base, 'Documents'));
  }

  const found = [];
  for (const root of roots) {
    if (Date.now() > deadlineMs) break;
    let matches = 0;
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (let i = 0; i < entries.length && i < SCAN_MAX_CHILDREN_PER_ROOT && matches < SCAN_MAX_MATCHES_PER_ROOT; i++) {
        if (Date.now() > deadlineMs) break;
        const ent = entries[i];
        if (ent.isDirectory() && NAME_LOOKS_LIKE_POB_RE.test(ent.name)) {
          found.push(path.join(root, ent.name));
          matches++;
        }
      }
    } catch {
      /* ignore */
    }
  }
  return found;
}

function compareVersionsDesc(aParts, bParts) {
  if (!aParts.length && !bParts.length) return 0;
  if (!aParts.length) return 1;
  if (!bParts.length) return -1;
  const maxLen = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < maxLen; i++) {
    const da = aParts[i] || 0;
    const db = bParts[i] || 0;
    if (da !== db) return db - da;
  }
  return 0;
}

function rankCandidates(a, b) {
  const aIntent = USER_INTENT_SOURCES.has(a.source) ? 0 : 1;
  const bIntent = USER_INTENT_SOURCES.has(b.source) ? 0 : 1;
  if (aIntent !== bIntent) return aIntent - bIntent;

  if (aIntent === 0 && a.source_priority !== b.source_priority) {
    return a.source_priority - b.source_priority;
  }

  const aVerified = a.identity_status === 'verified' ? 0 : 1;
  const bVerified = b.identity_status === 'verified' ? 0 : 1;
  if (aVerified !== bVerified) return aVerified - bVerified;

  const aInst = a.layout === 'installed' ? 0 : 1;
  const bInst = b.layout === 'installed' ? 0 : 1;
  if (aInst !== bInst) return aInst - bInst;

  const verCmp = compareVersionsDesc(a._vParts, b._vParts);
  if (verCmp !== 0) return verCmp;

  if (a.source_priority !== b.source_priority) return a.source_priority - b.source_priority;
  return a._key.localeCompare(b._key);
}

function toWireCandidate(c) {
  return {
    path: c.path,
    version: c.version,
    layout: c.layout,
    source: c.source,
    identity_status: c.identity_status,
    display: c.display,
  };
}

function discoverPobInstallations(savedPath = '') {
  const env = process.env;
  const deadline = Date.now() + DISCOVERY_TIME_BUDGET_MS;
  const proposals = [];

  const explicit = String(env.POB2_PATH || '').trim();
  if (explicit) proposals.push([explicit, 'explicit']);
  const saved = String(savedPath || '').trim();
  if (saved) proposals.push([saved, 'saved']);

  const safeCollect = (fn, source) => {
    if (Date.now() > deadline) return;
    try {
      for (const p of fn()) proposals.push([p, source]);
    } catch {
      /* ignore broken source */
    }
  };

  safeCollect(() => registryInstallLocations(), 'registry');
  safeCollect(() => appPathsLocations(), 'app_paths');
  for (const p of standardLocations(env)) {
    if (!explicit || canonicalKey(p) !== canonicalKey(explicit)) {
      proposals.push([p, 'standard']);
    }
  }
  safeCollect(() => shortcutLocations(env), 'shortcut');
  safeCollect(() => shallowScanLocations(env, deadline), 'scan');

  const merged = new Map();
  for (const [rawPath, source] of proposals) {
    const key = canonicalKey(rawPath);
    const existing = merged.get(key);
    if (existing) {
      if (SOURCE_PRIORITY[source] < existing.source_priority) {
        existing.source = source;
        existing.source_priority = SOURCE_PRIORITY[source];
      }
      continue;
    }
    const val = validatePobPath(rawPath);
    if (!val.valid) continue;
    const cand = {
      path: val.path,
      version: val.version || 'unknown',
      layout: val.layout || 'unknown',
      source,
      source_priority: SOURCE_PRIORITY[source],
      identity_status: val.status || 'unknown',
      _vParts: versionParts(val.version),
      _key: key,
    };
    cand.display = formatDisplay(cand);
    merged.set(key, cand);
  }

  const ranked = [...merged.values()].sort(rankCandidates);
  if (!ranked.length) {
    return { selected: null, candidates: [], ambiguous: [] };
  }

  const best = ranked[0];
  let selected = best;
  let ambiguous = [];
  if (!USER_INTENT_SOURCES.has(best.source)) {
    const tied = ranked.filter(
      (c) =>
        (c.identity_status === 'verified') === (best.identity_status === 'verified') &&
        c.layout === best.layout &&
        compareVersionsDesc(c._vParts, best._vParts) === 0,
    );
    if (tied.length > 1) {
      selected = null;
      ambiguous = tied;
    }
  }

  return {
    selected: selected ? toWireCandidate(selected) : null,
    candidates: ranked.map(toWireCandidate),
    ambiguous: ambiguous.map(toWireCandidate),
  };
}

function detectCommonPobInstallation(savedPath = '') {
  const res = discoverPobInstallations(savedPath);
  return res.selected ? res.selected.path : '';
}

module.exports = {
  resolveLuaDir,
  findLinuxLuaJitSo,
  detectPobIdentity,
  validatePobPath,
  discoverPobInstallations,
  detectCommonPobInstallation,
};
