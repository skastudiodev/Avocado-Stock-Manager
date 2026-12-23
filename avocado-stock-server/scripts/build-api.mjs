import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, cpSync, existsSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');
const DIST = path.join(ROOT, 'dist');

console.log('[build:api] compiling src -> dist ...');

// TypeScript output directory is configured in tsconfig.json (outDir: ./dist).
execSync('npx tsc -p tsconfig.json', { stdio: 'inherit', cwd: ROOT });

// ---------------------------------------------------------------------------
// Copy non-TS assets that the compiled runtime needs.
// tsc strips them, so they must land beside the compiled JS manually.
// ---------------------------------------------------------------------------
const assets = [
  // The database layer resolves schema.sql relative to __dirname
  // (src/db/database.ts). Without this copy, a compiled server fails to start.
  { from: path.join(SRC, 'db', 'schema.sql'), to: path.join(DIST, 'db', 'schema.sql') },
];

for (const { from, to } of assets) {
  if (!existsSync(from)) {
    console.warn(`[build:api] asset not found, skipping: ${from}`);
    continue;
  }
  mkdirSync(path.dirname(to), { recursive: true });
  cpSync(from, to);
  console.log(`[build:api] copied ${path.relative(ROOT, from)} -> ${path.relative(ROOT, to)}`);
}

// ---------------------------------------------------------------------------
// Stamp a VERSION file next to the app root. version.ts reads this as a final
// fallback when package.json cannot be read, so a compiled install always
// reports something rather than 0.0.0.
// ---------------------------------------------------------------------------
const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = pkg.version || '0.0.0';
writeFileSync(path.join(DIST, 'VERSION'), version + '\n');
console.log(`[build:api] stamped VERSION -> v${version}`);

console.log('[build:api] done. Server entry is dist/main.js');
