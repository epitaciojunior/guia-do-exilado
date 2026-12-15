'use strict';
const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const fs = require('node:fs');
const { PobWorker } = require('./pob-worker.cjs');
const { parseBuildData, isPobXml } = require('./pob-build-data.cjs');
const pob2Data = require('./pob2-data.cjs');
const shared = require('../app/shared.cjs');
const { tr } = require('../app/lang.cjs');
const { dlog } = require('../app/debug-log.cjs');
const { foregroundInfo } = require('../app/win32.cjs');
const itemWindow = require('../windowing/item-window.cjs');
const mainWindow = require('../windowing/main-window.cjs');
const overlays = require('../windowing/overlays.cjs');

function initPobWorker() {
  shared.pobWorker = new PobWorker(app.getPath('userData'), dlog, (st) => {
    overlays.send(shared.mainWin, 'pob:status', st);
  });
  return shared.pobWorker;
}

async function shutdownPobWorker() {
  if (shared.pobWorker) await shared.pobWorker.shutdown();
}

const TRADE_SEARCH_URL = /^https:\/\/(www\.|br\.)?pathofexile\.com\/trade2\/search\//i;

const asObj = (o) => (o && typeof o === 'object' ? o : {});

/** Divine Orb price of each currency, to compare listings priced in different currencies. */
async function currencyRates(league) {
  try {
    const n = await shared.trade.ninja(String(league || ''), 'Currency');
    const rates = { divine: 1 };
    for (const [id, entry] of Object.entries(n?.lines || {})) {
      if (typeof entry?.value === 'number' && entry.value > 0) rates[id] = entry.value;
    }
    return rates;
  } catch {
    return { divine: 1 };
  }
}

function progressSender(e) {
  const win = BrowserWindow.fromWebContents(e.sender) || shared.mainWin;
  return (p) => {
    if (!e.sender.isDestroyed()) overlays.send(win, 'pob-trader:progress', p);
  };
}

async function searchAndEvaluate(o, gen, emit) {
  // A pasted link keeps its own league; the PoB2 search uses the league picked on the screen.
  const league = String(gen.league || o.league || 'Standard');
  emit({ stage: 'searching' });
  const found = await shared.trade.searchUpgradesPaginated({
    league,
    postBody: gen.postBody,
    anonymousPostBody: gen.anonymousPostBody,
    isWeapon: gen.isWeapon,
    fetchPages: Number(o.fetchPages) || 10,
    adjustWeight: gen.adjustWeight,
    onProgress: emit,
  });
  const rates = await currencyRates(league);
  emit({ stage: 'evaluating', count: found.items.length });
  const evalRes = await shared.pobWorker.traderEvaluateResults({
    ...o,
    slotName: gen.slotName || o.slotName || 'Weapon 1',
    listings: found.items,
    lastQuery: found.finalQuery,
    league,
    isAnonymous: found.usedAnonymousFallback,
    currencyRates: rates,
  });
  if (!evalRes.ok) return evalRes;
  return {
    ok: true,
    data: {
      queryId: found.queryId,
      total: found.total,
      fetchedCount: found.fetchedCount,
      league,
      fullTradeUrl: gen.fullTradeUrl || '',
      usedAnonymousFallback: !!found.usedAnonymousFallback,
      sessionExpired: !!found.sessionExpired,
      authenticated: !!found.authenticated,
      isWeapon: !!gen.isWeapon,
      minWeight: gen.minWeight ?? 0,
      currentStatDiff: gen.currentStatDiff ?? 0,
      fullFilterCount: gen.fullFilterCount ?? 0,
      anonFilterCount: gen.anonFilterCount ?? 0,
      modWeights: gen.modWeights || [],
      equippedLabel: evalRes.data.equipped_label || '',
      evaluatedCount: evalRes.data.evaluated_count || 0,
      filteredOutCount: evalRes.data.filtered_out_count || 0,
      items: evalRes.data.items || [],
      currencyRates: rates,
    },
  };
}

function decodeLeague(raw) {
  try {
    return decodeURIComponent(String(raw || ''));
  } catch {
    return String(raw || '');
  }
}

function traderFailure(err, what) {
  dlog(`upgrade: ${what} falhou`, { msg: err?.message, status: err?.status, retry: err?.retry });
  return { ok: false, error: String(err?.message || err), code: 'TRADER_ERROR', retry: err?.retry || 0 };
}

function openFromItem(text) {
  itemWindow.hideItem();
  if (!shared.mainWin || shared.mainWin.isDestroyed()) mainWindow.createMainWindow();
  const win = shared.mainWin;
  if (!win || win.isDestroyed()) return;
  if (foregroundInfo().poeFocused) mainWindow.showMainOverGame();
  else mainWindow.showMain();
  const payload = { raw: String(text ?? ''), at: Date.now() };
  if (win.webContents.isLoading()) win.webContents.once('did-finish-load', () => overlays.send(win, 'pob-trader:open-from-item', payload));
  else overlays.send(win, 'pob-trader:open-from-item', payload);
}

function registerTraderIpc() {
  ipcMain.on('pob-trader:open-from-item', (_e, text) => openFromItem(text));
  ipcMain.handle('pob-trader:meta', (_e, opts) => shared.pobWorker.traderGetMeta(asObj(opts)));
  ipcMain.handle('pob-trader:detect-slot', (_e, opts) => shared.pobWorker.traderDetectSlot(asObj(opts)));
  ipcMain.handle('pob-trader:slot-mods', (_e, opts) => shared.pobWorker.traderListSlotMods(asObj(opts)));

  ipcMain.handle('pob-trader:search-upgrades', async (e, opts) => {
    const o = asObj(opts);
    const emit = progressSender(e);
    try {
      emit({ stage: 'weights' });
      const genRes = await shared.pobWorker.traderGenerateQuery(o);
      if (!genRes.ok) return genRes;
      const g = genRes.data;
      return await searchAndEvaluate(
        o,
        {
          postBody: g.post_body,
          anonymousPostBody: g.anonymous_post_body,
          isWeapon: !!g.is_weapon,
          adjustWeight: o.adjustWeight !== false,
          slotName: g.slot_name,
          fullTradeUrl: g.full_trade_url,
          minWeight: g.min_weight,
          currentStatDiff: g.current_stat_diff,
          fullFilterCount: g.full_filter_count,
          anonFilterCount: g.anon_filter_count,
          modWeights: g.mod_weights,
        },
        emit,
      );
    } catch (err) {
      return traderFailure(err, 'busca');
    }
  });

  ipcMain.handle('pob-trader:evaluate-url', async (e, opts) => {
    const o = asObj(opts);
    if (!TRADE_SEARCH_URL.test(String(o.url || '').trim())) {
      return { ok: false, error: tr('Link de busca inválido.', 'Invalid search link.'), code: 'INVALID_URL' };
    }
    const emit = progressSender(e);
    try {
      const parsedRes = await shared.pobWorker.traderParseUrl({ buildPath: o.buildPath, pobPath: o.pobPath, url: String(o.url || '') });
      if (!parsedRes.ok) return parsedRes;
      const p = parsedRes.data;
      return await searchAndEvaluate(
        o,
        { league: decodeLeague(p.league), postBody: p.post_body, anonymousPostBody: p.post_body, isWeapon: false, adjustWeight: false, fullTradeUrl: String(o.url || '') },
        emit,
      );
    } catch (err) {
      return traderFailure(err, 'link');
    }
  });
}

const MAX_BUILD_BYTES = 16 * 1024 * 1024;

function profileFor(profileId) {
  const pob = shared.config?.pob || {};
  const list = Array.isArray(pob.profiles) ? pob.profiles.filter((p) => p && p.xmlPath) : [];
  return list.find((p) => p.id === String(profileId)) || null;
}

// Without a profile id (Caps on a gem, Alt+T): the followed build, which is also the Upgrader build.
// Only reads the file of a profile the player added, never a path sent by the page.
async function buildData(profileId) {
  if (!profileId) return require('../follow/follow-ipc.cjs').followBuildData();
  const profile = profileFor(profileId);
  if (!profile) return { ok: false, code: 'NO_BUILD', error: tr('Nenhuma build do Path of Building 2 foi adicionada.', 'No Path of Building 2 build was added.') };
  try {
    const st = await fs.promises.stat(profile.xmlPath);
    if (st.size > MAX_BUILD_BYTES) throw new Error('build file too large');
    const xml = await fs.promises.readFile(profile.xmlPath, 'utf8');
    if (!isPobXml(xml)) return { ok: false, code: 'INVALID_XML', error: tr('O arquivo da build não é do Path of Building 2.', 'The build file is not a Path of Building 2 file.') };
    return { ok: true, data: { profileId: profile.id, name: profile.name || '', ...parseBuildData(xml) } };
  } catch (err) {
    dlog('build do PoB2: leitura falhou', { code: err?.code || 'erro' });
    return { ok: false, code: 'READ_FAILED', error: tr('Não foi possível ler o arquivo da build.', 'Could not read the build file.') };
  }
}

function pob2Reply(res) {
  if (res.ok || res.code !== 'POB2_MISSING') return res;
  return { ...res, error: tr('Esta função precisa do Path of Building 2 instalado no computador.', 'This feature needs Path of Building 2 installed on this computer.') };
}

function registerPob2Ipc() {
  ipcMain.handle('pob:build-data', (_e, profileId) => buildData(profileId));
  ipcMain.handle('pob2:tree', (_e, version) => pob2Reply(pob2Data.treeJson(shared.config?.pob?.pobPath, String(version || ''))));
  ipcMain.handle('pob2:anoints', () => pob2Reply(pob2Data.anointRecipes(shared.config?.pob?.pobPath)));
  ipcMain.handle('pob2:gems', () => pob2Reply(pob2Data.gemsInfo(shared.config?.pob?.pobPath)));
}

async function logPobFailure(action, promise) {
  const res = await promise;
  if (res && res.ok === false) {
    dlog('pob: erro', { acao: action, code: res.code || 'erro', msg: String(res.error || '').slice(0, 300) });
  }
  return res;
}

function registerPobIpc() {
  ipcMain.handle('pob:status', () => shared.pobWorker?.getStatus() ?? { state: 'idle', running: false, pid: null, pobPath: '', buildPath: '', lastError: '' });
  ipcMain.handle('pob:discover', (_e, savedPath) => logPobFailure('discover', shared.pobWorker.discover(String(savedPath || ''))));
  ipcMain.handle('pob:validate', (_e, pobPath) => logPobFailure('validate', shared.pobWorker.validate(String(pobPath || ''))));
  ipcMain.handle('pob:pick-folder', async () => {
    const res = await dialog.showOpenDialog(shared.mainWin, {
      title: tr('Selecione a pasta do Path of Building (PoE2)', 'Select the Path of Building (PoE2) folder'),
      properties: ['openDirectory'],
    });
    return res.canceled ? null : res.filePaths[0];
  });
  ipcMain.handle('pob:pick-xml', async () => {
    const res = await dialog.showOpenDialog(shared.mainWin, {
      title: tr('Selecione a build (.xml) do Path of Building 2', 'Select the Path of Building 2 build (.xml)'),
      filters: [{ name: tr('Build PoB2 (XML)', 'PoB2 Build (XML)'), extensions: ['xml'] }],
      properties: ['openFile'],
    });
    return res.canceled ? null : res.filePaths[0];
  });
  ipcMain.handle('pob:import-code', (_e, input, profileId) => logPobFailure('import-code', shared.pobWorker.importCode(String(input || ''), String(profileId || ''))));
  ipcMain.handle('pob:load-build', (_e, opts) => logPobFailure('load-build', shared.pobWorker.loadBuild(opts && typeof opts === 'object' ? opts : {})));
  ipcMain.handle('pob:list-presets', () => logPobFailure('list-presets', shared.pobWorker.listPresets()));
  ipcMain.handle('pob:set-preset', (_e, opts) => logPobFailure('set-preset', shared.pobWorker.setPreset(opts && typeof opts === 'object' ? opts : {})));
  ipcMain.handle('pob:evaluate', (_e, opts) => logPobFailure('evaluate', shared.pobWorker.evaluateItem(opts && typeof opts === 'object' ? opts : {})));
  // Only the main window deletes builds (overlays only read).
  ipcMain.handle('pob:delete-xml', (e, filePath) =>
    e.sender === shared.mainWin?.webContents ? shared.pobWorker.deleteManagedXml(String(filePath || '')) : false,
  );
  registerTraderIpc();
  registerPob2Ipc();
}

Object.assign(exports, { initPobWorker, shutdownPobWorker, registerPobIpc });
