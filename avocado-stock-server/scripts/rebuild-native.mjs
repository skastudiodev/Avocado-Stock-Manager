// ============================================================================
// rebuild-native — make the staged production node_modules match the PINNED
// runtime's ABI, not the ABI of whatever Node ran the build.
//
// Why this is mandatory:
//   better-sqlite3 / bcrypt ship a single build/Release/*.node binary compiled
//   for ONE NODE_MODULE_VERSION. If the build machine runs Node 26 (ABI 147)
//   but the installer bundles Node 22 (ABI 127), the installed server dies at
//   startup with:
//     ERR_DLOPEN_FAILED: The module ... was compiled against a different
//     Node.js version using NODE_MODULE_VERSION 147. This version of Node.js
//     requires NODE_MODULE_VERSION 127.
//
// Fix strategy:
//   Both addons depend on `prebuild-install`, whose install script downloads a
//   prebuilt .node for an explicitly requested --runtime/--target. Running that
//   script *with the pinned node.exe* writes exactly the binary the bundled
//   runtime needs — no compiler toolchain required.
//   If no prebuild exists for that version, fall back to node-gyp.
//
// Tooling note: prebuild-install / node-gyp are build-time tools that live in
// the ROOT tree (they are transitive/dev deps). They are resolved from there
// and then run against the package folders inside api/node_modules.
// ============================================================================

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ROOT_NM = path.join(ROOT, 'node_modules');
const STAGE_NM = path.join(ROOT, 'api', 'node_modules');
const RUNTIME_NODE = path.join(ROOT, 'runtime', 'node.exe');

// Native addons that must match the bundled runtime's ABI.
const NATIVE_PACKAGES = ['better-sqlite3', 'bcrypt'];

/**
 * Run a tool and capture its output so failures are visible in the log instead
 * of silently exiting 0. Returns { ok, output }.
 */
function runTool(exe, args, cwd) {
  try {
    const out = execFileSync(exe, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { ok: true, output: out };
  } catch (err) {
    const out = `${err.stdout ?? ''}\n${err.stderr ?? ''}`;
    return { ok: false, output: out.trim() || err.message };
  }
}

/** Find the addon binary that `bindings`/node-loader will actually require. */
function findAddonBinary(pkgDir) {
  const candidates = [
    path.join(pkgDir, 'build', 'Release'),
    path.join(pkgDir, 'build'),
    path.join(pkgDir, 'compiled', '22.12.0', 'win32', 'x64'),
    path.join(pkgDir, 'lib', 'binding'),
  ];
  for (const dir of candidates) {
    if (!fs.existsSync(dir)) continue;
    try {
      const hit = fs.readdirSync(dir, { recursive: true, encoding: 'utf8' })
        .filter((f) => typeof f === 'string' && f.endsWith('.node'))[0];
      if (hit) return path.join(dir, hit);
    } catch { /* keep looking */ }
  }
  return null;
}

function fail(msg) {
  console.error('\n[rebuild-native] FAILED:', msg);
  process.exit(1);
}

if (!fs.existsSync(RUNTIME_NODE)) {
  fail(`pinned runtime not found at ${RUNTIME_NODE} — run scripts/stage-runtime.mjs first`);
}
if (!fs.existsSync(STAGE_NM)) {
  fail(`staged node_modules not found at ${STAGE_NM} — run scripts/stage-deps.mjs first`);
}

// ---------------------------------------------------------------------------
// What ABIs are in play?
// ---------------------------------------------------------------------------
const buildAbi = process.versions.modules;
let pinnedAbi = '';
try {
  pinnedAbi = execFileSync(RUNTIME_NODE, ['-p', 'process.versions.modules'], { encoding: 'utf8' }).trim();
} catch (err) {
  fail(`could not query the pinned runtime ABI: ${err.message}`);
}

const pinnedVersion = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'runtime', 'VERSION.json'), 'utf8'),
).nodeVersion.replace(/^v/, '');

console.log(`[rebuild-native] build ABI=${buildAbi}  pinned ABI=${pinnedAbi} (Node ${pinnedVersion})`);

if (buildAbi === pinnedAbi) {
  console.log('[rebuild-native] ABIs already match — staged binaries are correct, nothing to do.');
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Locate build tooling in the root tree.
// ---------------------------------------------------------------------------
/**
 * Find an executable script by its RELATIVE PATH (segments joined together).
 * Passing ['prebuild-install','bin.js'] must resolve to
 * node_modules/prebuild-install/bin.js — not to whichever segment exists first,
 * which would hand node.exe a directory and silently do nothing.
 */
function findTool(...segments) {
  const p = path.join(ROOT_NM, ...segments);
  return fs.existsSync(p) ? p : null;
}

const prebuildBin = findTool('prebuild-install', 'bin.js');
const gypBin = findTool('node-gyp', 'bin', 'node-gyp.js');

console.log(`[rebuild-native] prebuild-install: ${prebuildBin ?? 'NOT FOUND'}`);
console.log(`[rebuild-native] node-gyp:         ${gypBin ?? 'NOT FOUND'}`);

if (!prebuildBin && !gypBin) {
  fail(
    'neither prebuild-install nor node-gyp is available in node_modules. ' +
      'Run `npm install` first (prebuild-install comes with better-sqlite3; node-gyp is a devDependency).',
  );
}

// ---------------------------------------------------------------------------
// Rebuild each addon against the pinned runtime.
// ---------------------------------------------------------------------------
for (const pkg of NATIVE_PACKAGES) {
  const pkgDir = path.join(STAGE_NM, pkg);
  if (!fs.existsSync(pkgDir)) {
    console.warn(`[rebuild-native] ${pkg} is not staged — skipping`);
    continue;
  }

  console.log(`\n[rebuild-native] --- ${pkg} ---`);

  let rebuilt = false;

  if (prebuildBin) {
    // The staged copy carries the BUILD machine's binary (ABI 147). Delete it so
    // prebuild-install cannot short-circuit, and pass --force so it downloads
    // for the requested --target instead of trusting the local build.
    fs.rmSync(path.join(pkgDir, 'build'), { recursive: true, force: true });

    const r = runTool(RUNTIME_NODE, [
      prebuildBin,
      '--verbose',
      '--force',
      '--runtime=node',
      `--target=${pinnedVersion}`,
      '--platform=win32',
      '--arch=x64',
    ], pkgDir);

    console.log(r.output.split('\n').filter(Boolean).map((l) => `    ${l}`).join('\n'));

    // Trust the filesystem, not the exit code: prebuild-install can exit 0
    // without writing anything when it decides a build is already present.
    const binary = findAddonBinary(pkgDir);
    if (r.ok && binary) {
      console.log(`[rebuild-native] ${pkg}: binary present at ${path.relative(STAGE_NM, binary)}`);
      rebuilt = true;
    } else {
      console.warn(`[rebuild-native] ${pkg}: prebuild did not produce a binary — trying node-gyp`);
    }
  }

  if (!rebuilt) {
    if (!gypBin) {
      fail(
        `${pkg}: no prebuild for Node ${pinnedVersion} and node-gyp is missing. ` +
          'Install build tools (winget install -e --id Microsoft.VisualStudio.2022.BuildTools) ' +
          'or pin the runtime to a Node version that has prebuilds.',
      );
    }
    const g = runTool(RUNTIME_NODE, [gypBin, 'rebuild', '--release'], pkgDir);
    console.log(g.output.split('\n').filter(Boolean).slice(-25).map((l) => `    ${l}`).join('\n'));

    const binary = findAddonBinary(pkgDir);
    if (!g.ok || !binary) {
      fail(
        `${pkg}: could not produce a native binary for ABI ${pinnedAbi}. ` +
          'Install the VC++ build tools (winget install -e --id Microsoft.VisualStudio.2022.BuildTools ' +
          '--override "--add Microsoft.VisualStudio.Workload.VCTools --includeRecommended") ' +
          'or pin the bundled runtime to a Node version with published prebuilds.',
      );
    }
    console.log(`[rebuild-native] ${pkg}: built from source, binary at ${path.relative(STAGE_NM, binary)}`);
    rebuilt = true;
  }
}

// Every native package must end up with a binary before we probe.
for (const pkg of NATIVE_PACKAGES) {
  const pkgDir = path.join(STAGE_NM, pkg);
  if (!fs.existsSync(pkgDir)) continue;
  if (!findAddonBinary(pkgDir)) {
    fail(`${pkg}: finished with no .node binary in ${pkgDir} — the packaged server would crash on startup`);
  }
}

// ---------------------------------------------------------------------------
// Prove it: load both addons under the pinned runtime, from the staged tree.
// ---------------------------------------------------------------------------
// The probe MUST live inside the staged tree: Node resolves require() from the
// probe's own directory, so a probe in the repo root would load the root
// node_modules (wrong ABI) instead of the packaged ones.
const probe = path.join(STAGE_NM, '.abi-probe.cjs');
fs.writeFileSync(
  probe,
  [
    "const Database = require('better-sqlite3');",
    "const bcrypt = require('bcrypt');",
    "const db = new Database(':memory:');",
    "db.exec('CREATE TABLE t(x INTEGER); INSERT INTO t VALUES (1)');",
    "if (db.prepare('SELECT x FROM t').get().x !== 1) throw new Error('sqlite sanity check failed');",
    "bcrypt.hashSync('probe', 4);",
    "console.log('ABI-OK: better-sqlite3 + bcrypt load and run under the pinned runtime');",
  ].join('\n'),
  'utf8',
);
try {
  execFileSync(RUNTIME_NODE, [probe], { cwd: STAGE_NM, stdio: 'inherit' });
} catch (err) {
  fail(
    `native addons still do not load under the pinned runtime (ABI ${pinnedAbi}). ` +
      'The packaged installer would crash on startup — resolve before releasing.',
  );
} finally {
  fs.rmSync(probe, { force: true });
}

console.log('\n[rebuild-native] done — staged addons match the bundled runtime.');
