// ============================================================================
// stage-runtime — downloads and stages a pinned official Node 22 LTS runtime
// into avocado-stock-server/runtime/.
//
// Why a pinned runtime:
//   * better-sqlite3 / bcrypt are native addons compiled against a specific
//     Node ABI. Shipping our own runtime makes CI deterministic: CI builds
//     node_modules on the exact Node version it bundles, so the ABI can never
//     mismatch on a customer PC.
//
// Extraction strategy:
//   Expand-Archive (PowerShell) proved unreliable on GitHub Actions runners —
//   it occasionally exits 0 while leaving the extraction incomplete. We use
//   tar.exe instead, which is pre-installed on every Windows 10/11 and GitHub
//   Actions runner, handles both .zip and .tar.gz, and fails loudly when it
//   cannot extract.
// ============================================================================

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNTIME_DIR = path.join(ROOT, 'runtime');

const NODE_VERSION = 'v22.12.0';
const NODE_ABI = 115; // Node 22.x ABI — bump if NODE_VERSION changes.
const DOWNLOAD_URL = `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`;

const pipelineAsync = promisify(pipeline);
const execFileAsync = promisify(execFile);

/**
 * Extract a zip with tar.exe (pre-installed on Windows 10/11 + GitHub runners).
 * `--strip-components=1` drops the zip's single root folder (node-vX.Y.Z-win-x64)
 * so the extracted contents land directly in destDir. This removes any
 * dependency on the zip's root folder name matching what we expect.
 */
async function extractZip(zipPath, destDir) {
  try {
    await execFileAsync('tar.exe', ['-xf', zipPath, '-C', destDir, '--strip-components=1']);
    console.log('[stage:runtime] extracted with tar.exe (strip-components)');
    return;
  } catch (err) {
    console.warn(`[stage:runtime] tar.exe failed (${err.message}) — trying Expand-Archive fallback`);
  }
  // Fallback: PowerShell Expand-Archive. It extracts into a node-vX.Y.Z-win-x64
  // subfolder; findNodeExe() handles locating node.exe either way.
  await execFileAsync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${destDir}' -Force`]);
}

async function main() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });

  const zipPath = path.join(ROOT, `.node-runtime-${NODE_VERSION}.zip`);

  // Skip download when the runtime is already staged with the same version.
  const marker = path.join(RUNTIME_DIR, 'VERSION.json');
  const existing = fs.existsSync(marker)
    ? JSON.parse(fs.readFileSync(marker, 'utf8'))
    : null;
  if (existing?.nodeVersion === NODE_VERSION && fs.existsSync(path.join(RUNTIME_DIR, 'node.exe'))) {
    console.log(`[stage:runtime] node.exe v${NODE_VERSION} already staged.`);
    return;
  }

  console.log(`[stage:runtime] downloading Node ${NODE_VERSION} (win-x64) ...`);
  console.log(`[stage:runtime]   ${DOWNLOAD_URL}`);

  const response = await fetch(DOWNLOAD_URL);
  if (!response.ok || !response.body) {
    throw new Error(`download failed: HTTP ${response.status}`);
  }
  await pipelineAsync(response.body, fs.createWriteStream(zipPath));
  console.log(`[stage:runtime] downloaded ${zipPath}`);

  // Extract into a temp dir so a partial extraction never pollutes ROOT.
  const extractRoot = path.join(ROOT, `.runtime-extract-${NODE_VERSION}`);
  fs.rmSync(extractRoot, { recursive: true, force: true });
  fs.mkdirSync(extractRoot, { recursive: true });

  await extractZip(zipPath, extractRoot);

  // Locate node.exe dynamically. The zip's root folder name can differ across
  // toolchains (tar.exe, Expand-Archive, 7z), so never assume a fixed path.
  // Search the extracted tree for the node.exe we need.
  function findNodeExe(dir) {
    try {
      const stack = [dir];
      while (stack.length) {
        const current = stack.pop();
        let names;
        try { names = fs.readdirSync(current, { withFileTypes: true }); } catch { continue; }
        for (const entry of names) {
          const full = path.join(current, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
          } else if (entry.name === 'node.exe') {
            return full;
          }
        }
      }
    } catch { /* not found */ }
    return null;
  }

  const nodeExePath = findNodeExe(extractRoot);
  if (!nodeExePath) {
    throw new Error(
      `node.exe was not found anywhere under ${extractRoot}. ` +
        `Extract root contents: ${fs.readdirSync(extractRoot).join(', ') || '(empty)'}`,
    );
  }

  // Copy the runtime files we ship. `lib/` holds node_modules stubs (needed by
  // node.exe for the inspector / internal modules), so include it.
  const extractedDir = path.dirname(nodeExePath); // the folder holding node.exe
  const keep = ['node.exe', 'node.dll', 'LICENSE', 'README.md', 'README.changelog.md'];
  for (const name of keep) {
    const from = path.join(extractedDir, name);
    const to = path.join(RUNTIME_DIR, name);
    if (fs.existsSync(from)) {
      if (fs.statSync(from).isDirectory()) fs.cpSync(from, to, { recursive: true });
      else fs.copyFileSync(from, to);
    }
  }
  // Copy lib/ recursively if present next to node.exe.
  const libSrc = path.join(extractedDir, 'lib');
  if (fs.existsSync(libSrc)) {
    fs.cpSync(libSrc, path.join(RUNTIME_DIR, 'lib'), { recursive: true, force: true });
  }

  if (!fs.existsSync(path.join(RUNTIME_DIR, 'node.exe'))) {
    throw new Error(`node.exe was not extracted into ${RUNTIME_DIR}`);
  }

  // Write the version marker.
  fs.writeFileSync(marker, JSON.stringify({ nodeVersion: NODE_VERSION, nodeAbi: NODE_ABI }, null, 2), 'utf8');

  // Cleanup.
  fs.rmSync(zipPath, { force: true });
  fs.rmSync(extractRoot, { recursive: true, force: true });

  console.log(`[stage:runtime] staged node.exe + DLLs at ${RUNTIME_DIR}`);
  console.log(`[stage:runtime] wrote ${path.relative(ROOT, marker)}`);
}

main().catch((err) => {
  console.error('[stage:runtime] FAILED:', err);
  process.exit(1);
});
