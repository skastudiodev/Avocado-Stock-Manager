// Build hook for the Electron client.
//
// 1. There are no local DB assets to copy (all data lives on the server:
//    Fastify + SQLite), so that part is intentionally a no-op.
// 2. The Windows installer icon (build/icon.ico) IS required by electron-builder
//    and is validated by its Go helper binary at package time. A malformed ICO
//    aborts CI with the cryptic
//    "image build/icon.ico shas unknown format" (ERR_ICON_UNKNOWN_FORMAT).
//    So we regenerate it from build/icon.png on every build and verify the
//    result, which keeps CI self-healing whenever the logo changes.
//
// Regeneration is best-effort (sharp is a dev-only dependency): when it is
// unavailable we fall back to the committed icon and only validate it.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { validateIco } = require('./check-icons.cjs');

const ROOT = path.resolve(import.meta.dirname, '..');
const PNG = path.join(ROOT, 'build', 'icon.png');
const ICO = path.join(ROOT, 'build', 'icon.ico');

if (fs.existsSync(PNG)) {
  try {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'gen-ico.cjs')], {
      cwd: ROOT,
      stdio: 'inherit',
    });
  } catch (err) {
    console.warn(
      `[copy-assets] could not regenerate build/icon.ico (${err?.message ?? err}); using the committed icon`,
    );
  }
}

const info = validateIco(ICO);
console.log(
  `[copy-assets] build/icon.ico ok (${info.bytes} bytes, ${info.frames} frames, up to ${info.maxSize}px)`,
);
console.log('[copy-assets] no other local assets required (server-backed build)');
