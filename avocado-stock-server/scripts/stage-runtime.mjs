// ============================================================================
// stage-runtime — downloads and stages a pinned official Node 22 LTS runtime
// into avocado-stock-server/runtime/.
//
// Why a pinned runtime:
//
//   * `better-sqlite3` and `bcrypt` are native addons compiled against a
//     specific Node ABI (node-gyp / prebuilds). If the target machine ships a
//     different Node, `napi-build` can silently fail or crash at runtime.
//   * Shipping our own runtime removes "install Node 20+" from the operator's
//     job and makes CI deterministic: CI builds node_modules on the exact
//     Node version it bundles, so the ABI can never mismatch on a customer PC.
//
// The runtime is downloaded only once per release (at package time, not at
// install time), so offline machines still get a complete installer.
// ============================================================================

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNTIME_DIR = path.join(ROOT, 'runtime');

// Pin this to a Node 22 LTS release published at
// https://nodejs.org/dist/v22.x.x/node-v22.x.x-win-x64.zip .
// Update both fields together when rolling the runtime forward.
const NODE_VERSION = 'v22.12.0';
const NODE_ABI = 115; // Node 22.x ABI — bump if NODE_VERSION ever changes.
// Mirror URL (nodejs.org serves this directly; add a fallback host if needed).
const DOWNLOAD_URL = `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`;

const pipelineAsync = promisify(pipeline);
const execFileAsync = promisify(execFile);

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

  // Extract node.exe (and node.dll, the V8 snapshot .bin files) into runtime/.
  // A full Node zip is ~25 MB; we only need node.exe + its sidecar DLLs/bin.
  // PowerShell Expand-Archive is always available on Windows 10/11.
  await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${ROOT}' -Force`],
  );

  // Find the extracted directory (nodejs.org zips extract to node-vX.Y.Z-win-x64)
  const extractedDirs = fs.readdirSync(ROOT).filter(name =>
    name.startsWith(`node-${NODE_VERSION}-win-x64`) && fs.statSync(path.join(ROOT, name)).isDirectory()
  );
  
  if (extractedDirs.length === 0) {
    throw new Error(`No extracted directory found matching node-${NODE_VERSION}-win-x64`);
  }
  
  const extractedDir = path.join(ROOT, extractedDirs[0]);

  const keep = ['node.exe', 'node.dll', 'LICENSE', 'README.md', 'README.changelog.md'];
  for (const name of keep) {
    const from = path.join(extractedDir, name);
    const to = path.join(RUNTIME_DIR, name);
    if (!fs.existsSync(from)) continue;
    fs.cpSync(from, to, { recursive: true, force: true });
  }

  // Write the version marker so later runs know what is staged.
  fs.writeFileSync(
    marker,
    JSON.stringify({ nodeVersion: NODE_VERSION, nodeAbi: NODE_ABI }, null, 2),
    'utf8',
  );

  // Cleanup: remove the zip and the extracted directory to keep the repo tidy.
  fs.rmSync(zipPath, { force: true });
  fs.rmSync(extractedDir, { recursive: true, force: true });

  console.log(`[stage:runtime] staged node.exe + DLLs at ${RUNTIME_DIR}`);
  console.log(`[stage:runtime] wrote ${path.relative(ROOT, marker)}`);
}

main().catch((err) => {
  console.error('[stage:runtime] FAILED:', err);
  process.exit(1);
});
