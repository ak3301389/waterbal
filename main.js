'use strict';

/**
 * Electron-обёртка «Водный баланс» (Waterbal).
 * Статика раздаётся локальным HTTP-сервером 127.0.0.1:45822,
 * плюс API для автообновления Windows-установщика.
 */

const { app, BrowserWindow, Menu, Notification, shell, screen } = require('electron');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');

const pkg = require('./package.json');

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

/* ============================ Автообновление .exe ============================ */

let updateState = {
  status: 'idle', // idle | downloading | done | error
  received: 0,
  total: 0,
  percent: 0,
  file: '',
  error: '',
  startedAt: 0,
  finishedAt: 0
};

function setUpdateState(patch) {
  updateState = { ...updateState, ...patch, updatedAt: Date.now() };
}

function failDownload(message) {
  setUpdateState({ status: 'error', error: String(message || 'Неизвестная ошибка'), finishedAt: Date.now() });
  console.error('Ошибка обновления:', message);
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

function launchInstaller(filePath) {
  try {
    const child = spawn(filePath, [], { detached: true, stdio: 'ignore' });
    child.on('error', (error) => {
      failDownload(`Не удалось запустить установщик: ${error.message}`);
    });
    child.unref();
  } catch (error) {
    failDownload(`Не удалось запустить установщик: ${error.message}`);
    return;
  }
  setTimeout(() => app.quit(), 500);
}

function finishDownload(filePath, received, total) {
  let sizeOnDisk = 0;
  try {
    sizeOnDisk = fs.statSync(filePath).size;
  } catch (error) {
    failDownload(`Файл не найден после загрузки: ${error.message}`);
    return;
  }
  if (sizeOnDisk <= 0 || (total > 0 && sizeOnDisk !== total)) {
    failDownload(`Файл скачан не полностью (${sizeOnDisk} из ${total || '?'} байт)`);
    return;
  }
  setUpdateState({
    status: 'done',
    received: sizeOnDisk,
    total: sizeOnDisk,
    percent: 100,
    file: filePath,
    finishedAt: Date.now()
  });
  launchInstaller(filePath);
}

function requestDownload(url, destPath, redirectsLeft = 5) {
  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (error) {
    failDownload('Некорректная ссылка на установщик');
    return;
  }

  const client = parsedUrl.protocol === 'http:' ? http : https;
  const request = client.get(
    url,
    {
      headers: {
        'User-Agent': `Waterbal/${pkg.version}`,
        Accept: 'application/octet-stream'
      }
    },
    (response) => {
      const statusCode = response.statusCode || 0;

      if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
        response.resume();
        if (redirectsLeft <= 0) {
          failDownload('Слишком много перенаправлений при скачивании');
          return;
        }
        const nextUrl = new URL(response.headers.location, url).toString();
        requestDownload(nextUrl, destPath, redirectsLeft - 1);
        return;
      }

      if (statusCode !== 200) {
        response.resume();
        failDownload(`Сервер вернул код ${statusCode}`);
        return;
      }

      const total = Number(response.headers['content-length']) || 0;
      setUpdateState({ total, percent: 0, received: 0 });

      const fileStream = fs.createWriteStream(destPath);
      let received = 0;
      let lastEmit = 0;

      response.on('data', (chunk) => {
        received += chunk.length;
        const now = Date.now();
        if (now - lastEmit >= 150 || (total > 0 && received >= total)) {
          lastEmit = now;
          setUpdateState({
            received,
            percent: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0
          });
        }
      });

      response.on('error', (error) => {
        fileStream.destroy();
        failDownload(`Ошибка сети: ${error.message}`);
      });

      fileStream.on('error', (error) => {
        failDownload(`Ошибка записи файла: ${error.message}`);
      });

      fileStream.on('finish', () => {
        fileStream.close(() => finishDownload(destPath, received, total));
      });

      response.pipe(fileStream);
    }
  );

  request.on('error', (error) => failDownload(`Ошибка сети: ${error.message}`));
  request.setTimeout(60000, () => request.destroy(new Error('таймаут соединения')));
}

function startDownload(url, destPath) {
  setUpdateState({
    status: 'downloading',
    received: 0,
    total: 0,
    percent: 0,
    file: destPath,
    error: '',
    startedAt: Date.now(),
    finishedAt: 0
  });
  requestDownload(url, destPath);
}

async function handleWinUpdateRequest(req, res) {
  let body;
  try {
    body = await readJsonBody(req);
  } catch (error) {
    sendJson(res, 400, { ok: false, error: error.message });
    return;
  }

  const targetUrl = typeof body.url === 'string' ? body.url.trim() : '';
  let parsedUrl = null;
  try {
    parsedUrl = new URL(targetUrl);
  } catch (error) {
    parsedUrl = null;
  }

  if (!parsedUrl || !/^https?:$/.test(parsedUrl.protocol) || !/\.exe$/i.test(parsedUrl.pathname)) {
    sendJson(res, 400, { ok: false, error: 'Ожидается прямая ссылка на файл .exe' });
    return;
  }

  if (updateState.status === 'downloading') {
    sendJson(res, 409, { ok: false, error: 'Загрузка обновления уже идёт', status: updateState });
    return;
  }

  const rawName = path.basename(parsedUrl.pathname).replace(/[^\w.\-]+/g, '_') || 'Waterbal.exe';
  const destPath = path.join(os.tmpdir(), `Waterbal-update-${Date.now()}-${rawName}`);

  sendJson(res, 202, { ok: true, status: updateState, file: destPath });
  startDownload(targetUrl, destPath);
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

  if (pathname === '/api/win-update') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'Только POST' });
      return;
    }
    handleWinUpdateRequest(req, res).catch((error) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: error.message });
    });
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
    sendJson(res, 200, updateState);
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
        serverPort = fallback.address().port;
        console.warn(`Порт ${PORT} занят, используется ${serverPort}`);
        resolve(serverPort);
      });
    });

    server.listen(PORT, HOST, () => {
      serverPort = PORT;
      resolve(serverPort);
    });
  });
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
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
