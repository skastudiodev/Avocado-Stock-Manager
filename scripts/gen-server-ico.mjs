// ============================================================================
// gen-server-ico — generates a proper multi-size Windows .ico for the Avocado
// Stock Gateway tray app / NSIS installer from the app logo.
//
// electron-builder requires the win.icon / nsis.installerIcon to be a 256x256
// (or multi-size) ICO — a small PNG is rejected at package time. This writes
// avocado-stock-server/tray/assets/tray-icon.ico with embedded 16..256px sizes
// so the icon looks crisp in the tray and the taskbar.
// ============================================================================
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const { imagesToIco } = require('png-to-ico');

const ROOT = path.resolve(fileURLToPath(import.meta.url), '..', '..');
const LOGO = path.join(ROOT, 'avocado-stock-server', 'logo.png');
const OUT = path.join(ROOT, 'avocado-stock-server', 'tray', 'assets', 'tray-icon.ico');

if (!fs.existsSync(LOGO)) {
  console.error(`[gen-server-ico] source logo not found: ${LOGO}`);
  process.exit(1);
}

const SIZES = [16, 24, 32, 48, 64, 128, 256];

async function main() {
  const pngs = [];
  for (const size of SIZES) {
    const buffer = await sharp(LOGO)
      .resize(size, size, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png()
      .toBuffer();
    pngs.push(buffer);
  }

  const ico = await imagesToIco(pngs);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, ico);
  console.log(`[gen-server-ico] wrote ${OUT} (${ico.length} bytes, ${SIZES.join(',')}px)`);
}

main().catch((err) => {
  console.error('[gen-server-ico] failed:', err?.message ?? err);
  process.exit(1);
});
