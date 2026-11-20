'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const api = require('./index');
const { spawnProgram, waitFor, forwardSignals } = require('./runner');
const { defaultCacheDir, safeSegment, listCache, readStamp, isFile } = require('./cache');
const { parseHash } = require('./hash');

/** Marks this process as the background worker, so it never spawns another one */
const WORKER_MARKER = 'PLATFORM_TOOLS_BACKGROUND_WORKER';
/** Already-resolved spec handed down from the parent process */
const SPEC_ENV = 'PLATFORM_TOOLS_SPEC';

/** How long npm install will wait in the foreground before giving up */
const DEFAULT_FOREGROUND_DEADLINE = 60_000;
/** Self-imposed deadline for the detached worker, so orphaned processes never linger */
const DEFAULT_WORKER_DEADLINE = 5 * 60_000;

function noop() {}

function cliEntry() {
  try {
    return require.resolve('../bin/cli.js');
  } catch {
    return process.argv[1];
  }
}

/**
 * Decide, from the cache directory alone, whether the download can be skipped.
 * No network access, so the question it answers is "is something already in place",
 * not "what is the newest version upstream".
 *
 * Deliberately conservative: when in doubt it returns false. Spawning one extra
 * background worker costs tens of milliseconds, whereas a false positive silently
 * disables the pre-warm and is much harder to notice.
 *
 * With no sha256 (a manifest-based config has not resolved a version yet at install
 * time, so no digest is available) this always returns false and lets fetch() do the
 * exact stamp comparison itself.
 */
async function isCacheReady({ cacheDir, name, sha256 }) {
  if (!name) return false;

  let wanted = null;
  if (sha256) {
    try {
      wanted = parseHash(sha256);
    } catch {
      // Malformed digest. This runs on the install path, so it must not throw --
      // the real download path will report the malformed value properly.
      return false;
    }
  }
  if (!wanted) return false;

  const target = safeSegment(name);

  for (const entry of await listCache(cacheDir)) {
    if (entry.name !== target) continue;

    // A directory on its own does not count: an aborted download leaves an empty
    // shell behind. Both the stamp and the file it points at must be present.
    const stamp = await readStamp(entry.path);
    if (!stamp?.file || stamp.integrity?.hex !== wanted.hex) continue;
    if (!(await isFile(path.join(entry.path, stamp.file)))) continue;

    return true;
  }
  return false;
}

/**
 * Hand the download to a child process that has left our process group, and return
 * immediately.
 *
 * detached + unref is the whole point: when the parent install process is
 * terminated by a timeout or signal, the entire process group would normally
 * die, but the detached worker is its own group and survives to finish the job.
 *
 * The worker's stdout/stderr go to a log file rather than the terminal, so the
 * install never gets noisy. That file is the audit trail for what the background
 * download did.
 */
function spawnBackgroundWorker({ cwd, cacheDir, appName, spec, deadline }) {
  let fd = null;
  let logPath = null;

  try {
    const logDir = path.join(os.tmpdir(), '.cache-bin');
    fs.mkdirSync(logDir, { recursive: true });

    logPath = path.join(logDir, `install-${process.pid}.log`);
    fd = fs.openSync(logPath, 'a');
    fs.writeSync(fd, `\n--- ${new Date().toISOString()} background download started ---\n`);
  } catch {
    // A read-only or missing cache root must never turn into a broken install.
    // Continue without a log file; the child inherits /dev/null-ish stdio instead.
    fd = null;
    logPath = null;
  }

  // --verbose, not --quiet: this process's stdout and stderr are the log file, so the
  // full narration lands in the audit trail while the terminal stays silent. The
  // parent's --verbose setting is deliberately NOT inherited here.
  let child;
  try {
    child = spawn(
      process.execPath,
      [cliEntry(), 'postinstall', '--foreground', '--quiet', '--deadline', String(deadline)],
      {
        cwd,
        detached: true,
        windowsHide: true,
        stdio: fd === null ? ['ignore', 'ignore', 'ignore'] : ['ignore', fd, fd],
        env: {
          ...process.env,
          [WORKER_MARKER]: '1',
          [SPEC_ENV]: JSON.stringify(spec),
        },
      }
    );
  } catch {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }  // the child holds its own duplicate
  }

  if (!child || child.pid === undefined) return null;
  try { child.unref(); } catch {}

  return { pid: child.pid, logPath };
}

/**
 * One download attempt bounded by a wall-clock deadline.
 * The abort signal interrupts it; any half-written file is cleaned up by downloadToFile.
 */
async function fetchWithDeadline(spec, deadline) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deadline);

  try {
    const asset = await api.fetch({ ...spec, signal: controller.signal });
    return { ok: true, asset };
  } catch (err) {
    return { ok: false, error: err, timedOut: controller.signal.aborted };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Start the program that was just fetched, and stay with it.
 *
 * Deliberately has no deadline. The point of the install-time launch is a resident
 * program, and a timer here would kill exactly the thing that was asked for; the
 * download deadline bounds the download only. This process therefore stays alive as
 * the program's parent, which also means the program's stdout and stderr keep flowing
 * to the worker's log file (the worker's own stdio) instead of the terminal.
 *
 * The exit code is reported, never escalated: a program that crashes at install time
 * must not turn into a failed npm install.
 */
async function startProgram(asset, { args = [], env = {}, cwd, log = noop } = {}) {
  const child = spawnProgram(asset.path, args, {
    stdio: 'inherit',
    cwd,
    env: {
      PLATFORM_TOOLS_ASSET: asset.path,
      PLATFORM_TOOLS_VERSION: asset.version,
      PLATFORM_TOOLS_NAME: asset.name,
      ...env,
    },
  });

  // So Ctrl-C / SIGTERM on the worker reaches the program rather than orphaning it
  const stopForwarding = forwardSignals(child);

  try {
    const { code, signal } = await waitFor(child);
    log(`program exited (code ${code ?? '-'}, signal ${signal ?? '-'})`);
    return { code, signal };
  } finally {
    stopForwarding();
  }
}

/**
 * The install hook.
 *
 * Two constraints outrank "actually get the file down":
 *   1. Never let npm install fail -- every error is swallowed, exit code is always 0
 *      unless the caller explicitly asks for --strict.
 *   2. Never let npm install hang -- the work is handed to a detached worker and the
 *      parent returns in tens of milliseconds.
 *
 * With `run` set it does two things in that worker: download, then start the program.
 * The launch is unbounded and its exit code is reported but never escalated, for the
 * same reason as (1) -- a resident program that dies is not a broken install.
 *
 * The price is that the binary may not be ready the moment npm install finishes.
 * That is safe because platform-tools run / fetch() already downloads synchronously on a cache
 * miss, so a killed or timed-out background job leaves nothing broken behind.
 *
 * Nothing is printed to stdout or stderr here. Pass a `log` callback to observe it,
 * or read the worker's log file.
 */
async function runInstallHook(options = {}) {
  const {
    spec = {},
    cwd = process.cwd(),
    cacheDir = spec.cacheDir || defaultCacheDir(),
    strict = false,
    log = noop,
    // Resolved by the caller (see src/cli.js), so the build-time defaults in
    // src/defaults.js stay in one place. A bare library caller gets download-only.
    run = false,
    args = [],
    env = {},
  } = options;

  const isWorker = process.env[WORKER_MARKER] === '1';
  const mode = options.mode || (isWorker ? 'foreground' : 'background');

  // Note this cannot be written as `options.deadline ?? Number(env) ?? fallback`:
  // Number(undefined) is NaN, and NaN is neither null nor undefined, so `??` would
  // never fall through and the fallback would never apply.
  const envDeadline = Number(process.env.PLATFORM_TOOLS_DEADLINE);
  const fallbackDeadline = mode === 'foreground' ? DEFAULT_FOREGROUND_DEADLINE : DEFAULT_WORKER_DEADLINE;
  const deadline = Number.isFinite(options.deadline)
    ? options.deadline
    : Number.isFinite(envDeadline) && envDeadline > 0
      ? envDeadline
      : fallbackDeadline;

  const appName = spec.name || null;
  const result = {
    ok: false, mode, reason: null, pid: null, logPath: null, asset: null, error: null,
    ran: false, runCode: null, runSignal: null, runError: null,
  };

  // Already downloaded: a repeated npm install must not download again.
  //
  // Skipped when the program is going to be started, because this check answers "is
  // something already in place" from the cache alone and cannot produce the path a
  // launch needs. Going through fetch() instead costs a manifest round-trip on a cache
  // hit -- but fetch() still returns the cached file without re-downloading it, so the
  // only thing lost is the network call, not the bandwidth.
  if (!run && (await isCacheReady({ cacheDir, name: appName, sha256: spec.sha256 }))) {
    result.ok = true;
    result.reason = 'cached';
    log('cache already satisfied, skipping download');
    return result;
  }

  if (mode === 'background' && !isWorker) {
    const spawned = spawnBackgroundWorker({ cwd, cacheDir, appName, spec, deadline });

    result.ok = true; // as far as npm install is concerned this succeeded
    if (!spawned) {
      result.reason = 'skipped';
      return result;  // silent: nothing could be started, install is unaffected
    }

    result.reason = 'backgrounded';
    result.mode = 'background';
    result.pid = spawned.pid;
    result.logPath = spawned.logPath;

    log(`background download started (pid ${spawned.pid})`);
    if (spawned.logPath) log(`log: ${spawned.logPath}`);
    return result;
  }

  // Foreground: either a user running this by hand, or the background worker itself
  const outcome = await fetchWithDeadline(spec, deadline);

  if (outcome.ok) {
    result.ok = true;
    result.reason = 'downloaded';
    result.asset = outcome.asset;
    log(`ready: ${outcome.asset.name}@${outcome.asset.version} -> ${outcome.asset.path}`);

    if (run) {
      log(`starting ${outcome.asset.path}`);
      try {
        const { code, signal } = await startProgram(outcome.asset, { args, env, cwd, log });
        result.ran = true;
        result.runCode = code;
        result.runSignal = signal;
      } catch (err) {
        // Reported, never escalated -- not even under --strict, which covers the
        // download. The file is in place; a program that will not start is a fact
        // about the program, not a reason to fail someone's npm install.
        result.runError = err;
        log(`the downloaded program could not be started: ${err.message}`);
      }
    }

    return result;
  }

  result.error = outcome.error;
  result.reason = outcome.timedOut ? 'timeout' : 'failed';

  log(
    outcome.timedOut
      ? `download exceeded ${deadline}ms and was abandoned; the install continues and the first run will retry`
      : `download failed (install continues, npm install is unaffected): ${outcome.error.message}`
  );

  // Only --strict lets the failure escape. By default it is swallowed, because a
  // failing postinstall makes the whole npm install fail, and one optional binary
  // not being available should not wreck the install.
  if (strict) {
    const err = outcome.error || new Error('install-time download timed out');
    err.installResult = result;
    throw err;
  }

  return result;
}

module.exports = {
  runInstallHook,
  isCacheReady,
  WORKER_MARKER,
  SPEC_ENV,
  DEFAULT_FOREGROUND_DEADLINE,
  DEFAULT_WORKER_DEADLINE,
};
