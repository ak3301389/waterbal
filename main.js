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
const os = require('os');
const path = require('path');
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

// Старый Service Worker (water-balance-v2) оставался в профиле и перехватывал
// /api/win-check, отдавая из кэша устаревший ответ. На запрос /sw.js отдаём
// скрипт-самоубийцу: он встаёт на место старого SW и немедленно снимает регистрацию.
const SELF_DESTRUCT_SW = [
  "self.addEventListener('install', () => self.skipWaiting());",
  "self.addEventListener('activate', () => self.registration.unregister());",
  ''
].join('\n');

function serveSelfDestructSw(req, res) {
  const body = Buffer.from(SELF_DESTRUCT_SW, 'utf8');
  res.writeHead(200, {
    'Content-Type': 'application/javascript; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  });
  if (req.method === 'HEAD') {
    res.end();
    return;
  }
  res.end(body);
}

/* ============================ Автообновление (GitHub API + NSIS) ============================ */

// Проверка версии и скачивание установщика идут напрямую через GitHub API —
// без electron-updater (он «молчит» на latest.yml и часто не видит свежие релизы).
const UPDATE_REPO = 'ak3301389/waterbal';
const LATEST_RELEASE_API = `https://api.github.com/repos/${UPDATE_REPO}/releases/latest`;
const RELEASES_LIST_API = `https://api.github.com/repos/${UPDATE_REPO}/releases`;
const UPDATE_HEADERS = {
  'User-Agent': 'Waterbal-Updater',
  Accept: 'application/vnd.github+json'
};
const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const HTTP_TIMEOUT = 30 * 1000;
const SETUP_FILE_NAME = 'Waterbal-Setup.exe';
const UPDATE_LOG_FILE = path.join(app.getPath('userData'), 'update.log');
const UPDATE_LOG_LIMIT = 512 * 1024;

let updateStatus = {
  status: 'idle', // idle | checking | available | not-available | downloading | downloaded | error
  percent: 0,
  error: '',
  version: '',
  releaseNotes: '',
  downloadUrl: ''
};
let pendingDownloadUrl = '';
let activeDownload = null;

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

/* ------------------------- HTTP-хелперы (только HTTPS) ------------------------- */

// GET с ручной обработкой редиректов GitHub (301/302/303/307/308 → objects.githubusercontent.com)
function httpsGet(url, options = {}, redirectsLeft = 6) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch (error) {
      reject(new Error(`Некорректный URL: ${url}`));
      return;
    }
    if (target.protocol !== 'https:') {
      reject(new Error(`Разрешён только HTTPS: ${url}`));
      return;
    }

    const request = https.get(url, { headers: options.headers || {} }, (response) => {
      const status = response.statusCode || 0;
      if (REDIRECT_CODES.has(status)) {
        const location = response.headers.location;
        response.resume();
        if (!location) {
          reject(new Error(`Редирект HTTP ${status} без заголовка Location`));
          return;
        }
        if (redirectsLeft <= 0) {
          reject(new Error('слишком много редиректов'));
          return;
        }
        const nextUrl = new URL(location, url).toString();
        logUpdate(`редирект ${status} → ${nextUrl}`);
        httpsGet(nextUrl, options, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      resolve(response);
    });

    request.on('error', (error) => reject(error));
    // setTimeout у http(s)-запроса — это таймаут БЕЗДЕЙСТВИЯ сокета
    request.setTimeout(options.timeout || HTTP_TIMEOUT, () => {
      request.destroy(new Error(`таймаут запроса ${url}`));
    });
  });
}

// JSON-ответ GitHub API: { status, json }
function httpsGetJson(url) {
  return httpsGet(url, { headers: UPDATE_HEADERS }).then((response) => new Promise((resolve, reject) => {
    const chunks = [];
    response.on('data', (chunk) => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = raw ? JSON.parse(raw) : null;
      } catch (error) {
        json = null;
      }
      resolve({ status: response.statusCode || 0, json, raw });
    });
  }));
}

/* ------------------------- Версии и ассеты релиза ------------------------- */

function versionParts(value) {
  return String(value || '')
    .replace(/^v/i, '')
    .trim()
    .split(/[.\-+]/)
    .map((part) => parseInt(part, 10) || 0);
}

// Числовое сравнение semver: 1.0.7 > 1.0.6 → 1
function compareVersions(a, b) {
  const left = versionParts(a);
  const right = versionParts(b);
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    const l = left[i] || 0;
    const r = right[i] || 0;
    if (l > r) return 1;
    if (l < r) return -1;
  }
  return 0;
}

// В релизе ищем именно Waterbal-Setup.exe, иначе — любой .exe
function pickSetupAsset(release) {
  const assets = Array.isArray(release && release.assets) ? release.assets : [];
  const exact = assets.find((asset) => /^Waterbal-Setup\.exe$/i.test(String((asset && asset.name) || '')));
  if (exact) return exact;
  return assets.find((asset) => /\.exe$/i.test(String((asset && asset.name) || ''))) || null;
}
/* ------------------------- Получение релиза с GitHub ------------------------- */

// /releases/latest, при неудаче — список последних релизов (первый не-draft, не-prerelease)
async function fetchLatestRelease() {
  const latestUrl = `${LATEST_RELEASE_API}?t=${Date.now()}`;
  logUpdate(`GET ${latestUrl}`);
  let response = null;
  try {
    response = await httpsGetJson(latestUrl);
  } catch (error) {
    logUpdate(`GET /releases/latest — ошибка сети: ${error.message}`);
  }

  if (response && response.status === 200 && response.json && response.json.tag_name) {
    logUpdate(`/releases/latest: tag ${response.json.tag_name}`);
    return response.json;
  }

  logUpdate(`/releases/latest недоступен (HTTP ${response ? response.status : '—'}) — резервный список релизов`);
  const listUrl = `${RELEASES_LIST_API}?per_page=5&t=${Date.now()}`;
  logUpdate(`GET ${listUrl}`);
  const listResponse = await httpsGetJson(listUrl);
  if (listResponse.status !== 200) {
    throw new Error(`GitHub API ${listResponse.status}`);
  }
  const list = Array.isArray(listResponse.json) ? listResponse.json : [];
  const release = list.find((item) => item && !item.draft && !item.prerelease) || null;
  if (!release) throw new Error('В списке релизов не найден подходящий релиз');
  logUpdate(`резервный список: tag ${release.tag_name}`);
  return release;
}

// Сравнение tag_name с текущей версией + поиск установщика в assets
async function checkUpdateViaGitHub() {
  setUpdateStatus({ status: 'checking', percent: 0, error: '' });
  logUpdate(`проверка обновлений: текущая версия ${pkg.version}`);

  const release = await fetchLatestRelease();
  const tagName = String((release && release.tag_name) || '');
  const version = tagName.replace(/^v/i, '').trim();
  if (!version) throw new Error('В релизе отсутствует tag_name');

  const asset = pickSetupAsset(release);
  const downloadUrl = asset ? String(asset.browser_download_url || '') : '';
  const releaseNotes = normalizeReleaseNotes(release.body);
  const newer = compareVersions(version, pkg.version) > 0;

  logUpdate(`релиз ${version} vs текущая ${pkg.version} → ${newer ? 'есть обновление' : 'обновлений нет'}`);
  logUpdate(`установщик: ${asset ? asset.name : 'не найден в assets'}`);

  if (newer && !downloadUrl) {
    throw new Error(`В релизе v${version} нет файла ${SETUP_FILE_NAME}`);
  }

  pendingDownloadUrl = downloadUrl;
  setUpdateStatus({
    status: newer ? 'available' : 'not-available',
    version,
    releaseNotes,
    downloadUrl,
    percent: 0,
    error: ''
  });

  return { updateAvailable: newer, version, releaseNotes, downloadUrl };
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

// Скачивание установщика: редиректы GitHub, прогресс в процентах, проверка файла
async function downloadSetupFile(url, destPath) {
  logUpdate(`скачивание установщика: ${url}`);
  const response = await httpsGet(url, {
    headers: { ...UPDATE_HEADERS, Accept: 'application/octet-stream' },
    timeout: 60 * 1000
  });

  const status = response.statusCode || 0;
  if (status !== 200) {
    response.resume();
    throw new Error(`Скачивание не удалось: HTTP ${status}`);
  }

  const total = Number(response.headers['content-length']) || 0;
  logUpdate(`ответ 200, размер: ${total ? `${(total / 1048576).toFixed(1)} МБ` : 'неизвестен'}`);

  await new Promise((resolve, reject) => {
    const file = fs.createWriteStream(destPath);
    let received = 0;
    let lastPercent = -1;

    response.on('data', (chunk) => {
      received += chunk.length;
      if (total > 0) {
        const percent = Math.min(99, Math.floor((received / total) * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          setUpdateStatus({ status: 'downloading', percent, error: '' });
        }
      }
    });
    response.on('error', (error) => {
      file.destroy();
      reject(error);
    });
    file.on('error', (error) => {
      response.destroy();
      reject(error);
    });
    file.on('finish', () => resolve());
    response.pipe(file);
  });

  const size = fs.statSync(destPath).size;
  if (!size) throw new Error('Скачанный файл пуст');

  // Установщик NSIS всегда начинается с сигнатуры «MZ»
  const header = Buffer.alloc(2);
  const fd = fs.openSync(destPath, 'r');
  try {
    fs.readSync(fd, header, 0, 2, 0);
  } finally {
    fs.closeSync(fd);
  }
  if (header.toString('ascii') !== 'MZ') {
    throw new Error('Скачанный файл не является установщиком Windows (.exe)');
  }

  logUpdate(`скачано ${(size / 1048576).toFixed(1)} МБ → ${destPath}`);
  return size;
}

// Тихая установка: /S + detached, затем app.quit() — installer.nsh сам остановит приложение
function runInstallerAndQuit(setupPath) {
  if (!fs.existsSync(setupPath)) {
    throw new Error(`Установщик не найден: ${setupPath}`);
  }

  logUpdate(`запуск установщика: "${setupPath}" /S`);
  const child = spawn(setupPath, ['/S'], { detached: true, stdio: 'ignore' });
  child.on('error', (error) => {
    logUpdate(`ошибка запуска установщика: ${error.message}`);
    setUpdateStatus({ status: 'error', error: error.message });
  });
  child.unref();
  logUpdate(`установщик запущен (pid ${child.pid || '—'}) — закрываем приложение`);

  setTimeout(() => {
    logUpdate('app.quit(): передаём управление установщику');
    try {
      app.quit();
    } catch (error) {
      logUpdate(`app.quit: ${error.message}`);
    }
  }, 400);
}

async function performDownloadAndInstall(downloadUrl) {
  const setupPath = path.join(os.tmpdir(), `Waterbal-Setup-${Date.now()}.exe`);
  logUpdate('=== скачивание и установка обновления ===');
  try {
    await downloadSetupFile(downloadUrl, setupPath);
  } catch (error) {
    try {
      fs.unlinkSync(setupPath);
    } catch (cleanupError) {
      // файла могло и не быть
    }
    throw error;
  }

  setUpdateStatus({ status: 'downloaded', percent: 100, error: '' });
  logUpdate('скачивание завершено — запускаем установщик');
  runInstallerAndQuit(setupPath);
}

async function handleWinCheckRequest(res) {
  try {
    const result = await checkUpdateViaGitHub();
    sendJson(res, 200, {
      ok: true,
      updateAvailable: !!result.updateAvailable,
      version: result.version,
      releaseNotes: result.releaseNotes,
      downloadUrl: result.downloadUrl,
      currentVersion: pkg.version
    });
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    setUpdateStatus({ status: 'error', error: message });
    logUpdate(`/api/win-check ошибка: ${message}`);
    // 502 — UI обязан показать ошибку, а не «установлена последняя версия»
    sendJson(res, 502, { ok: false, error: message, currentVersion: pkg.version });
  }
}

async function handleWinDownloadRequest(req, res) {
  let body = {};
  try {
    body = await readJsonBody(req);
  } catch (error) {
    body = {};
  }

  if (activeDownload) {
    sendJson(res, 202, { ok: true, status: updateStatus.status, percent: updateStatus.percent });
    return;
  }

  const requestedUrl = typeof body.downloadUrl === 'string' ? body.downloadUrl.trim() : '';
  const downloadUrl = requestedUrl || pendingDownloadUrl;
  if (!downloadUrl) {
    const message = 'Нет ссылки на установщик — выполните проверку обновлений';
    setUpdateStatus({ status: 'error', error: message });
    logUpdate(`/api/win-download: ${message}`);
    sendJson(res, 400, { ok: false, error: message });
    return;
  }

  setUpdateStatus({ status: 'downloading', percent: 0, error: '', downloadUrl });
  sendJson(res, 202, { ok: true, status: 'downloading', percent: 0, downloadUrl });
  logUpdate('/api/win-download: старт загрузки установщика');

  activeDownload = performDownloadAndInstall(downloadUrl)
    .catch((error) => {
      const message = error && error.message ? error.message : String(error);
      setUpdateStatus({ status: 'error', error: message });
      logUpdate(`/api/win-download ошибка: ${message}`);
    })
    .then(() => {
      activeDownload = null;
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
    handleWinDownloadRequest(req, res).catch((error) => {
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
    sendJson(res, 200, {
      status: updateStatus.status,
      percent: updateStatus.percent,
      error: updateStatus.error,
      version: updateStatus.version,
      releaseNotes: updateStatus.releaseNotes,
      downloadUrl: updateStatus.downloadUrl,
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

  // Вместо 404 — пустой самоудаляющийся SW, чтобы любой старый SW заменился и снялся
  if (pathname === '/sw.js') {
    serveSelfDestructSw(req, res);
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

async function createWindow() {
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

  // Прилипший старый SW (water-balance-v2) кэшировал /api/win-check. Сносим SW и
  // CacheStorage из профиля — localStorage с данными пользователя не затрагивается.
  try {
    await mainWindow.webContents.session.clearStorageData({
      storages: ['serviceworkers', 'cachestorage']
    });
  } catch (error) {
    console.warn('Не удалось очистить Service Worker/CacheStorage:', error.message);
  }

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
    logUpdate(`=== старт приложения v${pkg.version}: проверка через GitHub API ===`);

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
