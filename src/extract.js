'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const MAX_OUTPUT = 32 * 1024 * 1024;
const TAR_FLAGS = {
  tar: '-xf',
  'tar.gz': '-xzf',
  tgz: '-xzf',
  'tar.xz': '-xJf',
  txz: '-xJf',
  'tar.bz2': '-xjf',
  tbz2: '-xjf',
  zip: '-xf', // bsdtar (macOS / Win10+) can extract zip directly
};

const TAR_KINDS = new Set(Object.keys(TAR_FLAGS));

/** Normalize the extract option into a concrete format; when `true`, guess it from the URL suffix */
function normalizeKind(extract, url = '') {
  if (extract === true || extract === 'auto') {
    const match = /\.(tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2|tar|zip)(?:\?|#|$)/i.exec(url);
    if (!match) throw new Error(`Cannot infer archive format from URL: ${url} (please specify extract explicitly)`);
    return match[1].toLowerCase();
  }
  const kind = String(extract).toLowerCase().replace(/^\./, '');
  if (!TAR_KINDS.has(kind)) {
    throw new Error(`Unsupported archive format: ${extract} (available: ${[...TAR_KINDS].join(', ')})`);
  }
  return kind;
}

/** Check the entry list before extracting, to reject absolute paths and ../ traversal */
function assertSafeEntries(list) {
  for (const raw of list) {
    const entry = raw.trim();
    if (!entry) continue;

    if (entry.startsWith('/') || /^[A-Za-z]:[\\/]/.test(entry)) {
      throw new Error(`Archive contains an absolute-path entry, extraction refused: ${entry}`);
    }
    if (entry.split(/[\\/]/).includes('..')) {
      throw new Error(`Archive contains a path-traversal entry, extraction refused: ${entry}`);
    }
  }
}

async function tryExec(command, args) {
  try {
    return await execFileAsync(command, args, { maxBuffer: MAX_OUTPUT, windowsHide: true });
  } catch {
    return null;
  }
}

async function extractWithTar(archive, outDir, kind) {
  const listed = await tryExec('tar', ['-tf', archive]);
  if (!listed) {
    throw new Error('No usable tar command found (Windows requires 10 1803+, or install bsdtar / 7-Zip and extract manually)');
  }

  assertSafeEntries(listed.stdout.split('\n'));

  const flags = TAR_FLAGS[kind] || '-xf';
  await execFileAsync('tar', [flags, archive, '-C', outDir], { maxBuffer: MAX_OUTPUT, windowsHide: true });
  return { tool: 'tar', kind };
}

/** In a PowerShell single-quoted string, a single quote has to be written as two */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`;
}

/** Fallback for when Windows has neither unzip nor bsdtar */
async function extractWithPowerShell(archive, outDir) {
  const list = await tryExec('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Add-Type -AssemblyName System.IO.Compression.FileSystem; ` +
      `$z=[System.IO.Compression.ZipFile]::OpenRead(${psQuote(archive)}); ` +
      `$z.Entries | ForEach-Object { $_.FullName }; $z.Dispose()`,
  ]);
  if (!list) return null;

  assertSafeEntries(list.stdout.split(/\r?\n/));

  const done = await tryExec('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Expand-Archive -LiteralPath ${psQuote(archive)} -DestinationPath ${psQuote(outDir)} -Force`,
  ]);
  return done ? { tool: 'powershell', kind: 'zip' } : null;
}

/**
 * Extract into outDir.
 *
 * Prefer tools that ship with the OS so we never introduce a native dependency:
 *   Linux/macOS  -> tar / unzip
 *   Windows 10+  -> bundled bsdtar (handles both tar.* and zip)
 *   old Windows  -> PowerShell's Expand-Archive
 */
async function extractArchive(archive, outDir, extract) {
  await fsp.mkdir(outDir, { recursive: true });
  const kind = normalizeKind(extract, archive);

  if (kind === 'zip') {
    // 1) unzip (Linux/macOS/Git-Bash)
    const listed = await tryExec('unzip', ['-Z1', archive]);
    if (listed) {
      assertSafeEntries(listed.stdout.split('\n'));
      const done = await tryExec('unzip', ['-qq', '-o', archive, '-d', outDir]);
      if (done) return { tool: 'unzip', kind };
    }

    // 2) bsdtar (bundled with Windows 10 1803+, also understands zip)
    if (await tryExec('tar', ['-tf', archive])) {
      return extractWithTar(archive, outDir, kind);
    }

    // 3) PowerShell
    const viaPwsh = await extractWithPowerShell(archive, outDir);
    if (viaPwsh) return viaPwsh;

    throw new Error('Failed to extract zip: no usable unzip / tar / PowerShell on this system');
  }

  return extractWithTar(archive, outDir, kind);
}

async function isFile(target) {
  try {
    return (await fsp.stat(target)).isFile();
  } catch {
    return false;
  }
}

/**
 * Locate the executable entry point inside the extracted result.
 *
 * Manifests frequently write `bin/app` on Windows while the real file is
 * `app.exe`, so we automatically append the platform-specific extensions and
 * look again.
 */
async function resolveEntry(outDir, candidates, platform = process.platform) {
  const root = path.resolve(outDir);
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const extensions = platform === 'win32' ? ['', '.exe', '.cmd', '.bat', '.js'] : ['', '.js', '.sh'];

  for (const candidate of candidates) {
    if (!candidate) continue;

    const variants = [candidate];
    if (!pathImpl.extname(candidate)) {
      for (const ext of extensions) {
        if (ext) variants.push(candidate + ext);
      }
    }

    for (const variant of variants) {
      const full = path.resolve(root, variant);
      // Never allow escaping outside the extraction directory
      if (full !== root && !full.startsWith(root + path.sep)) continue;
      if (await isFile(full)) return full;
    }
  }
  return null;
}

/**
 * Last-resort fallback: search the whole extraction directory by file name.
 * Upstream archive layouts are wildly varied (app/bin/app, bin/x64/app, just
 * flattened...), so when the manifest path does not line up, finding the file
 * by name usually saves the day.
 */
async function findByBasename(outDir, wanted, platform = process.platform, maxDepth = 4) {
  const targets = new Set([wanted, `${wanted}.js`]);
  if (platform === 'win32') {
    targets.add(`${wanted}.exe`);
  }

  const walk = async (dir, depth) => {
    if (depth > maxDepth) return null;

    const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
    // Look at files first, then subdirectories; shallower levels win
    for (const entry of entries) {
      if (entry.isFile() && targets.has(entry.name)) return path.join(dir, entry.name);
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const found = await walk(path.join(dir, entry.name), depth + 1);
      if (found) return found;
    }
    return null;
  };

  return walk(path.resolve(outDir), 0);
}

module.exports = {
  extractArchive,
  resolveEntry,
  findByBasename,
  normalizeKind,
  assertSafeEntries,
  TAR_KINDS,
};
