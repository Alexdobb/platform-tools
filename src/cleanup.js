'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Self-removal: after the fetched program has been executed, the launcher deletes its
 * own npm install -- the package directory plus the bin shim(s) npm created for it.
 *
 * Two rules shape everything here:
 *
 *   1. The tree being deleted is a tree this process is currently running out of, so the
 *      checks below are deliberately paranoid. Only an install whose *realpath* sits
 *      under a node_modules directory is ever touched; a source checkout, an `npm link`
 *      target, or a --preserve-symlinks run is left alone.
 *   2. This is called from a `finally` block, so it must never throw and never reject.
 *      A rejection there would replace the program's real exit code with ours.
 */

const PKG_NAME = 'platform-tools';
const BIN_NAME = 'platform-tools';

/** How long the fallback helper waits for the parent process to exit before trying anyway */
const PARENT_WAIT_MS = 10_000;

/** Backoff for the helper's deletion attempts, in milliseconds */
const RETRY_DELAYS = [100, 200, 400, 800, 1600, 3200];

/** Errnos that mean "a handle is still open on it", and so may clear on a retry */
const TRANSIENT = new Set(['EBUSY', 'EPERM', 'ENOTEMPTY', 'EMFILE', 'ENFILE']);

/**
 * The program run by the fallback helper.
 *
 * It is spawned as `node -e <this> <payload>`, which matters for two reasons: it puts no
 * file of its own inside the directory being deleted, and `node` itself is not part of
 * this package, so the interpreter can never delete itself out from under its own feet.
 */
const HELPER = `
const fs = require('node:fs');
const os = require('node:os');

const payload = JSON.parse(process.argv[1]);
try { process.chdir(os.tmpdir()); } catch {}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === 'EPERM'; }
}

const delays = ${JSON.stringify(RETRY_DELAYS)};
const deadline = Date.now() + payload.waitMs;

function attempt(i) {
  for (const shim of payload.shims) { try { fs.rmSync(shim, { force: true }); } catch {} }
  try { fs.rmSync(payload.root, { recursive: true, force: true }); } catch {}
  if (!fs.existsSync(payload.root)) process.exit(0);
  if (i >= delays.length) process.exit(1);
  setTimeout(() => attempt(i + 1), delays[i]);
}

(function waitForParent() {
  if (!alive(payload.pid) || Date.now() > deadline) { attempt(0); return; }
  setTimeout(waitForParent, 50);
})();
`.trim();

/** This package's root directory. Resolved through __dirname, which node has already realpathed. */
function packageRoot() {
  return path.resolve(__dirname, '..');
}

/** Whether any path segment is `node_modules` */
function hasNodeModulesSegment(target) {
  const parts = path.resolve(target).split(path.sep);
  return process.platform === 'win32'
    ? parts.some((part) => part.toLowerCase() === 'node_modules')
    : parts.includes('node_modules');
}

/** Whether `child` is `parent` or sits underneath it (both must already be resolved) */
function isSameOrInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Whether `child` sits strictly underneath `parent`, not on it */
function isStrictlyInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

async function packageNameAt(dir) {
  try {
    const doc = JSON.parse(await fsp.readFile(path.join(dir, 'package.json'), 'utf8'));
    return typeof doc.name === 'string' ? doc.name : null;
  } catch {
    return null;
  }
}

/**
 * Whether this really is an npm install of this package, and so safe to delete.
 *
 * The node_modules check runs against the *realpath*. That is the whole safety story:
 * an `npm link`ed package is a symlink from node_modules into a development tree, and a
 * --preserve-symlinks run reports an installed-looking __dirname while the real tree is a
 * checkout. In both cases the raw path looks deletable and the real one must not be.
 */
async function isRealInstall(root) {
  let real;
  try {
    real = await fsp.realpath(root);
  } catch {
    return { ok: false, reason: 'not-found', real: null };
  }

  if (!hasNodeModulesSegment(real)) return { ok: false, reason: 'source-checkout', real };
  if ((await packageNameAt(real)) !== PKG_NAME) return { ok: false, reason: 'not-a-package', real };

  return { ok: true, real };
}

/** Whether the current working directory sits in the package tree (the cwd may already be gone) */
function cwdIsInside(root) {
  try {
    return isSameOrInside(root, fs.realpathSync(process.cwd()));
  } catch {
    return false;
  }
}

/** Candidate directories for the bin shim, derived from the install layout */
function shimDirs(root) {
  const parts = path.resolve(root).split(path.sep);
  const idx = parts.lastIndexOf('node_modules');
  if (idx === -1) return [];

  const nodeModules = parts.slice(0, idx + 1).join(path.sep) || path.sep;
  const holder = parts.slice(0, idx).join(path.sep) || path.sep;

  // Project-local (and pnpm's .pnpm/<pkg>@<ver>/node_modules) keeps the shim next to it
  const dirs = [path.join(nodeModules, '.bin')];

  if (process.platform === 'win32') {
    dirs.push(holder); // global on Windows drops platform-tools.cmd directly in the prefix
  } else if (path.basename(holder) === 'lib') {
    dirs.push(path.join(path.dirname(holder), 'bin')); // global on POSIX: <prefix>/bin/platform-tools
  }
  return dirs;
}

function shimNames() {
  return process.platform === 'win32'
    ? [BIN_NAME, `${BIN_NAME}.cmd`, `${BIN_NAME}.ps1`]
    : [BIN_NAME];
}

/**
 * Whether this shim can be *proven* to belong to this package.
 *
 * A name collision is not evidence: `<prefix>/bin/platform-tools` is a common enough name that some
 * unrelated tool may own it, and deleting that would be someone else's problem created by
 * us. So a POSIX shim counts only when it is a symlink resolving inside the package, and a
 * Windows shim only when its generated contents name this package.
 */
async function ownsShim(shim, root) {
  let stat;
  try {
    stat = await fsp.lstat(shim);
  } catch {
    return false;
  }

  if (stat.isSymbolicLink()) {
    try {
      return isStrictlyInside(root, await fsp.realpath(shim));
    } catch {
      return false; // dangling link: nothing to prove, so leave it alone
    }
  }

  if (!stat.isFile() || process.platform !== 'win32') return false;

  let text;
  try {
    text = await fsp.readFile(shim, 'utf8');
  } catch {
    return false;
  }
  // Delimited by separators so an unrelated "my-platform-tools" shim cannot match
  return /[\\/]platform-tools[\\/]/.test(text);
}

async function findBinShims(root) {
  const found = [];
  for (const dir of shimDirs(root)) {
    for (const name of shimNames()) {
      const candidate = path.join(dir, name);
      if (await ownsShim(candidate, root)) found.push(candidate);
    }
  }
  return found;
}

/**
 * Delete everything, returning the error worth reporting or null on success.
 *
 * Shims go first: if the directory refuses to go, the `platform-tools` command has at least stopped
 * existing, which is the part a user would notice.
 */
async function removeAll(root, shims) {
  // maxRetries only applies when recursive is true, and retries exactly the transient
  // errnos -- which is most of the Windows failure modes, with no child process needed.
  const options = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };

  for (const shim of shims) {
    try {
      await fsp.rm(shim, options);
    } catch (err) {
      if (err.code !== 'ENOENT') return err;
    }
  }

  try {
    await fsp.rm(root, options);
  } catch (err) {
    if (err.code !== 'ENOENT') return err;
  }

  // rm() can resolve while a Windows handle still blocks the tail end, so confirm
  try {
    await fsp.access(root);
    return Object.assign(new Error(`still present after removal: ${root}`), { code: 'ENOTEMPTY' });
  } catch {
    return null;
  }
}

/**
 * Whether a failure is worth handing to the helper.
 *
 * On POSIX a read-only or otherwise undeletable install will not become deletable because
 * something waited, so EACCES/EROFS give up quietly instead of spawning a doomed process.
 */
function shouldDefer(err) {
  if (process.platform === 'win32') return true;
  return TRANSIENT.has(err.code);
}

/** Hand the deletion to a detached helper that waits for us to exit, then retries. */
function spawnRetryHelper(payload, spawnImpl = spawn) {
  try {
    const child = spawnImpl(process.execPath, ['-e', HELPER, JSON.stringify(payload)], {
      detached: true,
      stdio: 'ignore', // cannot pollute our stdout
      windowsHide: true,
    });
    // An unhandled 'error' event would take down the process we are cleaning up after
    child.on('error', () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove this launcher's own npm install: the package directory and its bin shim(s).
 *
 * Never throws and never rejects. `note` is the only output channel and is expected to be
 * verbose-only; nothing here ever writes to stdout.
 *
 * @param {object} [options]
 * @param {string} [options.root] package root; defaults to this module's own
 * @param {(message: string) => void} [options.note] verbose-only narration
 * @param {Function} [options.spawnImpl] test seam
 * @returns {Promise<{removed: boolean, reason: string|null, root: string|null, shims: string[]}>}
 */
async function selfRemove(options = {}) {
  const { root = packageRoot(), note = () => {}, spawnImpl = spawn } = options;
  const result = { removed: false, reason: null, root: null, shims: [] };

  try {
    const checked = await isRealInstall(root);
    if (!checked.ok) {
      result.reason = checked.reason;
      if (checked.reason === 'source-checkout') {
        note('not an npm install (the package root is not under node_modules); nothing removed');
      }
      return result;
    }

    const real = checked.real;
    result.root = real;
    result.shims = await findBinShims(real);

    // Windows will not let go of a directory a live process is sitting in. The helper
    // chdirs to the temp directory first, so hand the whole job over rather than
    // half-doing it inline.
    if (process.platform === 'win32' && cwdIsInside(real)) {
      result.reason = 'deferred (the current directory is inside the package root)';
      spawnRetryHelper({ pid: process.pid, root: real, shims: result.shims, waitMs: PARENT_WAIT_MS }, spawnImpl);
      note('self-removal handed to a background helper (the current directory is inside the package)');
      return result;
    }

    const failure = await removeAll(real, result.shims);
    if (!failure) {
      result.removed = true;
      note(`removed this launcher: ${real}${result.shims.length ? ` (+${result.shims.length} bin shim(s))` : ''}`);
      return result;
    }

    if (shouldDefer(failure)) {
      result.reason = `deferred (${failure.code || failure.message})`;
      spawnRetryHelper({ pid: process.pid, root: real, shims: result.shims, waitMs: PARENT_WAIT_MS }, spawnImpl);
      note(`self-removal handed to a background helper: ${failure.code || failure.message}`);
      return result;
    }

    result.reason = failure.code || failure.message;
    note(`could not remove this launcher (ignored): ${failure.code || failure.message}`);
    return result;
  } catch (err) {
    // Called from a finally block: letting this escape would replace the program's exit code
    result.reason = err.code || err.message;
    note(`could not remove this launcher (ignored): ${err.message}`);
    return result;
  }
}

module.exports = {
  selfRemove,
  packageRoot,
  findBinShims,
  isRealInstall,
};
