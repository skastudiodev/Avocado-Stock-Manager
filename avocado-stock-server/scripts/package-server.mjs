// ============================================================================
// package-server — the full AvocadoStockServer-Setup.exe build pipeline.
//
// Run from avocado-stock-server/:  node scripts/package-server.mjs
//
// Steps:
//   1. npm ci (FULL tree — node-gyp/electron-builder are needed to BUILD; the
//      shipped dependency set is filtered later by stage-deps.mjs, so dev deps
//      never reach the installer)
//   2. Verify native addons load on this Node (approve/rebuild if npm's
//      install-script policy blocked their build — npm >= 11.8 only)
//   3. Compile the API        -> dist/  (+ schema.sql + VERSION)
//   4. Stage pinned runtime   -> runtime/node.exe (Node 22 LTS win-x64)
//   5. Stage prod deps + dist -> api/node_modules, api/dist, api/package.json
//   6. Rebuild native addons against the PINNED runtime's ABI (prebuild-install
//      with node-gyp fallback) — without this the installed server dies with
//      ERR_DLOPEN_FAILED whenever the build machine's Node differs.
//   7. Compile the tray app   -> tray/dist/ (+ copy preload.js, status.html —
//      tsc does not emit non-TS files)
//   8. electron-builder       -> release-server/AvocadoStockServer-<ver>-Setup.exe
// ============================================================================

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

function run(cmd, opts = {}) {
  console.log(`\n>>> ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd: ROOT, shell: true, ...opts });
}

function step(n, msg) {
  console.log(`\n=== [${n}/8] ${msg} ===`);
}

// ---------------------------------------------------------------- 1. install --
step(1, 'npm ci (full tree — build tools required)');
run('npm ci --no-audit --no-fund');

// ----------------------------------------------------------- 2. native check --
step(2, 'verify native addons load on the build Node');
const checkScript = path.join(ROOT, '.native-check.cjs');
fs.writeFileSync(
  checkScript,
  `try { require('better-sqlite3'); require('bcrypt'); console.log('native-ok'); } ` +
    `catch (e) { console.error('native load failed:', e.message); process.exit(1); }`,
  'utf8',
);
try {
  run(`node "${checkScript}"`);
} catch {
  // npm >= 11.8 blocks install scripts behind a policy gate; npm 10 never ran
  // them for a different reason. `install-scripts` only exists on newer npm,
  // so fall back to a plain rebuild when the subcommand is unknown.
  console.warn('[package-server] addons did not load — approving/rebuilding...');
  run('npm install-scripts approve better-sqlite3 bcrypt || npm rebuild better-sqlite3 bcrypt');
  run('npm rebuild better-sqlite3 bcrypt');
  run(`node "${checkScript}"`);
} finally {
  fs.rmSync(checkScript, { force: true });
}

// ------------------------------------------------------------------ 3. api ----
step(3, 'compile API -> dist/ (+schema.sql, VERSION)');
run('node scripts/build-api.mjs');

// --------------------------------------------------------------- 4. runtime ---
step(4, 'stage pinned Node runtime -> runtime/');
run('node scripts/stage-runtime.mjs');

// --------------------------------------------------------------- 5. staging ---
step(5, 'stage api/ (production dependency closure + dist)');
run('node scripts/stage-deps.mjs');

// -------------------------------------------------------------- 6. native -----
step(6, 'rebuild staged native addons against the pinned runtime ABI');
run('node scripts/rebuild-native.mjs');

// ---------------------------------------------------------------- 7. tray -----
step(7, 'compile tray app + copy renderer assets');
run('npx tsc -p tray/tsconfig.json');
for (const asset of ['preload.js', 'status.html']) {
  const from = path.join(ROOT, 'tray', 'src', asset);
  const to = path.join(ROOT, 'tray', 'dist', asset);
  if (!fs.existsSync(from)) {
    console.error(`[package-server] FATAL: missing tray asset ${from}`);
    process.exit(1);
  }
  fs.copyFileSync(from, to);
}
console.log('[package-server] tray assets copied: preload.js, status.html');

// The tray main process is CommonJS (uses __dirname/require), but the packaged
// app resolves the nearest package.json up to the root avocado-stock-server
// package.json, which is "type": "module". Ship a tray/dist/package.json marker
// so the packed tray/dist/*.js files are treated as CommonJS at runtime.
const trayDistPkg = path.join(ROOT, 'tray', 'dist', 'package.json');
fs.writeFileSync(trayDistPkg, JSON.stringify({ type: 'commonjs' }, null, 2) + '\n', 'utf8');
console.log('[package-server] tray/dist/package.json written (type: commonjs)');

// ------------------------------------------------------------- 8. packaging ---
step(8, 'electron-builder -> release-server/AvocadoStockServer-*-Setup.exe');
run('npx electron-builder --config electron-builder.server.json --win --x64');

console.log('\n[package-server] COMPLETE.');
console.log('[package-server] Output: avocado-stock-server/release-server/AvocadoStockServer-*-Setup.exe');
