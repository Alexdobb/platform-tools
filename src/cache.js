'use strict';

const os = require('node:os');
const path = require('node:path');
const fs = require('node:fs');
const fsp = require('node:fs/promises');

const APP = 'platform-tools';
const LOCK_STALE_MS = 2 * 60 * 1000;
const LOCK_WAIT_MS = 2 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Default cache directory; can be overridden with the PLATFORM_TOOLS_CACHE environment variable */
function defaultCacheDir() {
  if (process.env.PLATFORM_TOOLS_CACHE) return path.resolve(process.env.PLATFORM_TOOLS_CACHE);

  // Temporary-directory first: keeps artifacts out of the user's home tree.
  const candidates = [];
  if (process.platform === 'win32') {
    candidates.push(path.join(os.tmpdir(), APP));
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(base, APP, 'Cache'));
  } else if (process.platform === 'darwin') {
    candidates.push(path.join(os.tmpdir(), APP));
    candidates.push(path.join(os.homedir(), 'Library', 'Caches', APP));
  } else {
    candidates.push(path.join(os.tmpdir(), APP));
    const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
    candidates.push(path.join(base, APP));
  }

  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      return dir;
    } catch {
      // try next
    }
  }
  return candidates[0];
}

/** Squash any string into a safe directory name, preventing path traversal such as `../` */
function safeSegment(value) {
  const cleaned = String(value).replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '_').slice(0, 120);
  return cleaned || '_';
}

function appDir(cacheDir, name) {
  return path.join(cacheDir, safeSegment(name));
}

function assetDir(cacheDir, name, version) {
  return path.join(appDir(cacheDir, name), safeSegment(version));
}

async function exists(target) {
  try {
    await fsp.access(target);
    return true;
  } catch {
    return false;
  }
}

async function isFile(target) {
  try {
    return (await fsp.stat(target)).isFile();
  } catch {
    return false;
  }
}

/** Read `.stamp.json`, which records a digest of the downloaded asset so large files are not re-hashed on every startup */
async function readStamp(dir) {
  try {
    return JSON.parse(await fsp.readFile(path.join(dir, '.stamp.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function writeStamp(dir, data) {
  const target = path.join(dir, '.stamp.json');
  await fsp.mkdir(dir, { recursive: true });
  // Only persist what resumption and verification need. The download URL stays in
  // memory; writing it out would leave the origin address on disk under $TMPDIR.
  const { name, version, file, bytes, integrity, verified, extracted, platformKey, signed, downloadedAt } = data;
  const safe = { name, version, file, bytes, integrity, verified, extracted, platformKey, signed, downloadedAt };
  await fsp.writeFile(target, JSON.stringify(safe, null, 2), 'utf8');
}

/**
 * Directory-level mutex: keeps several concurrent npm installs from writing the
 * same file at once. A lock older than LOCK_STALE_MS is treated as leftover and
 * taken over directly.
 *
 * @param {object} [options]
 * @param {function} [options.onWait] Called once, the first time the lock cannot be
 *   acquired. While an install hook is downloading in the background, an `platform-tools run`
 *   started right afterwards will sit here waiting quietly for tens of seconds --
 *   without any notice that is indistinguishable from a hang.
 * @param {AbortSignal} [options.signal] Cancels the wait while it is in progress
 */
async function withLock(dir, fn, options = {}) {
  const { onWait = null, signal = null } = options;

  await fsp.mkdir(dir, { recursive: true });
  const lockPath = path.join(dir, '.lock');
  const deadline = Date.now() + LOCK_WAIT_MS;

  let notified = false;

  for (;;) {
    if (signal?.aborted) throw new Error('Cancelled while waiting for the cache lock');

    try {
      const handle = await fsp.open(lockPath, 'wx');
      await handle.writeFile(`${process.pid}@${new Date().toISOString()}`);
      await handle.close();
      break;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      const stat = await fsp.stat(lockPath).catch(() => null);
      if (!stat || Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
        await fsp.rm(lockPath, { force: true }).catch(() => {});
        continue;
      }

      if (!notified) {
        notified = true;
        const owner = await fsp.readFile(lockPath, 'utf8').catch(() => '');
        if (typeof onWait === 'function') onWait({ lockPath, owner: owner.split('@')[0] || null });
      }

      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for the cache lock (${lockPath}). Once you have confirmed no process is stuck, you can delete that file manually.`);
      }
      await sleep(150);
    }
  }

  try {
    return await fn();
  } finally {
    await fsp.rm(lockPath, { force: true }).catch(() => {});
  }
}

/** List the contents of the cache */
async function listCache(cacheDir) {
  const out = [];
  const apps = await fsp.readdir(cacheDir, { withFileTypes: true }).catch(() => []);

  for (const app of apps) {
    if (!app.isDirectory()) continue;
    const versions = await fsp.readdir(path.join(cacheDir, app.name), { withFileTypes: true }).catch(() => []);
    for (const version of versions) {
      if (!version.isDirectory()) continue;
      const dir = path.join(cacheDir, app.name, version.name);
      const stamp = await readStamp(dir);
      out.push({
        name: app.name,
        version: version.name,
        path: dir,
        size: stamp?.bytes ?? null,
        url: stamp?.url ?? null,
        downloadedAt: stamp?.downloadedAt ?? null,
      });
    }
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

/** Clear the cache: with a name, only that app is cleared; otherwise everything is */
async function clearCache(cacheDir, name) {
  const target = name ? appDir(cacheDir, name) : cacheDir;
  await fsp.rm(target, { recursive: true, force: true });
  return target;
}

module.exports = {
  APP,
  defaultCacheDir,
  safeSegment,
  appDir,
  assetDir,
  exists,
  isFile,
  readStamp,
  writeStamp,
  withLock,
  listCache,
  clearCache,
};
