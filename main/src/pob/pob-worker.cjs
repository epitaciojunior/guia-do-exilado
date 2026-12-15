'use strict';
/** Manages the PoB2 host process (utilityProcess.fork works with the runAsNode fuse off). */
const { fork } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_TIMEOUT_MS = 45_000;
const HEAVY_TIMEOUT_MS = 240_000;
const SHUTDOWN_TIMEOUT_MS = 3_000;
// The engine holds the whole PoB2 build in memory: it is closed after a while unused and restarts on the next request.
const IDLE_SHUTDOWN_MS = 5 * 60_000;
const HEAVY_METHODS = new Set([
  'load_build',
  'set_preset',
  'evaluate_item',
  'trader_get_meta',
  'trader_detect_slot',
  'trader_list_slot_mods',
  'trader_generate_query',
  'trader_evaluate_results',
  'trader_parse_url',
]);
const STDERR_TAIL_LIMIT = 50;

class PobWorker {
  constructor(userDataDir, log = () => {}, onStatus = () => {}) {
    this.userDataDir = String(userDataDir || '');
    this.log = typeof log === 'function' ? log : () => {};
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
    this.proc = null;
    this._alive = false;
    this.reqId = 0;
    this.stderrTail = [];
    this.pending = new Map();
    this.queue = Promise.resolve();
    this.state = 'idle';
    this.pobPath = '';
    this.buildPath = '';
    this.lastError = '';
    this.shuttingDown = false;
    this.idleTimer = null;
  }

  _armIdleShutdown() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) void this.shutdown();
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref?.();
  }

  buildsDir() {
    return path.join(this.userDataDir, 'pob-builds');
  }

  getStatus() {
    return {
      state: this.state,
      running: !!(this.proc && this._alive),
      pid: this.proc?.pid ?? null,
      pobPath: this.pobPath,
      buildPath: this.buildPath,
      lastError: this.lastError,
    };
  }

  _emitStatus(nextState, error = '') {
    this.state = nextState;
    if (error !== undefined) this.lastError = String(error || '');
    try {
      this.onStatus(this.getStatus());
    } catch {
      /* ignore */
    }
  }

  _spawnHostProcess() {
    const hostScript = path.join(__dirname, 'pob-host-process.cjs');
    // PoB2's Modules/Main.lua matches English strerror() ("No such file or directory") when loading Settings.xml,
    // and Lua numeric parsing expects '.' decimals; force POSIX C messages/numeric locale in the isolated host.
    const env = { ...process.env, LC_MESSAGES: 'C', LC_NUMERIC: 'C' };
    delete env.LC_ALL;
    delete env.LANGUAGE;
    if (process.versions && process.versions.electron) {
      const { utilityProcess } = require('electron');
      return utilityProcess.fork(hostScript, [], {
        stdio: 'pipe',
        serviceName: 'PoB2 Lua Host',
        env,
      });
    }
    return fork(hostScript, [], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
      env,
    });
  }

  _ensureProcess() {
    if (this.proc && this._alive) {
      return this.proc;
    }
    this.shuttingDown = false;
    this._emitStatus('starting', '');

    const child = this._spawnHostProcess();
    this.proc = child;
    this._alive = true;

    const pushLogLines = (chunk) => {
      for (const raw of String(chunk).split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        this.stderrTail.push(line);
        if (this.stderrTail.length > STDERR_TAIL_LIMIT) this.stderrTail.shift();
      }
    };

    if (child.stdout) {
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', pushLogLines);
    }
    if (child.stderr) {
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', pushLogLines);
    }

    child.on('message', (msg) => this._onMessage(msg));

    if (typeof child.on === 'function') {
      child.on('error', (err) => {
        const msg = String(err?.message || err);
        this.log('pob-worker spawn error', { error: msg });
        // A host that was already replaced (killed after a timeout) must not fail the new host's requests.
        if (this.proc !== child) return;
        this.proc = null;
        this._alive = false;
        this._rejectAll('WORKER_UNHEALTHY', `Failed to start PoB2 host: ${msg}`);
        this._emitStatus('error', msg);
      });

      child.on('exit', (code, signal) => {
        // The exit of a host that was killed and replaced arrives late: the requests waiting now belong to the new one.
        if (this.proc !== child) return;
        const expected = this.shuttingDown;
        this.proc = null;
        this._alive = false;
        if (!expected) {
          const tail = this.stderrTail.slice(-5).join(' | ');
          const msg = `PoB2 host exited unexpectedly (code=${code}, signal=${signal || 'none'})${tail ? ': ' + tail : ''}`;
          this.log('pob-worker exit', { code, signal, tail });
          this._rejectAll('WORKER_UNHEALTHY', msg);
          this._emitStatus('error', msg);
        } else {
          this._emitStatus('idle', '');
        }
      });
    }

    return child;
  }

  _onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    const id = msg.id;
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (msg.ok) {
      entry.resolve({ ok: true, data: msg.result });
    } else {
      const errObj = msg.error || {};
      entry.resolve({
        ok: false,
        error: String(errObj.message || 'Unknown error in PoB2 engine.'),
        code: String(errObj.code || 'SIDECAR_ERROR'),
        details: errObj.details ?? null,
      });
    }
  }

  _rejectAll(code, message) {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({
        ok: false,
        error: message,
        code,
        details: { stderrTail: this.stderrTail.slice(-10) },
      });
      this.pending.delete(id);
    }
  }

  _killProc() {
    const child = this.proc;
    this.proc = null;
    this._alive = false;
    if (!child) return;
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }

  _sendToChild(child, payload) {
    if (typeof child.postMessage === 'function') {
      child.postMessage(payload);
    } else {
      child.send(payload);
    }
  }

  /** Never rejects: resolves with { ok: true, data } or { ok: false, error, code, details }. */
  request(method, params = {}, timeoutMs) {
    const run = async () => {
      const effectiveTimeout = timeoutMs || (HEAVY_METHODS.has(method) ? HEAVY_TIMEOUT_MS : DEFAULT_TIMEOUT_MS);
      let child;
      try {
        child = this._ensureProcess();
      } catch (err) {
        const msg = String(err?.message || err);
        this._emitStatus('error', msg);
        return { ok: false, error: msg, code: 'WORKER_UNHEALTHY', details: null };
      }

      const id = ++this.reqId;
      const payload = { id, method, params: params || {} };

      const reply = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          const msg = `Timeout (${Math.round(effectiveTimeout / 1000)}s) waiting for PoB2 host response to '${method}'.`;
          this.log('pob-worker timeout', { method, timeoutMs: effectiveTimeout });
          this._killProc();
          this._rejectAll('WORKER_UNHEALTHY', msg);
          this._emitStatus('error', msg);
          resolve({ ok: false, error: msg, code: 'WORKER_UNHEALTHY', details: { method } });
        }, effectiveTimeout);

        this.pending.set(id, { resolve, timer });
        try {
          this._sendToChild(child, payload);
        } catch (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          const msg = `Failed to send '${method}' to PoB2 host: ${String(err?.message || err)}`;
          this._killProc();
          this._emitStatus('error', msg);
          resolve({ ok: false, error: msg, code: 'WORKER_UNHEALTHY', details: null });
        }
      });

      if (reply.ok && method !== 'shutdown') {
        if (reply.data?.pob_path) this.pobPath = String(reply.data.pob_path);
        if (reply.data?.build?.path) this.buildPath = String(reply.data.build.path);
        this._emitStatus('ready', '');
      }
      if (method !== 'shutdown' && this.proc && this._alive) this._armIdleShutdown();
      return reply;
    };

    const next = this.queue.then(run, run);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  ping() {
    return this.request('ping');
  }

  discover(savedPath = '') {
    return this.request('discover_pob', { saved_path: String(savedPath || '') });
  }

  validate(pobPath) {
    return this.request('validate_pob', { pob_path: String(pobPath || '') });
  }

  async importCode(input, profileId = '') {
    const dir = this.buildsDir();
    fs.mkdirSync(dir, { recursive: true });
    let safeId = String(profileId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) safeId = 'build-' + Date.now();
    const dest = path.join(dir, `${safeId}.xml`);
    if (path.dirname(dest) !== dir) {
      return { ok: false, error: 'Invalid profile name.', code: 'INVALID_INPUT', details: null };
    }
    return this.request('import_pob_code', { input: String(input || ''), dest_path: dest });
  }

  async loadBuild(opts = {}) {
    const params = {
      pob_path: opts.pobPath || undefined,
      build_path: String(opts.buildPath || ''),
      context: opts.context || 'MAP',
      item_set: opts.itemSet || '',
      tree_set: opts.treeSet || '',
      loadout: opts.loadout || '',
    };
    if (opts.pobPath) this.pobPath = String(opts.pobPath);
    const res = await this.request('load_build', params);
    if (res.ok) this.buildPath = String(params.build_path || '');
    return res;
  }

  listPresets() {
    return this.request('list_presets');
  }

  setPreset(opts = {}) {
    const params = {};
    if (opts.context !== undefined) params.context = opts.context;
    if (opts.itemSet !== undefined) params.item_set = opts.itemSet;
    if (opts.treeSet !== undefined) params.tree_set = opts.treeSet;
    if (opts.loadout !== undefined) params.loadout = opts.loadout;
    return this.request('set_preset', params);
  }

  evaluateItem(opts = {}) {
    return this.request('evaluate_item', {
      item_raw: String(opts.itemRaw || ''),
      build_path: opts.buildPath || undefined,
      pob_path: opts.pobPath || undefined,
      context: opts.context || undefined,
      item_set: opts.itemSet ?? undefined,
      tree_set: opts.treeSet ?? undefined,
      loadout: opts.loadout ?? undefined,
      value_profile: opts.valueProfile || undefined,
    });
  }

  traderGetMeta(opts = {}) {
    return this.request('trader_get_meta', {
      build_path: opts.buildPath || undefined,
      pob_path: opts.pobPath || undefined,
      context: opts.context || undefined,
      item_set: opts.itemSet ?? undefined,
      tree_set: opts.treeSet ?? undefined,
      loadout: opts.loadout ?? undefined,
    });
  }

  traderDetectSlot(opts = {}) {
    return this.request('trader_detect_slot', {
      build_path: opts.buildPath || undefined,
      pob_path: opts.pobPath || undefined,
      context: opts.context || undefined,
      item_set: opts.itemSet ?? undefined,
      tree_set: opts.treeSet ?? undefined,
      loadout: opts.loadout ?? undefined,
      item_raw: String(opts.itemRaw || ''),
    });
  }

  traderListSlotMods(opts = {}) {
    return this.request('trader_list_slot_mods', {
      build_path: opts.buildPath || undefined,
      pob_path: opts.pobPath || undefined,
      slot_name: opts.slotName || 'Weapon 1',
      node_id: opts.nodeId ?? undefined,
      jewel_type: opts.jewelType || 'Base',
      baseline_item_raw: opts.baselineItemRaw || undefined,
    });
  }

  traderGenerateQuery(opts = {}) {
    return this.request('trader_generate_query', {
      build_path: opts.buildPath || undefined,
      pob_path: opts.pobPath || undefined,
      context: opts.context || undefined,
      item_set: opts.itemSet ?? undefined,
      tree_set: opts.treeSet ?? undefined,
      loadout: opts.loadout ?? undefined,
      slot_name: opts.slotName || 'Weapon 1',
      node_id: opts.nodeId ?? undefined,
      jewel_type: opts.jewelType || 'Base',
      league: opts.league || 'Standard',
      trade_type: opts.tradeType || 'securable',
      stat_weights: Array.isArray(opts.statWeights) ? opts.statWeights : undefined,
      include_corrupted: opts.includeCorrupted !== false,
      include_mirrored: opts.includeMirrored === true,
      include_runes: opts.includeRunes === true,
      max_price: opts.maxPrice ?? undefined,
      max_price_type: opts.maxPriceType ?? undefined,
      max_level: opts.maxLevel ?? undefined,
      sockets: opts.sockets ?? undefined,
      min_weight: opts.minWeight ?? undefined,
      required_mods: Array.isArray(opts.requiredMods) ? opts.requiredMods : [],
      blocked_mods: Array.isArray(opts.blockedMods) ? opts.blockedMods : [],
      baseline_item_raw: opts.baselineItemRaw || undefined,
    });
  }

  traderEvaluateResults(opts = {}) {
    return this.request('trader_evaluate_results', {
      build_path: opts.buildPath || undefined,
      pob_path: opts.pobPath || undefined,
      context: opts.context || undefined,
      item_set: opts.itemSet ?? undefined,
      tree_set: opts.treeSet ?? undefined,
      loadout: opts.loadout ?? undefined,
      slot_name: opts.slotName || 'Weapon 1',
      node_id: opts.nodeId ?? undefined,
      listings: Array.isArray(opts.listings) ? opts.listings : [],
      stat_weights: Array.isArray(opts.statWeights) ? opts.statWeights : undefined,
      augment_behaviour: opts.augmentBehaviour || 'Keep',
      anoint_behaviour: opts.anointBehaviour || 'Keep',
      last_query: opts.lastQuery ?? undefined,
      league: opts.league || 'Standard',
      is_anonymous: !!opts.isAnonymous,
      currency_rates: opts.currencyRates ?? undefined,
      baseline_item_raw: opts.baselineItemRaw || undefined,
    });
  }

  traderParseUrl(opts = {}) {
    return this.request('trader_parse_url', {
      build_path: opts.buildPath || undefined,
      pob_path: opts.pobPath || undefined,
      url: String(opts.url || ''),
    });
  }

  deleteManagedXml(filePath) {
    try {
      if (!filePath) return false;
      const dir = path.resolve(this.buildsDir());
      const target = path.resolve(String(filePath));
      if (!target.toLowerCase().endsWith('.xml')) return false;
      if (path.dirname(target).toLowerCase() !== dir.toLowerCase()) return false;
      if (fs.existsSync(target)) fs.unlinkSync(target);
      return true;
    } catch {
      return false;
    }
  }

  async shutdown() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const child = this.proc;
    if (!child || !this._alive) {
      this.proc = null;
      this._alive = false;
      this._emitStatus('idle', '');
      return { ok: true, data: { shutting_down: true } };
    }
    this.shuttingDown = true;
    const res = await this.request('shutdown', {}, SHUTDOWN_TIMEOUT_MS);
    if (this.proc === child && this._alive) {
      this._killProc();
    }
    this._emitStatus('idle', '');
    return res;
  }
}

module.exports = { PobWorker };
