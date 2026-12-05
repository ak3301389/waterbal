'use strict';

/**
 * Electron-обёртка «Водный баланс» (Waterbal).
 * Статика раздаётся локальным HTTP-сервером 127.0.0.1:45822,
 * плюс API для автообновления Windows-установщика.
 */

const { app, BrowserWindow, Menu, Notification, shell, screen } = require('electron');
const http = require('http');
const fs = require('fs');
const path = require('path');

const pkg = require('./package.json');

// Штатный автообновлятор electron-builder: GitHub Releases + latest.yml.
// Требуется именно dependencies (electron-builder кладёт в asar только prod-зависимости).
let autoUpdater = null;
try {
  ({ autoUpdater } = require('electron-updater'));
} catch (error) {
  console.warn('electron-updater недоступен:', error.message);
}

const HOST = '127.0.0.1';
const PORT = 45822;
const ROOT_DIR = __dirname;
const APP_USER_MODEL_ID = 'com.ak3301389.waterbal';
const APP_TITLE = `Водный баланс • v${pkg.version} (${pkg.buildDate})`;
const WINDOW_STATE_FILE = path.join(app.getPath('userData'), 'window-state.json');
const DEFAULT_BOUNDS = { width: 520, height: 900 };

// Windows-тосты работают только при заданном AppUserModelID, причём до готовности приложения
if (process.platform === 'win32') app.setAppUserModelId(APP_USER_MODEL_ID);

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8'
};

const NO_CACHE_EXTENSIONS = new Set(['.html', '.htm', '.js', '.mjs', '.json', '.webmanifest']);

let mainWindow = null;
let serverPort = PORT;
let saveStateTimer = null;

/* ============================ Состояние окна ============================ */

function readWindowState() {
  try {
    const raw = fs.readFileSync(WINDOW_STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (error) {
    // Файла ещё нет или он повреждён — используем значения по умолчанию
  }
  return null;
}

function isBoundsVisible(bounds) {
  const displays = screen.getAllDisplays();
  return displays.some((display) => {
    const area = display.workArea;
    const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
    const overlapY = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
    return overlapX >= 100 && overlapY >= 100;
  });
}

function getInitialWindowState() {
  const saved = readWindowState();
  if (!saved) return { ...DEFAULT_BOUNDS, isMaximized: false };

  const state = {
    width: Math.max(360, Math.round(Number(saved.width) || DEFAULT_BOUNDS.width)),
    height: Math.max(480, Math.round(Number(saved.height) || DEFAULT_BOUNDS.height)),
    x: Number.isFinite(saved.x) ? Math.round(saved.x) : undefined,
    y: Number.isFinite(saved.y) ? Math.round(saved.y) : undefined,
    isMaximized: !!saved.isMaximized
  };

  const hasPosition = state.x !== undefined && state.y !== undefined;
  if (!hasPosition || !isBoundsVisible({ x: state.x, y: state.y, width: state.width, height: state.height })) {
    // Окно оказалось за пределами доступных мониторов — центрируем
    delete state.x;
    delete state.y;
  }
  return state;
}

function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const bounds = mainWindow.getNormalBounds();
    const payload = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.round(bounds.width),
      height: Math.round(bounds.height),
      isMaximized: mainWindow.isMaximized()
    };
    fs.mkdirSync(path.dirname(WINDOW_STATE_FILE), { recursive: true });
    fs.writeFileSync(WINDOW_STATE_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch (error) {
    console.warn('Не удалось сохранить геометрию окна:', error.message);
  }
}

function scheduleSaveWindowState() {
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    saveStateTimer = null;
    saveWindowState();
  }, 400);
}

/* ============================ Локальный сервер ============================ */

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function resolveStaticPath(pathname) {
  let relativePath;
  try {
    relativePath = decodeURIComponent(pathname);
  } catch (error) {
    relativePath = pathname;
  }
  if (!relativePath || relativePath === '/') relativePath = '/index.html';

  const normalized = path.normalize(relativePath).replace(/^[\\/]+/, '');
  const fullPath = path.join(ROOT_DIR, normalized);
  if (fullPath !== ROOT_DIR && !fullPath.startsWith(ROOT_DIR + path.sep)) return null;
  return fullPath;
}

function serveStatic(req, res, pathname) {
  const filePath = resolveStaticPath(pathname);
  if (!filePath) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (statError, stat) => {
    if (statError || !stat.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    const extension = path.extname(filePath).toLowerCase();
    const headers = {
      'Content-Type': MIME_TYPES[extension] || 'application/octet-stream',
      'Content-Length': stat.size,
      'Cache-Control': NO_CACHE_EXTENSIONS.has(extension) ? 'no-store' : 'public, max-age=86400'
    };

    res.writeHead(200, headers);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const stream = fs.createReadStream(filePath);
    stream.on('error', () => {
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Read error');
    });
    stream.pipe(res);
  });
}

/* ============================ Автообновление (electron-updater) ============================ */

const UPDATE_FEED = { provider: 'github', owner: 'ak3301389', repo: 'waterbal' };
const UPDATE_LOG_FILE = path.join(app.getPath('userData'), 'update.log');
const UPDATE_LOG_LIMIT = 512 * 1024;
const UPDATE_CHECK_TIMEOUT = 45 * 1000;

let updateStatus = {
  status: 'idle', // idle | checking | available | not-available | downloading | downloaded | error
  percent: 0,
  error: '',
  version: '',
  releaseNotes: ''
};
let updateCheckInFlight = null;

// Подробный лог автообновления: %APPDATA%\<AppName>\update.log
function logUpdate(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    fs.mkdirSync(path.dirname(UPDATE_LOG_FILE), { recursive: true });
    fs.appendFileSync(UPDATE_LOG_FILE, line, 'utf8');
  } catch (error) {
    // лог не критичен для запуска приложения
  }
  console.log('[update]', String(message));
}

// Держим файл лога в разумных пределах, чтобы он не рос бесконечно
function trimUpdateLog() {
  try {
    const stat = fs.statSync(UPDATE_LOG_FILE);
    if (stat.size <= UPDATE_LOG_LIMIT) return;
    const raw = fs.readFileSync(UPDATE_LOG_FILE, 'utf8');
    fs.writeFileSync(UPDATE_LOG_FILE, raw.slice(-Math.floor(UPDATE_LOG_LIMIT / 2)), 'utf8');
  } catch (error) {
    // файла ещё нет — чистить нечего
  }
}

function setUpdateStatus(patch) {
  updateStatus = { ...updateStatus, ...patch, updatedAt: Date.now() };
}

function readJsonBody(req, limitBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Слишком большой запрос'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        reject(new Error('Некорректный JSON'));
      }
    });
    req.on('error', reject);
  });
}

// Настройка electron-updater: проверка и скачивание — только по запросу из UI
function setupAutoUpdater() {
  if (!autoUpdater) {
    logUpdate('electron-updater не загружен — автообновление недоступно');
    return;
  }

  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.logger = {
    info: (message) => logUpdate(`info: ${message}`),
    warn: (message) => logUpdate(`warn: ${message}`),
    error: (message) => logUpdate(`error: ${message}`),
    debug: (message) => logUpdate(`debug: ${message}`)
  };

  try {
    autoUpdater.setFeedURL(UPDATE_FEED);
    logUpdate(`feed: ${UPDATE_FEED.provider} ${UPDATE_FEED.owner}/${UPDATE_FEED.repo}`);
  } catch (error) {
    logUpdate(`setFeedURL: ${error.message}`);
  }

  autoUpdater.on('checking-for-update', () => {
    setUpdateStatus({ status: 'checking', percent: 0, error: '' });
    logUpdate('проверка обновлений…');
  });

  autoUpdater.on('update-available', (info) => {
    setUpdateStatus({
      status: 'available',
      version: String((info && info.version) || ''),
      releaseNotes: normalizeReleaseNotes(info && info.releaseNotes),
      error: ''
    });
    logUpdate(`доступна версия ${(info && info.version) || '?'}`);
  });

  autoUpdater.on('update-not-available', (info) => {
    setUpdateStatus({
      status: 'not-available',
      version: String((info && info.version) || pkg.version),
      percent: 0,
      error: ''
    });
    logUpdate(`обновлений нет (последняя ${(info && info.version) || pkg.version})`);
  });

  autoUpdater.on('download-progress', (progress) => {
    const percent = Math.max(0, Math.min(100, Math.round(Number(progress && progress.percent) || 0)));
    setUpdateStatus({ status: 'downloading', percent, error: '' });
  });

  autoUpdater.on('error', (error) => {
    const message = error && error.message ? error.message : String(error);
    setUpdateStatus({ status: 'error', error: message });
    logUpdate(`ошибка автообновления: ${message}`);
  });

  // Скачали — молча закрываемся, а NSIS-установщик доставит новую версию и запустит приложение
  autoUpdater.on('update-downloaded', (info) => {
    setUpdateStatus({
      status: 'downloaded',
      percent: 100,
      version: String((info && info.version) || ''),
      error: ''
    });
    logUpdate(`обновление ${(info && info.version) || ''} скачано — перезапуск для установки`);
    setImmediate(() => {
      try {
        // isSilent = false, isForceRunAfter = true
        autoUpdater.quitAndInstall(false, true);
      } catch (error) {
        logUpdate(`quitAndInstall: ${error.message}`);
      }
    });
  });

  logUpdate(`автообновление инициализировано (текущая версия ${pkg.version})`);
}

function normalizeReleaseNotes(notes) {
  if (!notes) return '';
  if (typeof notes === 'string') return notes.slice(0, 4000);
  if (Array.isArray(notes)) {
    return notes
      .map((item) => String((item && (item.note || item.version)) || '').trim())
      .filter(Boolean)
      .join('\n')
      .slice(0, 4000);
  }
  return String(notes).slice(0, 4000);
}

// Проверка обновлений: промис закрывается по событиям electron-updater
function checkForUpdates() {
  if (!autoUpdater) return Promise.reject(new Error('electron-updater недоступен'));
  if (updateCheckInFlight) return updateCheckInFlight;

  updateCheckInFlight = new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;

    const finish = (done, payload) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      autoUpdater.removeListener('update-available', onAvailable);
      autoUpdater.removeListener('update-not-available', onNotAvailable);
      autoUpdater.removeListener('error', onError);
      updateCheckInFlight = null;
      done(payload);
    };

    const onAvailable = (info) => finish(resolve, {
      updateAvailable: true,
      version: String((info && info.version) || ''),
      releaseNotes: normalizeReleaseNotes(info && info.releaseNotes)
    });
    const onNotAvailable = (info) => finish(resolve, {
      updateAvailable: false,
      version: String((info && info.version) || pkg.version),
      releaseNotes: ''
    });
    const onError = (error) => finish(reject, error instanceof Error ? error : new Error(String(error)));

    timer = setTimeout(() => finish(reject, new Error('таймаут проверки обновлений')), UPDATE_CHECK_TIMEOUT);
    autoUpdater.on('update-available', onAvailable);
    autoUpdater.on('update-not-available', onNotAvailable);
    autoUpdater.on('error', onError);

    setUpdateStatus({ status: 'checking', percent: 0, error: '' });
    Promise.resolve()
      .then(() => autoUpdater.checkForUpdates())
      .catch(onError);
  });

  return updateCheckInFlight;
}

async function handleWinCheckRequest(res) {
  try {
    const result = await checkForUpdates();
    sendJson(res, 200, {
      ok: true,
      updateAvailable: !!result.updateAvailable,
      version: result.version,
      releaseNotes: result.releaseNotes,
      currentVersion: pkg.version
    });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setUpdateStatus({ status: 'error', error: message });
    logUpdate(`/api/win-check: ${message}`);
    sendJson(res, 200, {
      ok: false,
      updateAvailable: false,
      version: pkg.version,
      releaseNotes: '',
      currentVersion: pkg.version,
      error: message
    });
  }
}

function handleWinDownloadRequest(res) {
  if (!autoUpdater) {
    sendJson(res, 503, { ok: false, error: 'electron-updater недоступен' });
    return;
  }

  if (updateStatus.status === 'downloading') {
    sendJson(res, 202, { ok: true, status: updateStatus.status, percent: updateStatus.percent });
    return;
  }

  setUpdateStatus({ status: 'downloading', percent: 0, error: '' });
  sendJson(res, 202, { ok: true, status: 'downloading', percent: 0 });
  logUpdate('запуск загрузки обновления (downloadUpdate)');

  Promise.resolve()
    .then(() => autoUpdater.downloadUpdate())
    .catch((error) => {
      const message = error && error.message ? error.message : String(error);
      setUpdateStatus({ status: 'error', error: message });
      logUpdate(`downloadUpdate: ${message}`);
    });
}

/* ============================ Системные уведомления ============================ */

// Клик по тосту: поднимаем и фокусируем главное окно (или поднимаем «из трея»/сворачивания)
function focusMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.setAlwaysOnTop(true);
  mainWindow.focus();
  mainWindow.setAlwaysOnTop(false);
}

async function handleNotifyRequest(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message });
    return;
  }

  if (!Notification.isSupported()) {
    sendJson(res, 501, { ok: false, error: 'Системные уведомления недоступны' });
    return;
  }

  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim() : 'Водный баланс';
  const text = typeof body.body === 'string' ? body.body.trim() : '';

  try {
    const notification = new Notification({
      title,
      body: text,
      icon: path.join(__dirname, 'icon-512.png')
    });
    notification.on('click', () => focusMainWindow());
    notification.show();
  } catch (error) {
    console.warn('Не удалось показать системное уведомление:', error.message);
    sendJson(res, 500, { ok: false, error: error.message });
    return;
  }

  sendJson(res, 200, { ok: true });
}

function handleRequest(req, res) {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url || '/', `http://${HOST}:${serverPort}`);
  } catch (error) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  const pathname = parsedUrl.pathname;

  if (pathname === '/api/win-check') {
    handleWinCheckRequest(res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: error.message });
    });
    return;
  }

  if (pathname === '/api/win-download') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Только POST' });
      return;
    }
    handleWinDownloadRequest(res);
    return;
  }

  if (pathname === '/api/notify') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Только POST' });
      return;
    }
    handleNotifyRequest(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: error.message });
    });
    return;
  }

  if (pathname === '/api/win-update-status') {
    sendJson(res, 200, {
      status: updateStatus.status,
      percent: updateStatus.percent,
      error: updateStatus.error,
      version: updateStatus.version,
      releaseNotes: updateStatus.releaseNotes,
      currentVersion: pkg.version
    });
    return;
  }

  if (pathname === '/api/app-info') {
    sendJson(res, 200, {
      name: pkg.name,
      version: pkg.version,
      buildDate: pkg.buildDate,
      title: APP_TITLE,
      platform: process.platform,
      isElectron: true
    });
    return;
  }

  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed');
    return;
  }

  serveStatic(req, res, pathname);
}

let httpServer = null;

function startServer() {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handleRequest);

    server.on('error', (error) => {
      if (error.code !== 'EADDRINUSE') {
        reject(error);
        return;
      }
      // Порт занят — поднимаемся на свободном, приложение всё равно запустится
      const fallback = http.createServer(handleRequest);
      fallback.on('error', reject);
      fallback.listen(0, HOST, () => {
        httpServer = fallback;
        serverPort = fallback.address().port;
        console.warn(`Порт ${PORT} занят, используется ${serverPort}`);
        resolve(serverPort);
      });
    });

    server.listen(PORT, HOST, () => {
      httpServer = server;
      serverPort = PORT;
      resolve(serverPort);
    });
  });
}

function stopServer() {
  if (!httpServer) return;
  try {
    httpServer.close();
  } catch (error) {
    // сервер уже закрыт
  }
  httpServer = null;
}

/* ============================ Окно приложения ============================ */

function isInternalUrl(url) {
  try {
    const parsed = new URL(url);
    return parsed.hostname === HOST && String(parsed.port) === String(serverPort);
  } catch (error) {
    return false;
  }
}

function openExternalLink(url) {
  if (!/^https?:|^mailto:/i.test(String(url || ''))) return;
  shell.openExternal(url).catch((error) => {
    console.warn('Не удалось открыть ссылку:', error.message);
  });
}

function createWindow() {
  const state = getInitialWindowState();

  mainWindow = new BrowserWindow({
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: 360,
    minHeight: 480,
    title: APP_TITLE,
    backgroundColor: '#667eea',
    autoHideMenuBar: true,
    show: false,
    icon: path.join(ROOT_DIR, 'icon.ico'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  });

  Menu.setApplicationMenu(null);
  mainWindow.setMenuBarVisibility(false);

  if (state.isMaximized) mainWindow.maximize();

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.show();
  });

  // Заголовок всегда из package.json (страница не перебивает его своим <title>)
  mainWindow.on('page-title-updated', (event) => {
    event.preventDefault();
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.setTitle(APP_TITLE);
  });

  mainWindow.on('resize', scheduleSaveWindowState);
  mainWindow.on('move', scheduleSaveWindowState);
  mainWindow.on('maximize', scheduleSaveWindowState);
  mainWindow.on('unmaximize', scheduleSaveWindowState);
  mainWindow.on('close', () => saveWindowState());
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // target="_blank" / window.open() — во внешний браузер
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalLink(url);
    return { action: 'deny' };
  });

  // Переход по внешней ссылке внутри окна — тоже наружу
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (isInternalUrl(url)) return;
    event.preventDefault();
    openExternalLink(url);
  });

  mainWindow.loadURL(`http://${HOST}:${serverPort}/index.html`);
}

/* ============================ Жизненный цикл ============================ */

const gotSingleInstanceLock = app.requestSingleInstanceLock();

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createWindow();
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    app.setAppUserModelId(APP_USER_MODEL_ID);
    Menu.setApplicationMenu(null);

    trimUpdateLog();
    setupAutoUpdater();

    try {
      await startServer();
    } catch (error) {
      console.error('Не удалось запустить локальный сервер:', error.message);
    }

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  }).catch((error) => {
    console.error('Ошибка запуска приложения:', error);
  });

  app.on('before-quit', () => {
    if (saveStateTimer) {
      clearTimeout(saveStateTimer);
      saveStateTimer = null;
    }
    saveWindowState();
    stopServer();
  });

  app.on('window-all-closed', () => {
    stopServer();
    app.quit();
  });
}
