// ============================================================================
// stage-deps — build api/node_modules: the complete PRODUCTION dependency
// subtree that ships inside AvocadoStockServer-Setup.exe.
//
// Getting this right matters more than it looks:
//
//   * Copying only the names listed in package.json produces a tree that
//     throws at require time. better-sqlite3 needs `bindings`, fastify needs
//     avvio / find-my-way / pino / toad-cache, jsonwebtoken needs jws / jwa.
//     npm normally hoists those into the root node_modules, so a hand-picked
//     copy silently loses them.
//   * Copying the whole root node_modules after a normal `npm install` ships
//     electron, electron-builder, typescript and tsx into the installer —
//     hundreds of MB of dead weight on an office PC.
//
// So this walks package-lock.json from the root's *production* dependencies and
// copies exactly the reachable closure, preserving npm's nested layout.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const ROOT_NM = path.join(ROOT, 'node_modules');
const API_DIR = path.join(ROOT, 'api');
const STAGE_NM = path.join(API_DIR, 'node_modules');
const LOCK = path.join(ROOT, 'package-lock.json');
const existsSync = fs.existsSync;
const cpSync = fs.cpSync;
const rmSync = fs.rmSync;

function fail(msg) {
  console.error('[stage:deps] FAILED:', msg);
  process.exit(1);
}

if (!fs.existsSync(LOCK)) fail('package-lock.json not found — run npm install first');
if (!fs.existsSync(ROOT_NM)) fail('node_modules not found — run npm ci --omit=dev first');

const lock = JSON.parse(fs.readFileSync(LOCK, 'utf8'));
const packages = lock.packages;
if (!packages || !packages['']) {
  fail('package-lock.json has no root "packages" entry (lockfileVersion 3 required) — regenerate with a modern npm');
}

const rootPkg = packages[''];

// ---------------------------------------------------------------------------
// Walk the production dependency closure.
// ---------------------------------------------------------------------------
/** lock key for a dependency of `parentKey` */
function resolveKey(parentKey, depName) {
  // npm nests a dep at <parent>/node_modules/<dep>; hoisted deps sit at top level.
  const nested = `${parentKey === '' ? 'node_modules' : parentKey}/node_modules/${depName}`;
  if (packages[nested]) return nested;
  const top = `node_modules/${depName}`;
  if (packages[top]) return top;
  return null;
}

const needed = new Set();
const queue = [];

function enqueue(name, parentKey) {
  const key = resolveKey(parentKey, name);
  if (!key) {
    console.warn(`[stage:deps] lock entry missing for "${name}" (required by ${parentKey || 'root'}) — skipping`);
    return;
  }
  if (needed.has(key)) return;
  needed.add(key);
  queue.push(key);
}

// Root production dependencies only. devDependencies are never staged.
for (const name of Object.keys(rootPkg.dependencies ?? {})) enqueue(name, '');

let walked = 0;
while (queue.length) {
  const key = queue.shift();
  walked++;
  const entry = packages[key];

  // Optional deps of a prod dep are still required at runtime here (fastify's
  // logger transport, better-sqlite3's bindings, etc.).
  for (const name of Object.keys(entry.dependencies ?? {})) enqueue(name, key);

  // "peerDependencies" are satisfied by the packages we already stage above.
  // dev / peerMeta / optional-with-no-entry groups are intentionally skipped.
}

console.log(`[stage:deps] production closure: ${walked} packages resolved from package-lock.json`);

// ---------------------------------------------------------------------------
// Copy the closure, preserving nesting.
// ---------------------------------------------------------------------------
fs.rmSync(STAGE_NM, { recursive: true, force: true });
fs.mkdirSync(STAGE_NM, { recursive: true });

// Build-time-only tools that npm drags in as transitive deps of the native
// addons. Everything else in the closure is kept: `bindings`, `node-gyp-build`
// and `detect-libc` are require()d at RUNTIME by better-sqlite3, so pruning
// them would break the installed server.
const PRUNE = new Set([
  'node_modules/prebuild-install',
  'node_modules/node-gyp',
]);

let copied = 0;
let pruned = 0;

// Lockfile keys already begin with "node_modules/" (e.g.
// "node_modules/better-sqlite3", "node_modules/bcrypt/node_modules/..."), so
// they resolve against API_DIR — NOT against STAGE_NM, which would produce the
// doubly-nested api/node_modules/node_modules/* layout.
for (const key of [...needed].sort()) {
  if (PRUNE.has(key)) { pruned++; continue; }

  const from = path.join(ROOT, key);
  if (!fs.existsSync(from)) {
    console.warn(`[stage:deps] not on disk (skipping): ${key}`);
    continue;
  }
  const to = path.join(API_DIR, key);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true, dereference: true });
  copied++;
}

console.log(`[stage:deps] copied ${copied} packages, pruned ${pruned} build-time tools`);

// ---------------------------------------------------------------------------
// Copy the compiled API into api/dist.
// build-api.mjs emits avocado-stock-server/dist; the installed layout is
// <install>\api\dist\main.js. Without this the installer ships a node_modules
// tree with no server to run.
// ---------------------------------------------------------------------------
const SRC_DIST = path.join(ROOT, 'dist');
if (!fs.existsSync(path.join(SRC_DIST, 'main.js'))) {
  fail('dist/main.js not found — run "npm run build:api" before staging');
}
fs.rmSync(path.join(API_DIR, 'dist'), { recursive: true, force: true });
fs.cpSync(SRC_DIST, path.join(API_DIR, 'dist'), { recursive: true, dereference: true });
console.log('[stage:deps] copied dist/ -> api/dist/');

// VERSION next to api/ so version.ts resolves it even if package.json is
// missing/unreadable in the installed tree.
if (fs.existsSync(path.join(SRC_DIST, 'VERSION'))) {
  fs.cpSync(path.join(SRC_DIST, 'VERSION'), path.join(API_DIR, 'VERSION'));
}

// Verify nothing in the shipped tree is a known dev/build tool.
for (const bad of ['typescript', 'tsx', 'electron', 'electron-builder', '@types']) {
  if (fs.existsSync(path.join(STAGE_NM, bad))) {
    console.warn(`[stage:deps] WARNING: "${bad}" leaked into the shipped bundle — check package.json devDependencies`);
  }
}

// Sanity: the two native addons must be at the TOP of the staged tree, because
// src/db/database.ts requires them by bare name from dist/.
for (const nat of ['better-sqlite3', 'bcrypt']) {
  if (!fs.existsSync(path.join(STAGE_NM, nat))) {
    fail(`native addon "${nat}" is missing from ${STAGE_NM} — the packaged server cannot start`);
  }
}

// ---------------------------------------------------------------------------
// api/package.json — required, not cosmetic.
// dist/*.js is ESM, and Node only treats them as modules when the nearest
// package.json says "type": "module". src/version.ts and src/paths.ts also
// locate the install root by finding this file.
// ---------------------------------------------------------------------------
const shippedPkg = {
  name: rootPkg.name,
  productName: rootPkg.productName,
  version: rootPkg.version,
  description: rootPkg.description,
  author: rootPkg.author,
  license: rootPkg.license,
  private: true,
  type: 'module',
  main: 'dist/main.js',
  scripts: { start: 'node dist/main.js' },
  engines: rootPkg.engines,
};
fs.writeFileSync(path.join(API_DIR, 'package.json'), JSON.stringify(shippedPkg, null, 2) + '\n', 'utf8');
console.log('[stage:deps] wrote api/package.json (type=module, main=dist/main.js)');

if (fs.existsSync(path.join(ROOT, 'LICENSE'))) {
  fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(API_DIR, 'LICENSE'));
}

console.log('[stage:deps] done. api/node_modules holds the full production closure.');
