// ============================================================================
// gen-server-ico — generates a proper multi-size Windows .ico for the Avocado
// Stock Gateway tray app / NSIS installer from the app logo.
//
// We build a classic BMP-frame ICO (16..256px) with sharp, exactly like the
// client's scripts/gen-ico.cjs. NSIS/electron-builder rejects PNG-compressed
// ICOs, so a BMP-frame ICO is required and works reliably with any source PNG.
// ============================================================================
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sharp = require('sharp');

const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..');
const LOGO = path.join(ROOT, 'avocado-stock-server', 'logo.png');
const OUT = path.join(ROOT, 'avocado-stock-server', 'tray', 'assets', 'tray-icon.ico');

if (!fs.existsSync(LOGO)) {
  console.error(`[gen-server-ico] source logo not found: ${LOGO}`);
  process.exit(1);
}

const SIZES = [16, 24, 32, 48, 64, 128, 256];

function buildIco(frames) {
  const count = frames.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(count, 4);
  const dir = Buffer.alloc(16 * count);
  let off = 6 + 16 * count;
  for (let i = 0; i < count; i++) {
    const f = frames[i];
    const e = dir.slice(i * 16, i * 16 + 16);
    e.writeUInt8(f.w === 256 ? 0 : f.w, 0);
    e.writeUInt8(f.h === 256 ? 0 : f.h, 1);
    e.writeUInt8(0, 2); // palette count
    e.writeUInt8(0, 3); // reserved
    e.writeUInt16LE(1, 4); // planes
    e.writeUInt16LE(32, 6); // bpp
    e.writeUInt32LE(f.data.length, 8);
    e.writeUInt32LE(off, 12);
    off += f.data.length;
  }
  return Buffer.concat([header, dir, ...frames.map((f) => f.data)]);
}

async function frame(size) {
  const { data, info } = await sharp(LOGO)
    .resize(size, size, { fit: 'fill' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const w = info.width;
  const h = info.height;
  const bpp = 32;
  const rowSize = ((w * bpp + 31) >> 5) << 2;
  const xorSize = rowSize * h;
  const andStride = ((w + 31) >> 5) << 2;
  const andRows = Math.ceil(h / 8) * 8;
  const andSizeTotal = andStride * andRows;

  const bih = Buffer.alloc(40);
  bih.writeUInt32LE(40, 0);
  bih.writeInt32LE(w, 4);
  bih.writeInt32LE(h * 2, 8);
  bih.writeUInt16LE(1, 12);
  bih.writeUInt16LE(bpp, 14);
  bih.writeUInt32LE(0, 16);
  bih.writeUInt32LE(xorSize + andSizeTotal, 20);

  const xor = Buffer.alloc(xorSize);
  for (let y = 0; y < h; y++) {
    const srcRow = data.slice(y * w * 4, (y + 1) * w * 4);
    const dstRow = xor.slice((h - 1 - y) * rowSize, (h - y) * rowSize);
    for (let x = 0; x < w; x++) {
      const s = x * 4;
      const d = x * 4;
      dstRow[d] = srcRow[s + 2];
      dstRow[d + 1] = srcRow[s + 1];
      dstRow[d + 2] = srcRow[s];
      dstRow[d + 3] = srcRow[s + 3];
    }
  }

  const and = Buffer.alloc(andSizeTotal, 0xff);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const alpha = data[y * w * 4 + x * 4 + 3];
      if (alpha > 128) {
        const byteIndex = y * andStride + (x >> 3);
        and[byteIndex] &= ~(0x80 >> (x % 8));
      }
    }
  }

  return { w, h, data: Buffer.concat([bih, xor, and]) };
}

async function main() {
  const frames = [];
  for (const size of SIZES) frames.push(await frame(size));
  const ico = buildIco(frames);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, ico);
  console.log(`[gen-server-ico] wrote ${OUT} (${ico.length} bytes, ${SIZES.join(',')}px)`);
}

main().catch((err) => {
  console.error('[gen-server-ico] failed:', err?.message ?? err);
  process.exit(1);
});
