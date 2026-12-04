'use strict';

/**
 * Сборка валидного Windows-иконки icon.ico из icon-512.png / icon-192.png.
 * Ресайз и упаковка в BMP-формат ICO делаются вручную (pngjs), поэтому
 * заголовки размеров всегда совпадают с данными — NSIS не ругается на размер.
 *
 * Запуск: npm run make:icon
 */

const fs = require('fs');
const path = require('path');
const { PNG } = require('pngjs');

const ICON_SIZES = [16, 24, 32, 48, 64, 128, 256];
const MAX_SOURCE_SIZE = 256;

function readPng(filePath) {
  return PNG.sync.read(fs.readFileSync(filePath));
}

function resizeRgba(source, targetSize) {
  const { width: sourceWidth, height: sourceHeight, data: sourceData } = source;
  const out = Buffer.alloc(targetSize * targetSize * 4);
  const scaleX = sourceWidth / targetSize;
  const scaleY = sourceHeight / targetSize;

  for (let targetY = 0; targetY < targetSize; targetY++) {
    const startY = Math.floor(targetY * scaleY);
    const endY = Math.min(sourceHeight, Math.max(startY + 1, Math.ceil((targetY + 1) * scaleY)));

    for (let targetX = 0; targetX < targetSize; targetX++) {
      const startX = Math.floor(targetX * scaleX);
      const endX = Math.min(sourceWidth, Math.max(startX + 1, Math.ceil((targetX + 1) * scaleX)));

      let red = 0;
      let green = 0;
      let blue = 0;
      let alphaSum = 0; // сумма альф (0..255) для усреднения премультиплицированных каналов
      let pixels = 0;

      for (let y = startY; y < endY; y++) {
        for (let x = startX; x < endX; x++) {
          const index = (y * sourceWidth + x) * 4;
          const alpha = sourceData[index + 3] / 255;
          red += sourceData[index] * alpha;
          green += sourceData[index + 1] * alpha;
          blue += sourceData[index + 2] * alpha;
          alphaSum += sourceData[index + 3];
          pixels++;
        }
      }

      const outIndex = (targetY * targetSize + targetX) * 4;
      if (!pixels || alphaSum === 0) {
        continue; // остаётся полностью прозрачный пиксель
      }

      const alphaFactor = alphaSum / 255;
      out[outIndex] = Math.min(255, Math.round(red / alphaFactor));
      out[outIndex + 1] = Math.min(255, Math.round(green / alphaFactor));
      out[outIndex + 2] = Math.min(255, Math.round(blue / alphaFactor));
      out[outIndex + 3] = Math.min(255, Math.round(alphaSum / pixels));
    }
  }

  return out;
}

function buildBitmapEntry(rgba, size) {
  const headerSize = 40;
  const xorSize = size * size * 4;
  const maskRowSize = Math.ceil(size / 32) * 4;
  const andSize = maskRowSize * size;
  const bitmap = Buffer.alloc(headerSize + xorSize + andSize);

  // BITMAPINFOHEADER
  bitmap.writeUInt32LE(headerSize, 0);
  bitmap.writeInt32LE(size, 4);
  bitmap.writeInt32LE(size * 2, 8); // XOR + AND маски
  bitmap.writeUInt16LE(1, 12);
  bitmap.writeUInt16LE(32, 14);
  bitmap.writeUInt32LE(0, 16); // BI_RGB
  bitmap.writeUInt32LE(xorSize + andSize, 20);

  // Пиксели BGRA снизу вверх
  for (let y = 0; y < size; y++) {
    const sourceRow = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const sourceIndex = (sourceRow * size + x) * 4;
      const targetIndex = headerSize + (y * size + x) * 4;
      bitmap[targetIndex] = rgba[sourceIndex + 2]; // B
      bitmap[targetIndex + 1] = rgba[sourceIndex + 1]; // G
      bitmap[targetIndex + 2] = rgba[sourceIndex]; // R
      bitmap[targetIndex + 3] = rgba[sourceIndex + 3]; // A
    }
  }
  // AND-маска остаётся нулевой: прозрачность задаёт альфа-канал

  return bitmap;
}

function buildIco(entries) {
  const headerSize = 6;
  const directorySize = entries.length * 16;
  const header = Buffer.alloc(headerSize + directorySize);

  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(entries.length, 4);

  let offset = headerSize + directorySize;
  entries.forEach((entry, index) => {
    const dirOffset = headerSize + index * 16;
    header[dirOffset] = entry.size >= 256 ? 0 : entry.size;
    header[dirOffset + 1] = entry.size >= 256 ? 0 : entry.size;
    header[dirOffset + 2] = 0;
    header[dirOffset + 3] = 0;
    header.writeUInt16LE(1, dirOffset + 4); // planes
    header.writeUInt16LE(32, dirOffset + 6); // bpp
    header.writeUInt32LE(entry.bitmap.length, dirOffset + 8);
    header.writeUInt32LE(offset, dirOffset + 12);
    offset += entry.bitmap.length;
  });

  return Buffer.concat([header, ...entries.map((entry) => entry.bitmap)]);
}

function main() {
  const rootDir = path.join(__dirname, '..');
  const sourceCandidates = ['icon-512.png', 'icon-192.png']
    .map((name) => path.join(rootDir, name))
    .filter((filePath) => fs.existsSync(filePath));

  if (sourceCandidates.length === 0) {
    throw new Error('Не найдены исходные PNG-иконки (icon-512.png / icon-192.png)');
  }

  // Для 256×256 нужен источник не меньше 256×256 — берём самый крупный
  const source = sourceCandidates
    .map((filePath) => readPng(filePath))
    .sort((a, b) => b.width - a.width)[0];

  if (source.width < MAX_SOURCE_SIZE) {
    throw new Error(
      `Источник слишком мал: ${source.width}×${source.height}, нужно минимум ${MAX_SOURCE_SIZE}×${MAX_SOURCE_SIZE}`
    );
  }

  const entries = ICON_SIZES.map((size) => ({
    size,
    bitmap: buildBitmapEntry(resizeRgba(source, size), size)
  }));

  const icoBuffer = buildIco(entries);
  const outPath = path.join(rootDir, 'icon.ico');
  fs.writeFileSync(outPath, icoBuffer);

  console.log(`icon.ico создан: ${outPath} (${icoBuffer.length} байт)`);
  console.log(`Размеры: ${ICON_SIZES.join(', ')} (источник ${source.width}×${source.height})`);
}

try {
  main();
} catch (error) {
  console.error('Не удалось создать icon.ico:', error.message);
  process.exit(1);
}
