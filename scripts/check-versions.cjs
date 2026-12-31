// Single-source-of-truth version guard for the monorepo.
//
// The client (Electron app), the server (Fastify API), the gateway/tray and the
// server's electron-builder config all carry their own version string. They must
// be identical, or the release manifest, the in-app update checker and the
// GitHub tag check silently disagree.
//
// Usage:
//   node scripts/check-versions.cjs              # all manifests must agree
//   node scripts/check-versions.cjs --tag v1.2.3 # ...and must equal the tag
//
// Exits non-zero with a readable diff list on any mismatch.
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Every manifest that declares a product version. The root client version is
// the canonical one: the tag, the release manifest and the client update check
// all derive from it.
const MANIFESTS = [
  { label: 'client (package.json)', file: 'package.json' },
  {
    label: 'client lockfile (package-lock.json)',
    file: 'package-lock.json',
    read: (json) => [json.version, json.packages && json.packages[''] && json.packages[''].version],
  },
  { label: 'server (avocado-stock-server/package.json)', file: 'avocado-stock-server/package.json' },
  {
    label: 'server lockfile (avocado-stock-server/package-lock.json)',
    file: 'avocado-stock-server/package-lock.json',
    read: (json) => [json.version, json.packages && json.packages[''] && json.packages[''].version],
  },
  {
    label: 'gateway/tray (avocado-stock-server/tray/package.json)',
    file: 'avocado-stock-server/tray/package.json',
  },
  {
    label: 'gateway/tray lockfile (avocado-stock-server/tray/package-lock.json)',
    file: 'avocado-stock-server/tray/package-lock.json',
    read: (json) => [json.version, json.packages && json.packages[''] && json.packages[''].version],
  },
  {
    label: 'server builder config (avocado-stock-server/electron-builder.server.json)',
    file: 'avocado-stock-server/electron-builder.server.json',
    read: (json) => json.extraMetadata && json.extraMetadata.version,
  },
];

function stripTag(ref) {
  const name = String(ref || '').trim();
  return name.startsWith('refs/tags/') ? name.slice('refs/tags/'.length) : name;
}

function readJson(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) {
    throw new Error(`missing manifest: ${rel}`);
  }
  return JSON.parse(fs.readFileSync(abs, 'utf8'));
}

function collect() {
  const rows = [];
  for (const m of MANIFESTS) {
    const json = readJson(m.file);
    const raw = m.read ? m.read(json) : json.version;
    const values = (Array.isArray(raw) ? raw : [raw])
      .filter((v) => typeof v === 'string' && v.length > 0)
      .map((v) => v.trim());
    if (values.length === 0) {
      throw new Error(`${m.label}: no version field found in ${m.file}`);
    }
    rows.push({ label: m.label, file: m.file, versions: values });
  }
  return rows;
}

function main() {
  const argv = process.argv.slice(2);
  const tagArg = argv.indexOf('--tag');
  const expectedArg = tagArg !== -1 ? stripTag(argv[tagArg + 1]) : '';

  const rows = collect();
  const canonical = rows[0].versions[0];
  const expected = expectedArg ? stripTag(expectedArg).replace(/^v/i, '') : canonical;

  const problems = [];
  for (const row of rows) {
    for (const version of row.versions) {
      if (version !== expected) {
        problems.push(`${row.file} -> ${version} (expected ${expected})`);
      }
    }
  }

  if (problems.length > 0) {
    console.error('[check-versions] version mismatch across the repo:');
    for (const p of problems) console.error(`  - ${p}`);
    console.error(
      expectedArg
        ? `[check-versions] all manifests must match the release tag ${expectedArg}. Bump package.json + package-lock.json (npm version <ver> --no-git-tag-version) in client, server and tray.`
        : '[check-versions] all manifests must declare the same version.',
    );
    process.exit(1);
  }

  console.log(`[check-versions] ok: ${rows.length} manifests all declare version ${canonical}${expectedArg ? ` (tag ${expectedArg})` : ''}`);
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`[check-versions] FAIL: ${err.message}`);
    process.exit(1);
  }
}

module.exports = { MANIFESTS, collect };
