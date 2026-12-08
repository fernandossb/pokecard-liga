import { app, BrowserWindow, WebContentsView, ipcMain, dialog, nativeImage, session } from 'electron';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorker, PSM } from 'tesseract.js';
import eng from '@tesseract.js-data/eng';
import sharp from 'sharp';
import { buildCollectionTasks, fingerprintBackup } from './collection.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(HERE, '..');
const LIGA_HOME = 'https://www.ligapokemon.com.br/';
const CARD_DELAY_MIN = 3_000;
const CARD_DELAY_MAX = 5_000;
const PAGE_RETRY_MS = 20_000;
const MAX_PAGE_RETRIES = 3;

// Keep scan progress in the same profile used by the original portable build,
// regardless of Electron's inferred product name on a new machine/version.
app.setPath('userData', path.join(app.getPath('appData'), 'pokecard-liga-collection-portable'));

let win;
let browserView;
let scanState = null;
let scanRunning = false;
let pauseRequested = false;
let scanPromise = null;
let ligaQueue;
let catalogIndexHash = '';
let pageScannerSource;
let tesseractWorkerPromise;
let currentLayout = { x: 400, y: 170, width: 700, height: 650 };

function dataPath(file) {
  return app.isPackaged
    ? path.join(process.resourcesPath, file)
    : path.resolve(APP_DIR, '../../data', file);
}

function stateFilePath() {
  return path.join(app.getPath('userData'), 'collection-scan.json');
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function persistState() {
  if (!scanState) return;
  scanState.updatedAt = new Date().toISOString();
  const file = stateFilePath();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp`;
  await fs.writeFile(temp, JSON.stringify(scanState));
  await fs.rename(temp, file);
}

function summary() {
  const results = scanState?.results || {};
  const tasks = scanState?.tasks || [];
  const completed = Object.keys(results).length;
  const total = tasks.length;
  const current = tasks.find(task => !results[task.taskId]) || null;
  const taskById = new Map(tasks.map(task => [task.taskId, task]));
  const cardById = new Map((ligaQueue?.cards || []).map(card => [String(card.cardId), card]));
  const quantityMetadataReady = tasks.every(task => Number(task.quantity) > 0);
  const totalOwnedQuantity = quantityMetadataReady
    ? tasks.reduce((sum, task) => sum + Number(task.quantity), 0) : 0;
  let pricedQuantity = 0;
  let collectionValueBrl = 0;
  for (const result of Object.values(results)) {
    if (result.status !== 'found' || !Number.isFinite(Number(result.priceBrl))) continue;
    const task = taskById.get(result.taskId);
    const quantity = Number(result.quantity || task?.quantity) || 0;
    if (!quantity) continue;
    pricedQuantity += quantity;
    collectionValueBrl += Number(result.priceBrl) * quantity;
  }
  const measuredDurations = Object.values(results).map(result => Number(result.captureDurationMs) || 0)
    .filter(duration => duration > 0).slice(-20);
  const averageCaptureMs = measuredDurations.length
    ? measuredDurations.reduce((sum, duration) => sum + duration, 0) / measuredDurations.length
    : 8_000;
  const estimatedRemainingMs = Math.max(0, total - completed) * (averageCaptureMs + 4_000);
  return {
    imported: Boolean(scanState?.backupHash) && !scanState?.needsReimport,
    needsReimport: Boolean(scanState?.needsReimport),
    backupName: scanState?.backupName || '',
    total,
    completed,
    quantityMetadataReady,
    totalOwnedQuantity,
    pricedQuantity,
    collectionValueBrl: quantityMetadataReady ? collectionValueBrl : null,
    estimatedRemainingMs,
    estimateSampleCount: measuredDurations.length,
    missingCount: scanState?.missingCards?.length || 0,
    current,
    running: scanRunning,
    paused: Boolean(scanState?.paused),
    pauseReason: scanState?.pauseReason || '',
    updatedAt: scanState?.updatedAt || '',
    results: Object.values(results).slice(-120).map(result => {
      const task = taskById.get(result.taskId);
      const card = cardById.get(String(result.cardId || task?.cardId || ''));
      return {
        ...result,
        number: result.number || task?.number || card?.number || '',
        setTotal: result.setTotal || task?.setTotal || card?.setTotal || '',
      };
    }),
    missingCards: (scanState?.missingCards || []).slice(0, 500),
  };
}

function sendProgress(extra = {}) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('scan:progress', { ...summary(), ...extra });
}

function buildMainWindow() {
  win = new BrowserWindow({
    width: 1460,
    height: 940,
    minWidth: 560,
    minHeight: 420,
    backgroundColor: '#10151d',
    title: 'POKECARD · Preços da coleção',
    webPreferences: {
      preload: path.join(APP_DIR, 'src/preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  const ligaSession = session.fromPartition('persist:pokecard-liga');
  browserView = new WebContentsView({
    webPreferences: {
      session: ligaSession,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.contentView.addChildView(browserView);
  const ligaContents = browserView.webContents;
  let ligaZoom = 1.30;
  const applyZoom = () => ligaContents.setZoomFactor(ligaZoom);
  ligaContents.on('did-finish-load', applyZoom);
  ligaContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !input.control || input.alt) return;
    const key = input.key;
    if (!['+', '=', '-', '0'].includes(key)) return;
    event.preventDefault();
    ligaZoom = key === '0' ? 1.30 : Math.max(0.8, Math.min(2, ligaZoom + (key === '-' ? -0.1 : 0.1)));
    applyZoom();
  });
  browserView.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  browserView.webContents.on('will-navigate', (event, url) => {
    try {
      const target = new URL(url);
      if (target.protocol !== 'https:' || !/(^|\.)ligapokemon\.com\.br$/i.test(target.hostname)) event.preventDefault();
    } catch { event.preventDefault(); }
  });
  browserView.webContents.on('did-finish-load', () => sendProgress({ pageUrl: browserView.webContents.getURL() }));
  browserView.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
    if (isMainFrame && scanRunning) sendProgress({ notice: `Falha ao carregar a Liga (${code}): ${description}`, failedUrl: url });
  });
  win.on('resize', () => applyBrowserBounds());
  win.on('closed', () => { win = null; browserView = null; });
  win.loadFile(path.join(APP_DIR, 'src/index.html'));
  browserView.webContents.loadURL(LIGA_HOME).catch(() => {});
}

function applyBrowserBounds(bounds = currentLayout) {
  if (!browserView || browserView.webContents.isDestroyed()) return;
  const max = win?.getContentBounds() || { width: 1400, height: 900 };
  const x = Math.max(0, Math.round(Number(bounds.x) || 0));
  const y = Math.max(0, Math.round(Number(bounds.y) || 0));
  const width = Math.max(240, Math.min(Math.round(Number(bounds.width) || 700), max.width - x));
  const height = Math.max(160, Math.min(Math.round(Number(bounds.height) || 600), max.height - y));
  currentLayout = { x, y, width, height };
  browserView.setBounds(currentLayout);
}

function emitProgress(message) {
  scanState.lastMessage = message;
  sendProgress({ message });
}

async function loadScanState() {
  try {
    scanState = await readJson(stateFilePath());
    if (!Array.isArray(scanState.tasks) || !scanState.results || typeof scanState.results !== 'object') scanState = null;
    if (scanState) scanState.needsReimport = scanState.indexHash !== catalogIndexHash;
  } catch { scanState = null; }
}

async function importCollection() {
  const result = await dialog.showOpenDialog(win, {
    title: 'Escolha o backup exportado pelo POKECARD',
    properties: ['openFile'],
    filters: [{ name: 'Backup POKECARD', extensions: ['json'] }],
  });
  if (result.canceled || !result.filePaths[0]) return { canceled: true };
  const file = result.filePaths[0];
  const text = await fs.readFile(file, 'utf8');
  const backup = JSON.parse(text);
  const built = buildCollectionTasks(backup, ligaQueue);
  const backupHash = fingerprintBackup(text);
  const collectionHash = fingerprintBackup(JSON.stringify(backup.state.entries));
  const taskHash = fingerprintBackup(JSON.stringify(built.tasks.map(task => [task.taskId, task.quantity])));
  const priorCollectionHash = scanState?.collectionHash || scanState?.backupHash;
  if (priorCollectionHash === collectionHash && scanState?.taskHash === taskHash
    && scanState?.indexHash === catalogIndexHash) {
    scanState.backupName = path.basename(file);
    scanState.needsReimport = false;
    await persistState();
    sendProgress({ message: 'Este backup já está carregado; o progresso anterior foi preservado.' });
    return summary();
  }
  const taskIds = new Set(built.tasks.map(task => task.taskId));
  const retainedResults = priorCollectionHash === collectionHash
    ? Object.fromEntries(Object.entries(scanState?.results || {}).filter(([taskId]) => taskIds.has(taskId)))
    : {};
  scanState = {
    schemaVersion: 1,
    backupName: path.basename(file),
    backupHash,
    collectionHash,
    indexHash: catalogIndexHash,
    taskHash,
    importedAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    tasks: built.tasks,
    missingCards: built.missingCards,
    results: retainedResults,
    paused: false,
    pauseReason: '',
  };
  await persistState();
  sendProgress({ message: `Backup carregado: ${built.tasks.length} carta(s)/acabamento(s) na fila.` });
  return summary();
}

function parsePrice(text) {
  const source = String(text || '').replace(/[Oo]/g, '0');
  // Liga's tiny price label can make OCR put a space after the decimal comma,
  // e.g. "0, 14 1" where the final 1 belongs to the adjacent quantity field.
  // Capture exactly two cents digits after optional whitespace and ignore only
  // whitespace inside the parsed amount; leave the following quantity outside.
  const matches = [...source.matchAll(/(?:R\s*\$\s*)?((?:\d{1,3}(?:\.\d{3})+|\d+)[,.]\s*\d{2})/gi)];
  if (!matches.length) {
    // Tiny crops can lose the comma ("0,14" -> "014"); an adjacent
    // quantity may then appear as another token ("014 1"). Infer cents only
    // from a leading-zero, three-digit token. OCR still requires 2-pass match.
    const cents = source.match(/(?:^|\D)0(\d{2})(?=\s|\D|$)/);
    return cents ? Number(`0.${cents[1]}`) : null;
  }
  // OCR can include nearby labels; take the first amount in the captured crop.
  const raw = matches[0][1].replace(/\s+/g, '');
  // Prices normally use the Brazilian decimal comma, but OCR may recognize it
  // as a dot (e.g. "1.70"). Only dots before a comma are thousands separators.
  const normalized = raw.includes(',')
    ? raw.replaceAll('.', '').replace(',', '.')
    : raw;
  const value = Number(normalized);
  return Number.isFinite(value) && value >= 0.01 && value <= 1_000_000 ? value : null;
}

async function getOcrWorker() {
  tesseractWorkerPromise ||= createWorker('eng', 1, {
    langPath: eng.langPath,
    gzip: true,
    logger: () => {},
  }).then(async worker => {
    await worker.setParameters({
      tessedit_pageseg_mode: PSM.SINGLE_LINE,
      tessedit_char_whitelist: '0123456789.,',
      user_defined_dpi: '300',
    });
    return worker;
  }).catch(error => {
    tesseractWorkerPromise = null;
    throw error;
  });
  return tesseractWorkerPromise;
}

async function screenshotPng() {
  const wc = browserView?.webContents;
  if (!wc || wc.isDestroyed()) throw new Error('A janela da Liga não está disponível para capturar o preço.');
  const debuggerApi = wc.debugger;
  let attached = false;
  try {
    if (!debuggerApi.isAttached()) {
      debuggerApi.attach('1.3');
      attached = true;
    }
    const shot = await debuggerApi.sendCommand('Page.captureScreenshot', {
      format: 'png', fromSurface: true, captureBeyondViewport: false,
    });
    if (!shot?.data) throw new Error('O navegador não retornou a imagem do anúncio.');
    return Buffer.from(shot.data, 'base64');
  } finally {
    if (attached) {
      try { debuggerApi.detach(); } catch {}
    }
  }
}

function recoverDecimalPrice(readings) {
  const explicit = readings.filter(({ text, priceBrl }) =>
    priceBrl != null && /^\s*\d+[,.]\s*\d{2}\s*$/.test(text));
  if (!explicit.length || explicit.some(item => item.priceBrl !== explicit[0].priceBrl)) return null;
  const first = explicit[0];
  const digits = first.text.replace(/\D/g, '');
  const corroborated = readings.some(item => item !== first &&
    /^\s*\d+\s*$/.test(item.text) && item.text.trim() === digits);
  return corroborated ? { ...first, consensus: true } : null;
}

function recoverMissingSeparator(readings) {
  if (readings.some(({ text, priceBrl }) => priceBrl != null && /[,.]/.test(text))) return null;
  const counts = new Map();
  for (const reading of readings) {
    const digits = reading.text.trim();
    if (!/^\d{2,9}$/.test(digits)) continue;
    const votes = (counts.get(digits) || 0) + 1;
    counts.set(digits, votes);
    const priceBrl = Number(digits) / 100;
    if (votes >= 2 && priceBrl >= 0.01 && priceBrl <= 1_000_000) {
      return { ...reading, priceBrl, consensus: true };
    }
  }
  return null;
}

async function readVisualPrice(rect, png) {
  const full = nativeImage.createFromBuffer(png);
  const imageSize = full.getSize();
  const scale = imageSize.width / Math.max(1, Number(rect.viewportWidth) || currentLayout.width);
  const x = Math.max(0, Math.floor(Number(rect.x) * scale));
  const y = Math.max(0, Math.floor(Number(rect.y) * scale));
  const width = Math.max(1, Math.min(imageSize.width - x, Math.ceil(Number(rect.width) * scale)));
  const height = Math.max(1, Math.min(imageSize.height - y, Math.ceil(Number(rect.height) * scale)));
  if (x >= imageSize.width || y >= imageSize.height) throw new Error('O preço está fora da área visível da janela.');
  const cropped = full.crop({ x, y, width, height }).toPNG();
  const upscale = await sharp(cropped).resize({ width: Math.max(480, width * 3), withoutEnlargement: false })
    .png().toBuffer();
  const highContrast = await sharp(cropped).resize({ width: Math.max(640, width * 4), withoutEnlargement: false })
    .grayscale().normalize().sharpen().threshold(155).png().toBuffer();
  const worker = await getOcrWorker();
  let last = { priceBrl: null, confidence: 0, text: '' };
  const readings = [];
  const grayscale = await sharp(cropped)
    .resize({ width: Math.max(560, width * 4) })
    .grayscale().normalize()
    .extend({ top: 18, bottom: 18, left: 18, right: 18, background: '#ffffff' })
    .png().toBuffer();
  for (const input of [upscale, highContrast, grayscale]) {
    const recognized = await worker.recognize(input);
    const confidence = Number(recognized.data.confidence) || 0;
    const text = recognized.data.text || '';
    const priceBrl = parsePrice(text);
    const wordConfidence = Math.max(0, ...(recognized.data.words || [])
      .filter(word => parsePrice(word.text) === priceBrl)
      .map(word => Number(word.confidence) || 0));
    const reading = { priceBrl, confidence: Math.max(confidence, wordConfidence), text };
    readings.push(reading);
    last = reading;

  }

  for (const reading of readings) {
    if (reading.priceBrl == null) continue;
    const matching = readings.filter(item => item.priceBrl === reading.priceBrl);
    if (matching.length >= 2) {
      const confidence = Math.max(...matching.map(item => item.confidence));
      if (confidence >= 12 || matching.every(item => /\d[,.]\s*\d{2}\b/.test(item.text))) {
        return { ...reading, confidence, consensus: true };
      }
    }
  }
  const recovered = recoverDecimalPrice(readings) ?? recoverMissingSeparator(readings);
  if (recovered) return recovered;
  last = { ...last, priceBrl: null };
  return { ...last, text: readings.map(item => item.text.trim()).join(' | ') };
}

function wait(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

async function captureTask(task, forceReload = false) {
  const wc = browserView.webContents;
  const targetUrl = new URL(task.detailUrl);
  if (targetUrl.protocol !== 'https:' || !/(^|\.)ligapokemon\.com\.br$/i.test(targetUrl.hostname)) {
    throw new Error('O endereço da carta não pertence ao site oficial da Liga Pokémon.');
  }
  if (forceReload || wc.getURL() !== targetUrl.toString()) await wc.loadURL(targetUrl.toString());
  const cardPayload = JSON.stringify({ cardId: task.cardId, finish: task.finish, availableEnums: task.availableEnums });
  const script = `${pageScannerSource}\nwindow.__pokecardScanCard(${cardPayload})`;
  let captured;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    captured = await wc.executeJavaScript(script);
    if (captured?.reason === 'challenge_or_interstitial') {
      const error = new Error('A Liga solicitou verificação. Resolva-a no painel do navegador e toque em Retomar.');
      error.challenge = true;
      throw error;
    }
    if (captured?.ready) break;
    await wait(500);
  }
  if (!captured?.ready) throw new Error(captured?.reason || 'A lista de anúncios da carta não carregou.');
  if (captured.candidate?.needsOcr) {
    emitProgress(`Lendo visualmente o primeiro anúncio PT-BR/NM para ${task.name} · ${task.finish}…`);
    const png = await screenshotPng();
    const regions = [captured.candidate.priceRect].flat().filter(Boolean);
    let ocr = { priceBrl: null, confidence: 0, text: '' };
    for (const region of regions) {
      ocr = await readVisualPrice(region, png);
      if (ocr.priceBrl != null) break;
    }
    if (ocr.priceBrl == null) {
      const snippet = String(ocr.text || '').replace(/\s+/g, ' ').trim().slice(0, 40) || 'nenhum texto reconhecido';
      const error = new Error(`O preço do primeiro anúncio compatível não pôde ser lido com segurança (OCR ${Math.round(ocr.confidence)}%; leitura: ${snippet}).`);
      error.ocr = ocr;
      throw error;
    }
    captured.candidate.priceBrl = ocr.priceBrl;
    captured.candidate.ocr = { confidence: ocr.confidence, text: ocr.text, consensus: Boolean(ocr.consensus) };
  }
  return captured;
}

async function scanLoop() {
  if (!scanState || !browserView) throw new Error('Importe primeiro o backup da coleção.');
  scanRunning = true;
  scanState.paused = false;
  scanState.pauseReason = '';
  sendProgress({ message: 'Pesquisa sequencial iniciada.' });
  let consecutiveRetries = 0;
  try {
    while (scanRunning) {
      const task = scanState.tasks.find(item => !scanState.results[item.taskId]);
      if (!task) {
        scanState.paused = false;
        scanState.pauseReason = '';
        const unmatched = scanState.missingCards?.length || 0;
        emitProgress(unmatched
          ? `Fila concluída. ${unmatched} carta(s)/acabamento(s) ficaram sem vínculo seguro com a Liga e não foram pesquisados.`
          : 'Todas as cartas e acabamentos do backup foram pesquisados.');
        break;
      }
      if (pauseRequested) {
        pauseRequested = false;
        scanState.paused = true;
        scanState.pauseReason = 'Pausada pelo usuário.';
        emitProgress('Pesquisa pausada; o progresso foi salvo.');
        break;
      }
      emitProgress(`Pesquisando ${Object.keys(scanState.results).length + 1}/${scanState.tasks.length}: ${task.name} · ${task.finish}`);
      try {
        const taskStartedAt = Date.now();
        const result = await captureTask(task, consecutiveRetries > 0);
        const captureDurationMs = Date.now() - taskStartedAt;
        const price = result.candidate?.priceBrl;
        scanState.results[task.taskId] = {
          taskId: task.taskId,
          cardId: task.cardId,
          name: task.name,
          setName: task.setName,
          number: task.number || '',
          setTotal: task.setTotal || '',
          quantity: task.quantity || 0,
          captureDurationMs,
          finish: task.finish,
          variantEnum: task.finish,
          status: price == null ? 'not-found' : 'found',
          priceBrl: price ?? null,
          seller: result.candidate?.seller || '',
          listingId: result.candidate?.listingId || '',
          condition: result.candidate?.condition || '',
          language: result.candidate?.language || '',
          url: result.candidate?.url || task.detailUrl,
          observedAt: new Date().toISOString(),
          priceSource: result.candidate?.ocr ? 'ocr' : (price == null ? '' : 'liga-dom'),
          ocr: result.candidate?.ocr || null,
          message: result.candidate?.message || (price == null ? 'Nenhum anúncio compatível encontrado.' : ''),
        };
        await persistState();
        consecutiveRetries = 0;
        sendProgress({ lastResult: scanState.results[task.taskId] });
        if (pauseRequested) {
          pauseRequested = false;
          scanState.paused = true;
          scanState.pauseReason = 'Pausada pelo usuário.';
          emitProgress('Pesquisa pausada; o progresso foi salvo.');
          break;
        }
        await wait(CARD_DELAY_MIN + Math.random() * (CARD_DELAY_MAX - CARD_DELAY_MIN));
      } catch (error) {
        if (error.challenge) {
          scanState.paused = true;
          scanState.pauseReason = error.message;
          emitProgress(error.message);
          break;
        }
        if (error.ocr) {
          scanState.paused = true;
          scanState.pauseReason = `${error.message} Tentarei novamente a mesma carta quando você tocar em Retomar.`;
          scanState.lastOcrError = { taskId: task.taskId, confidence: error.ocr.confidence, text: error.ocr.text };
          await persistState();
          emitProgress(scanState.pauseReason);
          break;
        }
        consecutiveRetries += 1;
        if (consecutiveRetries > MAX_PAGE_RETRIES) {
          scanState.paused = true;
          scanState.pauseReason = `Parei após ${MAX_PAGE_RETRIES} falhas seguidas. ${error.message}`;
          await persistState();
          emitProgress(scanState.pauseReason);
          break;
        }
        emitProgress(`A página falhou; vou tentar ${consecutiveRetries}/${MAX_PAGE_RETRIES} novamente em 20 segundos. ${error.message}`);
        await wait(PAGE_RETRY_MS);
      }
    }
  } finally {
    scanRunning = false;
    await persistState().catch(() => {});
    sendProgress();
  }
}

async function startScan() {
  if (scanRunning) return summary();
  if (scanState?.needsReimport) throw new Error('O índice de cartas foi atualizado. Reimporte o backup do POKECARD para reconstruir a fila e preservar o progresso anterior.');
  if (!scanState?.tasks?.length) throw new Error('Importe um backup que tenha pelo menos uma carta própria com acabamento pesquisável.');
  scanPromise = scanLoop();
  scanPromise.catch(error => {
    scanState.paused = true;
    scanState.pauseReason = error.message;
    persistState().catch(() => {});
    emitProgress(error.message);
  });
  return summary();
}

function applyLigaPrices(backup, results) {
  let updated = 0;
  for (const [cardId, entry] of Object.entries(backup.state.entries)) {
    for (const variant of entry.variants || []) {
      if (!(variant.quantity > 0) || variant.language !== 'pt-br' ||
          !['Near Mint', 'nm'].includes(variant.condition) ||
          variant.edition !== 'unlimited' || variant.distribution !== 'unstamped' ||
          variant.artVariant !== 'standard' || variant.gradingCompany !== 'Não graduada' ||
          variant.variantTags?.length) continue;
      const offer = results[cardId + '::' + variant.pricingVariant];
      if (offer?.status !== 'found' || offer.language !== 'PT' || offer.condition !== 'NM' ||
          !Number.isFinite(offer.priceBrl) || offer.priceBrl <= 0) continue;
      variant.manualEstimatedValue = offer.priceBrl;
      variant.manualEstimatedValueUpdatedAt = offer.observedAt || new Date().toISOString();
      updated++;
    }
  }
  return updated;
}

async function exportResults() {
  if (!scanState || scanRunning) throw new Error('Pause a pesquisa antes de exportar.');
  const snapshot = scanState;
  const input = await dialog.showOpenDialog(win, {
    title: 'Selecione o backup original desta coleção',
    properties: ['openFile'],
    filters: [{ name: 'Backup POKECARD', extensions: ['json'] }],
  });
  if (input.canceled) return { canceled: true };
  const original = input.filePaths[0];
  const backup = await readJson(original);
  if (backup.format !== 'fichario-pokemon-br-plus-backup' || !backup.state?.entries ||
      fingerprintBackup(JSON.stringify(backup.state.entries)) !== snapshot.collectionHash) {
    throw new Error('Selecione o mesmo backup da coleção usada nesta pesquisa.');
  }
  const updated = applyLigaPrices(backup, snapshot.results);
  if (!updated) throw new Error('Nenhum preço compatível para exportar.');
  const output = await dialog.showSaveDialog(win, {
    title: 'Salvar backup da coleção com preços',
    defaultPath: path.join(path.dirname(original), 'pokecard-colecao-com-precos.json'),
    filters: [{ name: 'Backup POKECARD', extensions: ['json'] }],
  });
  if (output.canceled) return { canceled: true };
  if (path.resolve(output.filePath).toLowerCase() === path.resolve(original).toLowerCase()) {
    throw new Error('Escolha outro nome para a cópia com preços.');
  }
  backup.exportedAt = new Date().toISOString();
  await fs.writeFile(output.filePath, JSON.stringify(backup), 'utf8');
  return { filePath: output.filePath };
}

function registerIpc() {
  ipcMain.handle('collection:import', () => importCollection());
  ipcMain.handle('scan:start', () => startScan());
  ipcMain.handle('scan:restart', async () => {
    if (scanRunning || !scanState?.tasks?.length || scanState.needsReimport) return summary();
    const confirmation = await dialog.showMessageBox(win, {
      type: 'question',
      buttons: ['Cancelar', 'Recomeçar do zero'],
      defaultId: 0,
      cancelId: 0,
      message: 'Começar a pesquisa pela primeira carta?',
      detail: 'Os preços coletados serão apagados. O backup carregado será mantido.',
    });
    if (confirmation.response !== 1 || scanRunning || scanState?.needsReimport) return summary();
    const previous = scanState;
    scanState = { ...previous, results: {}, paused: false, pauseReason: '', lastMessage: '' };
    delete scanState.lastOcrError;
    try { await persistState(); }
    catch (error) { scanState = previous; throw error; }
    pauseRequested = false;
    return startScan();
  });
  ipcMain.handle('scan:pause', () => {
    pauseRequested = true;
    return summary();
  });
  ipcMain.handle('scan:status', () => summary());
  ipcMain.handle('scan:export', () => exportResults());
  ipcMain.handle('liga:home', async () => {
    if (!browserView?.webContents) return;
    await browserView.webContents.loadURL(LIGA_HOME);
  });
  ipcMain.on('layout:browser', (_event, bounds) => applyBrowserBounds(bounds));
}

app.whenReady().then(async () => {
  app.setName('POKECARD Liga');
  const [queue, fallback] = await Promise.all([
    readJson(dataPath('ligapokemon-browser-queue.json')),
    readJson(dataPath('ligapokemon-collection-fallback.json')),
  ]);
  const indexedIds = new Set((queue.cards || []).map(card => String(card.cardId)));
  ligaQueue = {
    ...queue,
    cards: [...(queue.cards || []), ...(fallback.cards || []).filter(card => !indexedIds.has(String(card.cardId)))],
  };
  catalogIndexHash = fingerprintBackup(JSON.stringify(ligaQueue.cards.map(card => [
    card.cardId, card.detailUrl, card.availableEnums,
  ])));
  pageScannerSource = await fs.readFile(path.join(APP_DIR, 'src/page-scan.js'), 'utf8');
  await loadScanState();
  registerIpc();
  buildMainWindow();
  sendProgress({ message: scanState?.needsReimport
    ? 'O índice foi atualizado. Reimporte o backup para incluir as novas correspondências e retomar.'
    : scanState ? 'Pesquisa anterior carregada. Você pode retomar.' : 'Importe o backup do POKECARD para começar.' });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  scanRunning = false;
  if (tesseractWorkerPromise) tesseractWorkerPromise.then(worker => worker.terminate()).catch(() => {});
});
