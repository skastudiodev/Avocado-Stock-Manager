// Validate a Windows .ico the same way electron-builder's Go helper does, so a
// bad icon fails here with a readable message instead of aborting packaging
// with "image <file> shas unknown format" (ERR_ICON_UNKNOWN_FORMAT).
//
// Usage: node scripts/check-icons.cjs [file ...]
// With no arguments it checks every installer icon used by the CI workflow.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

const DEFAULT_ICONS = [
  'build/icon.ico',
  'avocado-stock-server/tray/assets/tray-icon.ico',
];

function validateIco(file) {
  if (!fs.existsSync(file)) {
    throw new Error(`missing icon: ${file}`);
  }

  const b = fs.readFileSync(file);
  if (b.length < 22) {
    throw new Error(`${file} is too small to be an ICO (${b.length} bytes)`);
  }

  const reserved = b.readUInt16LE(0);
  const type = b.readUInt16LE(2);
  const count = b.readUInt16LE(4);

  // ICONDIR.Reserved must be 0 and ICONDIR.Type must be 1 (icon).
  if (reserved !== 0 || type !== 1 || count < 1) {
    throw new Error(
      `${file} is not a valid ICO (ICONDIR reserved=${reserved} type=${type} count=${count}; expected 0/1/>=1)`,
    );
  }

  const directoryEnd = 6 + count * 16;
  if (directoryEnd > b.length) {
    throw new Error(`${file} directory (${count} entries) runs past the end of the file`);
  }

  let maxSize = 0;
  for (let i = 0; i < count; i++) {
    const entry = 6 + i * 16;
    // 0 means 256 in the ICONDIR width/height bytes.
    const w = b[entry] === 0 ? 256 : b[entry];
    const h = b[entry + 1] === 0 ? 256 : b[entry + 1];
    const bytes = b.readUInt32LE(entry + 8);
    const offset = b.readUInt32LE(entry + 12);

    if (offset < directoryEnd || offset + bytes > b.length) {
      throw new Error(
        `${file} frame ${i} (${w}x${h}) has an out-of-range data offset ${offset}+${bytes} (file is ${b.length} bytes)`,
      );
    }

    const biSize = b.readUInt32LE(offset);
    const isPng = b[offset] === 0x89 && b[offset + 1] === 0x50;
    if (!isPng && biSize !== 40) {
      throw new Error(`${file} frame ${i} (${w}x${h}) is neither a BITMAPINFOHEADER (biSize=${biSize}) nor a PNG`);
    }

    maxSize = Math.max(maxSize, w, h);
  }

  // electron-builder wants a 256x256 frame for the app/installer icon.
  if (maxSize < 256) {
    throw new Error(`${file} has no 256x256 frame (largest is ${maxSize}px)`);
  }

  return { frames: count, maxSize, bytes: b.length };
}

if (require.main === module) {
  const files = process.argv.slice(2);
  const targets = files.length > 0 ? files : DEFAULT_ICONS.map((f) => path.join(ROOT, f));

  let failed = false;
  for (const file of targets) {
    try {
      const info = validateIco(file);
      console.log(`[check-icons] ok: ${file} (${info.bytes} bytes, ${info.frames} frames, up to ${info.maxSize}px)`);
    } catch (err) {
      failed = true;
      console.error(`[check-icons] FAIL: ${err.message}`);
    }
  }
  process.exit(failed ? 1 : 0);
}

module.exports = { validateIco, DEFAULT_ICONS };
