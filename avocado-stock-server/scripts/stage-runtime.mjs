// ============================================================================
// stage-runtime — downloads and stages a pinned official Node 22 LTS runtime
// into avocado-stock-server/runtime/.
//
// Why a pinned runtime:
//   * better-sqlite3 / bcrypt are native addons compiled against a specific
//     Node ABI. Shipping our own runtime makes CI deterministic.
//
// Extraction strategy:
//   We download the .tar.xz (NOT the .zip). tar.exe — pre-installed on every
//   Windows 10/11 and GitHub Actions runner — handles .tar.xz natively and
//   reliably with `-xJf`. We extract with `--strip-components=1` so the zip's
//   single root folder is dropped and files land in the temp dir. All tar
//   stderr is surfaced so a silent failure can never masquerade as success.
// ============================================================================

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream';
import { promisify } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const RUNTIME_DIR = path.join(ROOT, 'runtime');
const WINSW_EXE = path.join(ROOT, 'winsw.exe');
const WINSW_URL = 'https://github.com/winsw/winsw/releases/download/v2.12.0/WinSW-x64.exe';

const NODE_VERSION = 'v22.12.0';
const NODE_ABI = 115; // Node 22.x ABI — bump if NODE_VERSION changes.
// Windows Node builds are published as .zip (there is no .tar.xz for win-x64).
// We extract the zip with tar.exe, which handles zip on Windows 10+/GitHub
// runners natively and is far more reliable than Expand-Archive.
const ARCHIVE_EXT = 'zip';
const DOWNLOAD_URL = `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.${ARCHIVE_EXT}`;

const pipelineAsync = promisify(pipeline);
const execFileAsync = promisify(execFile);

/**
 * Extract a zip with tar.exe (pre-installed on Windows 10/11 + GitHub runners).
 * tar.exe handles zip on modern Windows. `--strip-components=1` drops the zip's
 * single root folder (node-vX.Y.Z-win-x64) so contents land directly in
 * destDir. Captures and surfaces stderr so failures are never silent.
 */
async function extractWithTar(archivePath, destDir) {
  const { stdout, stderr } = await execFileAsync(
    'tar.exe',
    ['-xf', archivePath, '-C', destDir, '--strip-components=1'],
    { maxBuffer: 64 * 1024 * 1024 },
  );
  if (stderr) console.log(`[stage:runtime] tar stderr: ${stderr}`);
  if (stdout) console.log(`[stage:runtime] tar stdout: ${stdout}`);
  console.log('[stage:runtime] extracted with tar.exe (strip-components)');
}

async function stageWinsw() {
  if (fs.existsSync(WINSW_EXE) && fs.statSync(WINSW_EXE).size > 100_000) {
    console.log(`[stage:runtime] winsw.exe already staged at ${WINSW_EXE}`);
    return;
  }
  console.log(`[stage:runtime] downloading WinSW ...`);
  console.log(`[stage:runtime]   ${WINSW_URL}`);
  const response = await fetch(WINSW_URL);
  if (!response.ok || !response.body) {
    throw new Error(`WinSW download failed: HTTP ${response.status}`);
  }
  await pipelineAsync(response.body, fs.createWriteStream(WINSW_EXE));
  console.log(`[stage:runtime] downloaded ${WINSW_EXE}`);
}

async function main() {
  fs.mkdirSync(RUNTIME_DIR, { recursive: true });
  await stageWinsw();

  const archivePath = path.join(ROOT, `.node-runtime-${NODE_VERSION}.${ARCHIVE_EXT}`);

  // Skip download when the runtime is already staged with the same version.
  const marker = path.join(RUNTIME_DIR, 'VERSION.json');
  const existing = fs.existsSync(marker)
    ? JSON.parse(fs.readFileSync(marker, 'utf8'))
    : null;
  if (existing?.nodeVersion === NODE_VERSION && fs.existsSync(path.join(RUNTIME_DIR, 'node.exe'))) {
    console.log(`[stage:runtime] node.exe v${NODE_VERSION} already staged.`);
    return;
  }

  console.log(`[stage:runtime] downloading Node ${NODE_VERSION} (win-x64, .zip) ...`);
  console.log(`[stage:runtime]   ${DOWNLOAD_URL}`);

  const response = await fetch(DOWNLOAD_URL);
  if (!response.ok || !response.body) {
    throw new Error(`download failed: HTTP ${response.status}`);
  }
  await pipelineAsync(response.body, fs.createWriteStream(archivePath));
  console.log(`[stage:runtime] downloaded ${archivePath}`);

  // Extract into a temp dir so a partial extraction never pollutes ROOT.
  const extractRoot = path.join(ROOT, `.runtime-extract-${NODE_VERSION}`);
  fs.rmSync(extractRoot, { recursive: true, force: true });
  fs.mkdirSync(extractRoot, { recursive: true });

  // tar.exe on .tar.xz. This is the reliable path on Windows/GitHub runners.
  await extractWithTar(archivePath, extractRoot);

  // Locate node.exe dynamically regardless of how the tree is laid out.
  // (tar.exe fails loudly, so no Expand-Archive fallback needed here.)
  function findNodeExe(dir) {
    const stack = [dir];
    while (stack.length) {
      const current = stack.pop();
      let names;
      try {
        names = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of names) {
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.name === 'node.exe') {
          return full;
        }
      }
    }
    return null;
  }

  const nodeExePath = findNodeExe(extractRoot);
  if (!nodeExePath) {
    const contents = (() => {
      try {
        return fs.readdirSync(extractRoot).join(', ') || '(empty)';
      } catch {
        return '(unreadable)';
      }
    })();
    throw new Error(
      `node.exe was not found anywhere under ${extractRoot}. ` +
        `Extract root contents: ${contents}`,
    );
  }

  // Copy the runtime files we ship.
  const extractedDir = path.dirname(nodeExePath);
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
  fs.rmSync(archivePath, { force: true });
  fs.rmSync(extractRoot, { recursive: true, force: true });

  console.log(`[stage:runtime] staged node.exe + DLLs at ${RUNTIME_DIR}`);
  console.log(`[stage:runtime] wrote ${path.relative(ROOT, marker)}`);
}

main().catch((err) => {
  console.error('[stage:runtime] FAILED:', err);
  process.exit(1);
});
