// Generate a BMP-based multi-size Windows .ico from build/icon.png.
// NSIS (electron-builder) rejects PNG-compressed ICOs, so we build a
// classic BMP-frame ICO with standard sizes using sharp.
const sharp = require('sharp');
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'build', 'icon.png');
const OUT = path.join(__dirname, '..', 'build', 'icon.ico');
const SIZES = [256, 128, 64, 48, 32, 16];

const ENTRY_SIZE = 16;
const HEADER_SIZE = 6;

async function main() {
  const png = sharp(SRC).png();
  const meta = await png.metadata();

  const frames = [];
  for (const size of SIZES) {
    // RGBA buffer at the given size (24-bit color + 8-bit alpha -> 32bpp)
    const { data, info } = await sharp(SRC)
      .resize(size, size, { fit: 'fill' })
      .raw()
      .toBuffer({ resolveWithObject: true });

    const w = info.width;
    const h = info.height;
    const bpp = 32;            // BGRA
    const rowSize = ((w * bpp + 31) >> 5) << 2; // padded row bytes
    const xorSize = rowSize * h;
    const andSize = ((w + 31) >> 5) << 2;        // 1-bit mask rows padded
    const andRows = Math.ceil(h / 8) * 8;        // mask height multiple of 8
    const andStride = ((w + 31) >> 5) << 2;
    const andSizeTotal = andStride * andRows;

    // Build BITMAPINFOHEADER (40) + XOR (BGRA bottom-up) + AND mask
    const bih = Buffer.alloc(40);
    bih.writeUInt32LE(40, 0);          // biSize
    bih.writeInt32LE(w, 4);            // biWidth
    bih.writeInt32LE(h * 2, 8);        // biHeight (XOR+AND combined)
    bih.writeUInt16LE(1, 12);          // biPlanes
    bih.writeUInt16LE(bpp, 14);        // biBitCount
    bih.writeUInt32LE(0, 16);          // biCompression
    bih.writeUInt32LE(xorSize + andSizeTotal, 20); // biSizeImage

    // XOR: BGRA bottom-up
    const xor = Buffer.alloc(xorSize);
    for (let y = 0; y < h; y++) {
      const srcRow = data.slice(y * w * 4, (y + 1) * w * 4);
      const dstRow = xor.slice((h - 1 - y) * rowSize, (h - y) * rowSize);
      for (let x = 0; x < w; x++) {
        const s = x * 4;
        const d = x * 4;
        dstRow[d] = srcRow[s + 2];      // B
        dstRow[d + 1] = srcRow[s + 1];  // G
        dstRow[d + 2] = srcRow[s];      // R
        dstRow[d + 3] = srcRow[s + 3];  // A
      }
    }

    // AND mask: 1 = transparent, MSB first, rows padded to 32-bit, height to 8
    const and = Buffer.alloc(andSizeTotal, 0xff);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const alpha = data[y * w * 4 + x * 4 + 3];
        if (alpha > 128) {
          const bit = x % 8;
          const byteIndex = y * andStride + (x >> 3);
          and[byteIndex] &= ~(0x80 >> bit);
        }
      }
    }

    frames.push({ w, h, data: Buffer.concat([bih, xor, and]) });
  }

  // Assemble ICO: header + directory entries + frame data
  // ICONDIR.Reserved MUST be 0 (ICONDIR.Type = 1 for icons). electron-builder's
  // app-builder Go binary validates it and bails out with
  // "image <file> shas unknown format" (ERR_ICON_UNKNOWN_FORMAT) otherwise.
  const count = frames.length;
  let offset = HEADER_SIZE + count * ENTRY_SIZE;
  const ico = Buffer.alloc(HEADER_SIZE);
  ico.writeUInt16LE(0, 0);   // reserved (must be zero)
  ico.writeUInt16LE(1, 2);   // type icon
  ico.writeUInt16LE(count, 4);

  const entries = frames.map((f) => {
    const entry = Buffer.alloc(ENTRY_SIZE);
    entry[0] = f.w >= 256 ? 0 : f.w;   // width
    entry[1] = f.h >= 256 ? 0 : f.h;   // height
    entry[2] = 0;                      // colors
    entry[3] = 0;                      // reserved
    entry.writeUInt16LE(1, 4);         // planes
    entry.writeUInt16LE(32, 6);        // bit count
    entry.writeUInt32LE(f.data.length, 8); // bytes in resource
    entry.writeUInt32LE(offset, 12);   // offset
    offset += f.data.length;
    return entry;
  });
  const dataBlocks = frames.map((f) => f.data);
  const out = Buffer.concat([ico, ...entries, ...dataBlocks]);
  fs.writeFileSync(OUT, out);

  // Fail loudly here instead of deep inside electron-builder's packaging step,
  // where the same problem surfaces as the cryptic
  // "image <...> shas unknown format" (ERR_ICON_UNKNOWN_FORMAT).
  if (out.readUInt16LE(0) !== 0 || out.readUInt16LE(2) !== 1) {
    console.error('generated ICO has an invalid ICONDIR header');
    process.exit(1);
  }
  const maxFrame = Math.max(...SIZES);
  if (maxFrame < 256) {
    console.error('generated ICO has no 256x256 frame; electron-builder requires one');
    process.exit(1);
  }
  console.log('BMP ICO written:', OUT, fs.statSync(OUT).size, 'bytes, sizes:', SIZES.join(','));
}

main().catch((e) => { console.error(e); process.exit(1); });
