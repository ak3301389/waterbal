'use strict';

/**
 * Единый скрипт выпуска релиза: версия → сборка APK и установщика → git → GitHub Releases.
 *
 * Шаги:
 *   1) проверка `gh auth status`;
 *   2) patch-версия в package.json (+1) и дата сборки DD.MM.YYYY в buildDate
 *      (флаг --current оставляет текущую версию — для первого релиза);
 *   3) APP_VERSION / APP_BUILD_DATE и строка версии в Настройках в index.html;
 *   4) versionCode (+1) и versionName в android/app/build.gradle;
 *   5) npm run build:apk                        → dist/Waterbal.apk;
 *   6) npx electron-builder --win --publish never
 *      (во временную папку: запущенное приложение не блокирует dist/)
 *      → dist/Waterbal-Setup.exe + dist/latest.yml (их читает electron-updater);
 *   7) git add -A, git commit -m "Release vX.Y.Z", git push;
 *   8) gh release create vX.Y.Z с тремя ассетами:
 *      Waterbal-Setup.exe, latest.yml (автообновление Windows) и Waterbal.apk.
 *
 * Запуск:
 *   npm run release -- "Улучшен интерфейс"
 *   npm run release -- --current "Первый релиз для Windows и Android"
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const PKG_FILE = path.join(ROOT, 'package.json');
const INDEX_FILE = path.join(ROOT, 'index.html');
const GRADLE_FILE = path.join(ROOT, 'android', 'app', 'build.gradle');
const DIST_DIR = path.join(ROOT, 'dist');
const EXE_NAME = 'Waterbal-Setup.exe';
const YML_NAME = 'latest.yml';
const APK_NAME = 'Waterbal.apk';
const EXE_PATH = path.join(DIST_DIR, EXE_NAME);
const YML_PATH = path.join(DIST_DIR, YML_NAME);
const APK_PATH = path.join(DIST_DIR, APK_NAME);
const GITHUB_REPO = 'ak3301389/waterbal';
const DEFAULT_NOTES = 'Обновление приложения';

const args = process.argv.slice(2);
const keepCurrentVersion = args.includes('--current');
const notes = args.filter((arg) => !arg.startsWith('--')).join(' ').trim() || DEFAULT_NOTES;

function log(message) {
  console.log(`[release] ${message}`);
}

function fail(message) {
  console.error(`[release] ОШИБКА: ${message}`);
  process.exit(1);
}

function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

function writeText(file, text) {
  fs.writeFileSync(file, text, 'utf8');
}

function sizeMb(file) {
  return (fs.statSync(file).size / 1048576).toFixed(1);
}

/** DD.MM.YYYY */
function formatDate(date = new Date()) {
  const day = String(date.getDate()).padStart(2, '0');
  const month = String(date.getMonth() + 1).padStart(2, '0');
  return `${day}.${month}.${date.getFullYear()}`;
}

function bumpPatch(version) {
  const parts = String(version).trim().split('.');
  if (parts.length !== 3 || parts.some((part) => !/^\d+$/.test(part))) {
    fail(`некорректная версия в package.json: "${version}"`);
  }
  const nums = parts.map((part) => parseInt(part, 10));
  nums[2] += 1;
  return nums.join('.');
}


function quoteForShell(arg) {
  const value = String(arg);
  if (!/[\s"&|<>^]/.test(value)) return value;
  return `"${value.replace(/"/g, '""')}"`;
}

function run(command, commandArgs, options) {
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(command);
  const finalArgs = isWinBatch ? commandArgs.map(quoteForShell) : commandArgs;
  log(`$ ${command} ${commandArgs.join(' ')}`);
  const result = spawnSync(command, finalArgs, Object.assign({
    cwd: ROOT,
    stdio: 'inherit',
    shell: isWinBatch
  }, options || {}));
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (result.status !== 0) fail(`${command} завершился с кодом ${result.status}`);
  return result;
}

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const npxCmd = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function replaceRequired(text, regex, replacement, label) {
  if (!regex.test(text)) fail(`не найден шаблон: ${label}`);
  return text.replace(regex, replacement);
}

function checkGhAuth() {
  log('проверка авторизации GitHub CLI…');
  const result = spawnSync('gh', ['auth', 'status'], { cwd: ROOT, stdio: 'pipe', encoding: 'utf8' });
  if (result.error) fail(`gh не найден: ${result.error.message}`);
  if (result.status !== 0) {
    fail(`gh не авторизован. Выполните "gh auth login".\n${result.stdout || ''}${result.stderr || ''}`);
  }
  log('gh авторизован');
}

function updatePackageJson() {
  const pkg = JSON.parse(readText(PKG_FILE));
  const version = keepCurrentVersion ? String(pkg.version).trim() : bumpPatch(pkg.version);
  const buildDate = formatDate();
  pkg.version = version;
  pkg.buildDate = buildDate;
  writeText(PKG_FILE, `${JSON.stringify(pkg, null, 2)}\n`);
  log(`версия: ${version}, дата сборки: ${buildDate}`);
  return { version, buildDate };
}

function updateIndexHtml(version, buildDate) {
  let html = readText(INDEX_FILE);
  html = replaceRequired(html, /const APP_VERSION = '[^']*';/, `const APP_VERSION = '${version}';`, 'APP_VERSION');
  html = replaceRequired(html, /const APP_BUILD_DATE = '[^']*';/, `const APP_BUILD_DATE = '${buildDate}';`, 'APP_BUILD_DATE');
  html = replaceRequired(
    html,
    /(<div class="app-version-line" id="appVersionLine">)[^<]*(<\/div>)/,
    `$1Версия v${version} (${buildDate})$2`,
    'строка версии в Настройках'
  );
  writeText(INDEX_FILE, html);
  log(`index.html: v${version} (${buildDate})`);
}

function updateGradle(version) {
  let gradle = readText(GRADLE_FILE);
  const match = /versionCode\s+(\d+)/.exec(gradle);
  if (!match) fail('versionCode не найден в android/app/build.gradle');
  const nextCode = parseInt(match[1], 10) + 1;
  gradle = gradle.replace(/versionCode\s+\d+/, `versionCode ${nextCode}`);
  gradle = replaceRequired(gradle, /versionName\s+"[^"]*"/, `versionName "${version}"`, 'versionName');
  writeText(GRADLE_FILE, gradle);
  log(`android: versionCode ${nextCode}, versionName "${version}"`);
}

function buildApk() {
  log('сборка Android APK…');
  run(npmCmd, ['run', 'build:apk']);
  if (!fs.existsSync(APK_PATH)) fail(`APK не найден после сборки: ${APK_PATH}`);
  log(`APK готов: ${APK_PATH} (${sizeMb(APK_PATH)} МБ)`);
}

function buildExe() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vodniy-balans-build-'));
  log(`сборка установщика Windows во временную папку ${tmpDir}`);
  try {
    // --publish never: latest.yml не должен улетать в GitHub до коммита и тега
    run(npxCmd, ['electron-builder', '--win', '--publish', 'never',
      `--config.directories.output=${tmpDir}`]);

    const builtExe = path.join(tmpDir, EXE_NAME);
    const builtYml = path.join(tmpDir, YML_NAME);
    if (!fs.existsSync(builtExe)) fail(`установщик не найден после сборки: ${builtExe}`);
    if (!fs.existsSync(builtYml)) {
      fail(`latest.yml не найден после сборки: ${builtYml} (проверьте build.publish в package.json)`);
    }

    fs.mkdirSync(DIST_DIR, { recursive: true });
    try {
      fs.copyFileSync(builtExe, EXE_PATH);
      fs.copyFileSync(builtYml, YML_PATH);
    } catch (e) {
      if (e && (e.code === 'EBUSY' || e.code === 'EPERM')) {
        fail(`файл ${EXE_PATH} занят. Закройте запущенное приложение и повторите.`);
      }
      throw e;
    }
    log(`установщик готов: ${EXE_PATH} (${sizeMb(EXE_PATH)} МБ)`);
    log(`манифест автообновления готов: ${YML_PATH}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function commitAndPush(version) {
  log('коммит и push…');
  run('git', ['add', '-A']);
  const staged = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: ROOT });
  if (staged.status === 0) {
    log('изменений нет — коммит пропущен');
  } else {
    run('git', ['commit', '-m', `Release v${version}`]);
  }
  run('git', ['push']);
}

function publishRelease(version, releaseNotes) {
  const tag = `v${version}`;
  const title = `Водный баланс v${version}`;
  // Три ассета: установщик, манифест автообновления Windows и APK для Android
  const assets = [EXE_PATH, YML_PATH, APK_PATH];
  const existing = spawnSync('gh', ['release', 'view', tag, '--repo', GITHUB_REPO], { cwd: ROOT, stdio: 'ignore' });

  if (existing.status === 0) {
    log(`релиз ${tag} уже существует — обновляем файлы и описание`);
    run('gh', ['release', 'upload', tag, ...assets, '--clobber', '--repo', GITHUB_REPO]);
    run('gh', ['release', 'edit', tag, '--title', title, '--notes', releaseNotes, '--repo', GITHUB_REPO]);
  } else {
    run('gh', ['release', 'create', tag, ...assets,
      '--title', title,
      '--notes', releaseNotes,
      '--repo', GITHUB_REPO]);
  }
  log(`релиз опубликован: https://github.com/${GITHUB_REPO}/releases/tag/${tag}`);
}

function main() {
  log(`репозиторий: ${GITHUB_REPO}`);
  log(`описание релиза: ${notes}`);
  if (args.length === 0) log('аргумент описания не указан — используется значение по умолчанию');

  checkGhAuth();

  const { version, buildDate } = updatePackageJson();
  updateIndexHtml(version, buildDate);
  updateGradle(version);

  buildApk();
  buildExe();
  commitAndPush(version);
  publishRelease(version, notes);

  log(`готово: v${version} (${buildDate})`);
}

main();

