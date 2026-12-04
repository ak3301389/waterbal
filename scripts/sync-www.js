'use strict';

/**
 * Копирование веб-ресурсов в www/ для мобильной сборки (Capacitor → .apk).
 *
 * В www/ попадает ТОЛЬКО то, что нужно Android-приложению: index.html,
 * vendor/, иконки, звук и manifest.json. Всё остальное (main.js, dist/,
 * scripts/, node_modules/, sw.js, firebase.json) в apk не тянется.
 *
 * Запуск: node scripts/sync-www.js (или npm run build:apk)
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const WWW = path.join(ROOT, 'www');

// Файлы, копируемые в корень www/
const FILES = [
  'index.html',
  'icon-192.png',
  'icon-512.png',
  'sound.mp3',
  'manifest.json'
];

// Папки, копируемые целиком
const DIRS = [
  'vendor'
];

function rmrf(target) {
  fs.rmSync(target, { recursive: true, force: true });
}

function copyFile(name) {
  const from = path.join(ROOT, name);
  const to = path.join(WWW, name);
  if (!fs.existsSync(from)) {
    console.warn(`[sync-www] пропуск (не найдено): ${name}`);
    return false;
  }
  fs.copyFileSync(from, to);
  console.log(`[sync-www] файл: ${name}`);
  return true;
}

function copyDir(name) {
  const from = path.join(ROOT, name);
  const to = path.join(WWW, name);
  if (!fs.existsSync(from)) {
    console.warn(`[sync-www] пропуск (не найдено): ${name}/`);
    return false;
  }
  fs.cpSync(from, to, { recursive: true });
  console.log(`[sync-www] папка: ${name}/`);
  return true;
}

function main() {
  rmrf(WWW);
  fs.mkdirSync(WWW, { recursive: true });

  let copied = 0;
  for (const file of FILES) {
    if (copyFile(file)) copied += 1;
  }
  for (const dir of DIRS) {
    if (copyDir(dir)) copied += 1;
  }

  if (!fs.existsSync(path.join(WWW, 'index.html'))) {
    console.error('[sync-www] ОШИБКА: index.html отсутствует в www/');
    process.exit(1);
  }

  console.log(`[sync-www] готово: ${copied} элемент(ов) → ${WWW}`);
}

main();
