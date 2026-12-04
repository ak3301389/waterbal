'use strict';

/**
 * Сборка debug-APK для Android (Capacitor).
 *
 * Шаги:
 *   1) node scripts/sync-www.js        — чистая папка www/ только с мобильными ресурсами;
 *   2) npx cap copy android            — проброс www/ в android/app/src/main/assets/public;
 *   3) gradlew assembleDebug           — сборка APK (JAVA_HOME = JDK 21, ANDROID_HOME = SDK);
 *   4) копирование APK → dist/VodniyBalans.apk
 *
 * JDK 21 и Android SDK ищутся автоматически (D:\TEMP\jdk21*, D:\android-sdk, стандартные пути).
 *
 * Запуск: npm run build:apk
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const ANDROID_DIR = path.join(ROOT, 'android');
const OUT_APK = path.join(ROOT, 'dist', 'VodniyBalans.apk');

function log(message) {
  console.log(`[build:apk] ${message}`);
}

function isDir(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch (e) {
    return false;
  }
}

function safeReaddir(target) {
  try {
    return fs.readdirSync(target);
  } catch (e) {
    return [];
  }
}

function jdkMajorVersion(jdkDir) {
  const releaseFile = path.join(jdkDir, 'release');
  if (!fs.existsSync(releaseFile)) return 0;
  try {
    const content = fs.readFileSync(releaseFile, 'utf8');
    const match = /JAVA_VERSION="(\d+)/.exec(content);
    return match ? parseInt(match[1], 10) : 0;
  } catch (e) {
    return 0;
  }
}

function candidateJdkDirs() {
  const dirs = [];
  if (process.env.JAVA_HOME) dirs.push(process.env.JAVA_HOME);

  const parents = [
    'D:\\TEMP',
    'C:\\Program Files\\Java',
    'C:\\Program Files\\Eclipse Adoptium',
    'C:\\Program Files\\Microsoft',
    'C:\\Program Files\\AdoptOpenJDK',
    path.join(process.env.LOCALAPPDATA || '', 'Programs')
  ];

  for (const parent of parents) {
    if (!parent || !isDir(parent)) continue;
    for (const entry of safeReaddir(parent)) {
      const full = path.join(parent, entry);
      if (!isDir(full)) continue;
      if (!/jdk|java|temurin|zulu|jbr/i.test(entry)) continue;
      dirs.push(full);
      for (const inner of safeReaddir(full)) {
        const innerFull = path.join(full, inner);
        if (/jdk/i.test(inner) && isDir(innerFull)) dirs.push(innerFull);
      }
    }
  }

  return dirs;
}

function findJdk() {
  const withVersion = candidateJdkDirs()
    .map((dir) => ({ dir, major: jdkMajorVersion(dir) }))
    .filter((item) => item.major > 0);

  const jdk21 = withVersion.find((item) => item.major === 21);
  if (jdk21) return jdk21.dir;

  const fallback = withVersion
    .filter((item) => item.major >= 17)
    .sort((a, b) => b.major - a.major)[0];

  if (fallback) {
    log(`JDK 21 не найден, используем JDK ${fallback.major}: ${fallback.dir}`);
    return fallback.dir;
  }

  return '';
}

function findAndroidSdk() {
  const candidates = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    'D:\\android-sdk',
    path.join(process.env.LOCALAPPDATA || '', 'Android', 'Sdk'),
    'C:\\Android\\Sdk'
  ];

  for (const candidate of candidates) {
    if (!candidate || !isDir(candidate)) continue;
    if (isDir(path.join(candidate, 'platforms')) || isDir(path.join(candidate, 'build-tools'))) {
      return candidate;
    }
  }

  return '';
}

function run(command, args, options) {
  log(`$ ${command} ${args.join(' ')}`);
  const result = spawnSync(command, args, Object.assign({ stdio: 'inherit' }, options || {}));
  if (result.error) {
    throw new Error(`${command}: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`${command} завершился с кодом ${result.status}`);
  }
}

function findBuiltApk() {
  const direct = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk', 'debug', 'app-debug.apk');
  if (fs.existsSync(direct)) return direct;

  const apkRoot = path.join(ANDROID_DIR, 'app', 'build', 'outputs', 'apk');
  const stack = [apkRoot];
  while (stack.length) {
    const current = stack.pop();
    if (!isDir(current)) continue;
    for (const entry of safeReaddir(current)) {
      const full = path.join(current, entry);
      if (isDir(full)) stack.push(full);
      else if (/\.apk$/i.test(entry)) return full;
    }
  }
  return '';
}

function main() {
  const javaHome = findJdk();
  if (!javaHome) {
    console.error('[build:apk] JDK 21 не найден. Укажите JAVA_HOME и повторите.');
    process.exit(1);
  }

  const androidHome = findAndroidSdk();
  if (!androidHome) {
    console.error('[build:apk] Android SDK не найден. Укажите ANDROID_HOME и повторите.');
    process.exit(1);
  }

  log(`JAVA_HOME=${javaHome}`);
  log(`ANDROID_HOME=${androidHome}`);

  const env = Object.assign({}, process.env, {
    JAVA_HOME: javaHome,
    ANDROID_HOME: androidHome,
    ANDROID_SDK_ROOT: androidHome,
    PATH: `${path.join(javaHome, 'bin')}${path.delimiter}${process.env.PATH || ''}`
  });

  run(process.execPath, [path.join(ROOT, 'scripts', 'sync-www.js')], { cwd: ROOT, env });

  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  run(npx, ['cap', 'copy', 'android'], { cwd: ROOT, env, shell: process.platform === 'win32' });

  const gradlew = process.platform === 'win32' ? 'gradlew.bat' : './gradlew';

  fs.writeFileSync(
    path.join(ANDROID_DIR, 'local.properties'),
    `sdk.dir=${androidHome.replace(/\\/g, '\\\\')}\n`,
    'utf8'
  );

  run(gradlew, ['assembleDebug', '--no-daemon'], {
    cwd: ANDROID_DIR,
    env,
    shell: process.platform === 'win32'
  });

  const builtApk = findBuiltApk();
  if (!builtApk) {
    console.error('[build:apk] APK не найден после сборки.');
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(OUT_APK), { recursive: true });
  fs.copyFileSync(builtApk, OUT_APK);
  const sizeMb = (fs.statSync(OUT_APK).size / 1048576).toFixed(1);
  log(`готово: ${OUT_APK} (${sizeMb} МБ)`);
}

main();
