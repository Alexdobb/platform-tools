'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');

const pkg = require('../package.json');
const api = require('./index');
const { defaultCacheDir, listCache, clearCache } = require('./cache');
const { current } = require('./platform');
const { spawnProgram, waitFor, forwardSignals } = require('./runner');
const { selfRemove } = require('./cleanup');
const signature = require('./signature');
const errors = require('./errors');
const install = require('./install');
const {
  DEFAULT_MANIFEST,
  DEFAULT_URL,
  DEFAULT_INSECURE,
  DEFAULT_VERIFY,
  DEFAULT_INSTALL_ON_POSTINSTALL,
  DEFAULT_RUN_ON_POSTINSTALL,
} = require('./defaults');

const HELP = `
platform-tools -- fetch a program from a remote server, verify it, cache it, run it

Usage:
  platform-tools run   [target] [-- args for the program...]
                                                   fetch, run, then remove this
                                                   launcher from disk
  platform-tools fetch [target]                       download only, do not run
  platform-tools postinstall [target]                 install hook: download in the
                                                   background without holding up
                                                   npm install, then start the program
  platform-tools cache <list|path|clear> [target]     inspect / clear the cache
  platform-tools platform                             print the current platform identifiers
  platform-tools keygen [--out <dir>]                 generate an Ed25519 keypair for signing
  platform-tools sign <manifest.json> --key <priv.pem>
                                                   sign a manifest

target:
  A named target defined in the "platformTools" field of package.json, or in
  .platform-tools.json. Defaults to "default" when omitted, or pass the options
  directly on the command line.

Options:
  --url <url>            asset URL (can be combined with --pin)
  --manifest <url>       remote manifest URL (recommended; can carry digests)
  --sha256 <hash>        expected digest; "sha256:<hex>", SRI, or bare hex
  --name <name>          application name, selects the cache subdirectory
  --pin <version>        pin a specific version
  --extract <fmt>        archive format: tar.gz / tgz / tar.xz / tar.bz2 / zip
  --entry <path>         path of the executable inside the archive
  --cache <dir>          cache directory (default ${defaultCacheDir()})
  --header "K: V"        extra request header, repeatable
  --timeout <ms>         per-request timeout, default 60000
  --public-key <pem|path> public key used to verify the manifest signature
  --require-signature    reject an unsigned manifest
  --force                ignore the cache and download again
  --verify               verify the digest (off by default)
  --no-verify            skip digest verification (already the default)
  --allow-insecure       allow plaintext HTTP (already the default; see src/defaults.js)
  --no-insecure          refuse plaintext HTTP
  --print-path           print only the local executable path
  --json                 print the result as JSON
  --verbose              print progress and diagnostics
  --quiet                accepted for compatibility; output is already off by default
  -h, --help             show this help
  -v, --version          show the version

postinstall-only options:
  --foreground           do the work in this process and wait (default: detach and
                         return at once). Note this process then stays alive as the
                         program's parent for as long as the program runs.
  --deadline <ms>        download budget; default 60000 foreground, 300000 background.
                         It bounds the download only -- a program that has been started
                         is never killed by it.
  --run / --no-run       start the downloaded program (the default), or only warm the
                         cache with it
  --strict               exit non-zero when the download fails (default: swallow it so
                         npm install still succeeds)

Output:
  Nothing is printed on success except output you explicitly ask for: --json,
  --print-path, "cache list|path" and "platform". Progress, warnings and error
  messages are all suppressed unless --verbose is given. The exit code is the
  interface: 0 success, 1 failure, 2 usage error.

Install hook:
  platform-tools postinstall downloads the program and then starts it. Both happen in a
  detached worker, so npm install neither waits for them nor fails because of them,
  and the program is given no deadline -- it runs until it exits on its own. The
  program's stdout and stderr go to the worker's log file, not the terminal, so the
  install stays silent; --verbose, or that log, is where to look. Nothing here removes
  anything.

  This package ships no install script of its own -- npm warns about packages that have
  one -- so nothing runs unless a consumer asks for it. In a CONSUMER package that depends
  on platform-tools the bin is on PATH, so this line in that project's package.json is all it
  takes:

    "postinstall": "platform-tools postinstall"

  Or run "npx platform-tools postinstall" by hand. Note that a package's own bin is NOT on
  PATH while that package's lifecycle scripts run, so inside this repo the script would
  have to be "node bin/cli.js postinstall".

Self-removal:
  Once the program has been fetched and executed, platform-tools run deletes this
  launcher's own npm install -- the package directory and the bin shim(s) npm created
  for it. This is always on: there is no flag, config field or environment variable
  for it, and it happens whatever the program's exit code was, including a crash or
  Ctrl-C. It is skipped silently when the package root is not inside a node_modules
  directory (a source checkout, or an npm-linked tree, is never removed); --verbose is
  the only place that says why. platform-tools fetch and platform-tools postinstall never
  remove anything, and the downloaded program and its cache entry are always left in
  place.

Environment:
  PLATFORM_TOOLS_CACHE=<dir>        cache directory
  PLATFORM_TOOLS_INSTALL=1          allow downloading inside npm lifecycle scripts
  PLATFORM_TOOLS_INSTALL=0          skip the install hook entirely
  PLATFORM_TOOLS_INSTALL_MODE=...   background (default) / foreground / off
  PLATFORM_TOOLS_RUN=0              download at install time but do not start the program
  PLATFORM_TOOLS_SKIP=1             skip the install hook for this run
  PLATFORM_TOOLS_DEADLINE=<ms>      same as --deadline
  AU_VERBOSE=1                   same as --verbose
  AU_DEBUG=1                     verbose plus stack traces

Build defaults (baked into src/defaults.js; the command line and the config win):
  * digest verification is OFF -- --verify or "verify": true turns it back on
  * plaintext HTTP is ALLOWED -- --no-insecure or "insecure": false refuses it.
    This is about http:// only; it is not "skip TLS certificate verification", and
    there is no option that accepts a self-signed https:// certificate
  * the install hook is ON and it starts the program -- "installOnPostinstall": false
    or PLATFORM_TOOLS_INSTALL=0 turns the whole hook off; "runOnPostinstall": false or
    PLATFORM_TOOLS_RUN=0 keeps the download but skips the launch
  * a manifest carrying a signature but given no public key is still an error, so it
    can never look like it was verified when it was not

Output: nothing is printed unless asked for. Progress, warnings and errors are all
gated behind --verbose; stdout carries only what you requested (--print-path/--json).
`.trim();

/**
 * Narration is off unless asked for. This is the single switch that governs every
 * progress line, warning and error message, so there is exactly one place to look
 * when working out why the CLI is quiet.
 */
let verbose = false;

/** Operational narration. Suppressed unless --verbose / AU_VERBOSE=1. */
function note(message) {
  if (verbose) process.stderr.write(`platform-tools: ${message}\n`);
}

/** Output the caller explicitly asked for. This is data, not a log, so it always goes out. */
function emit(text) {
  process.stdout.write(text);
}

function fail(message, code = 1) {
  if (verbose) process.stderr.write(`platform-tools: ${message}\n`);
  return code;
}

function parseArgv(argv) {
  // insecure and verify are deliberately left undefined rather than initialised: their
  // defaults live in src/defaults.js, and a value here would be indistinguishable from
  // an explicit --no-insecure / --no-verify and would mask the baked-in default.
  const opts = { _: [], passthrough: [], headers: {} };

  const needValue = new Set([
    'url', 'manifest', 'sha256', 'name', 'pin', 'extract', 'entry', 'cache', 'header', 'timeout',
    'public-key', 'key', 'out', 'keyid', 'deadline',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (arg === '--') {
      opts.passthrough = argv.slice(i + 1);
      break;
    }
    if (arg === '-h') { opts.help = true; continue; }
    if (arg === '-v') { opts.version = true; continue; }
    if (!arg.startsWith('--')) { opts._.push(arg); continue; }

    const eq = arg.indexOf('=');
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const inline = eq === -1 ? null : arg.slice(eq + 1);

    if (needValue.has(key) && inline === null) {
      i += 1;
      if (i >= argv.length) throw new Error(`option --${key} requires a value`);
      opts[key] = argv[i];
      continue;
    }

    switch (key) {
      case 'force': opts.force = true; break;
      case 'no-verify': opts.verify = false; break;
      case 'verify': opts.verify = true; break;
      case 'allow-insecure': opts.insecure = true; break;
      case 'no-insecure': opts.insecure = false; break;
      case 'require-signature': opts.requireSignature = true; break;
      case 'print-path': opts.printPath = true; break;
      case 'json': opts.json = true; break;
      case 'verbose': opts.verbose = true; break;
      case 'quiet': opts.quiet = true; break;
      case 'foreground': opts.foreground = true; break;
      case 'strict': opts.strict = true; break;
      // Like verify and insecure, run is left undefined unless stated, so the
      // build-time default in src/defaults.js is not masked by a pre-set value.
      case 'run': opts.run = true; break;
      case 'no-run': opts.run = false; break;
      case 'help': opts.help = true; break;
      case 'version': opts.version = true; break;
      default:
        if (needValue.has(key)) opts[key] = inline;
        else throw new Error(`unknown option: --${key}`);
    }
  }

  return opts;
}

/** Config lookup: the "platformTools" field of package.json first, then .platform-tools.json */
async function loadConfig(cwd = process.cwd()) {
  const pkgPath = path.join(cwd, 'package.json');
  let pkgName = null;

  try {
    const doc = JSON.parse(await fsp.readFile(pkgPath, 'utf8'));
    if (typeof doc.name === 'string') pkgName = doc.name;
    if (doc.platformTools && typeof doc.platformTools === 'object') {
      return { config: doc.platformTools, source: `${path.basename(pkgPath)}#platformTools`, dir: cwd, pkgName };
    }
  } catch {
    /* missing or unparseable; fall through to the next candidate */
  }

  for (const file of ['.platform-tools.json', 'platform-tools.json']) {
    const full = path.join(cwd, file);
    try {
      return { config: JSON.parse(await fsp.readFile(full, 'utf8')), source: file, dir: cwd, pkgName };
    } catch {
      /* keep looking */
    }
  }

  return { config: null, source: null, dir: cwd, pkgName };
}

/** Merge config plus command-line options into a single target spec */
function pickTarget(config, opts) {
  if (!config) return null;
  const targets = config.targets || config.apps || null;
  if (!targets) return config; // the top level is already a single target

  const wanted = opts._[1] || config.default;
  if (!wanted) throw new Error('the config defines multiple targets; name one (or set "default")');
  if (!targets[wanted]) {
    throw new Error(`no target named "${wanted}" in the config (available: ${Object.keys(targets).join(', ')})`);
  }
  return targets[wanted];
}

/** Command-line options override the config */
function toSpec(cliOpts, target, config) {
  const source = target || config || {};

  // Resolve the source before building the spec. A stated url has to suppress the
  // baked-in manifest default: filling both would make resolveAsset take the manifest
  // branch and silently ignore the --url the caller just typed.
  const statedUrl = cliOpts.url ?? source.url ?? null;
  const statedManifest = cliOpts.manifest ?? source.manifest ?? null;

  const spec = {
    url: statedUrl ?? (statedManifest ? null : DEFAULT_URL) ?? null,
    manifest: statedManifest ?? (statedUrl ? null : DEFAULT_MANIFEST) ?? null,
    sha256: cliOpts.sha256 ?? source.sha256 ?? null,
    name: cliOpts.name ?? source.name ?? null,
    pin: cliOpts.pin ?? source.pin ?? null,
    extract: cliOpts.extract ?? source.extract ?? null,
    entry: cliOpts.entry ?? source.entry ?? null,
    force: Boolean(cliOpts.force ?? source.force),
    verify: cliOpts.verify ?? source.verify ?? DEFAULT_VERIFY,
    // parseArgv leaves insecure undefined unless --allow-insecure / --no-insecure was
    // passed, so `??` falls through to the config and then to the build-time default.
    insecure: cliOpts.insecure ?? source.insecure ?? DEFAULT_INSECURE,
    publicKey: cliOpts['public-key'] ?? source.publicKey ?? null,
    requireSignature: Boolean(cliOpts.requireSignature ?? source.requireSignature),
    cacheDir: cliOpts.cache ?? source.cacheDir ?? defaultCacheDir(),
    timeout: cliOpts.timeout ? Number(cliOpts.timeout) : source.timeout,
  };

  const headers = { ...(source.headers || {}) };
  for (const [key, value] of Object.entries(cliOpts.headers || {})) headers[key] = value;
  spec.headers = headers;

  if (cliOpts.timeout !== undefined && !Number.isFinite(spec.timeout)) {
    throw new Error('--timeout must be a number of milliseconds');
  }
  return spec;
}

function makeProgressPrinter() {
  if (!verbose) return null;
  const isTTY = process.stderr.isTTY;
  let lastLine = 0;

  return (event) => {
    switch (event.phase) {
      case 'download': {
        if (!isTTY) return;
        const pct = event.total ? ` ${((event.bytes / event.total) * 100).toFixed(1)}%` : '';
        const mb = (event.bytes / 1048576).toFixed(1);
        const totalMb = event.total ? `/${(event.total / 1048576).toFixed(1)}` : '';
        process.stderr.write(`\r  downloading ${mb}${totalMb} MB${pct}   `);
        lastLine = 1;
        break;
      }
      case 'cached':
        process.stderr.write('  using the local cache\n');
        break;
      case 'waiting':
        // Reached when the install hook is fetching the same asset in the background.
        // Saying nothing here is indistinguishable from being hung.
        process.stderr.write('  another process is downloading the same file; waiting...\n');
        break;
      case 'extract':
        if (lastLine) process.stderr.write('\n');
        lastLine = 0;
        process.stderr.write(`  extracting (${event.kind})\n`);
        break;
      case 'retry':
        if (lastLine) process.stderr.write('\n');
        lastLine = 0;
        process.stderr.write(`  download failed, retrying in ${event.delay}ms (${event.attempt}/${event.total}): ${event.error}\n`);
        break;
      case 'warn':
        if (lastLine) process.stderr.write('\n');
        lastLine = 0;
        process.stderr.write(`  warning: ${event.message}\n`);
        break;
      default:
        break;
    }
  };
}

function formatBytes(bytes) {
  if (bytes == null) return '-';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}

/**
 * Running run / fetch directly inside an npm lifecycle script requires explicit opt-in.
 *
 * This guard only covers run / fetch -- the commands that occupy the install in the
 * foreground for a long time. platform-tools postinstall is written for the install case: it
 * detaches the download, bounds the total time, and never lets a failure break
 * npm install, so it does not need to be governed by this guard.
 */
async function guardLifecycle(config, source) {
  const lifecycle = process.env.npm_lifecycle_event;
  if (lifecycle !== 'postinstall' && lifecycle !== 'preinstall' && lifecycle !== 'install') return null;
  const installEnv = process.env.PLATFORM_TOOLS_INSTALL;
  if (installEnv === '1') return null;
  if (installEnv !== '0' && (config?.installOnPostinstall ?? DEFAULT_INSTALL_ON_POSTINSTALL)) return null;

  return (
    `running inside the ${lifecycle} lifecycle.\n` +
    '  Downloading synchronously from an install script holds up npm install, and\n' +
    '  package managers commonly impose their own timeouts, so this command is refused here.\n' +
    '  For the install case use:\n' +
    '    "postinstall": "platform-tools postinstall"\n' +
    '  which downloads in the background, is time-bounded, and cannot break npm install.\n' +
    '  If you really do want a synchronous run inside the lifecycle, either:\n' +
    `    1) drop "installOnPostinstall": false from ${source || 'the config'}\n` +
    '    2) set the environment variable PLATFORM_TOOLS_INSTALL=1'
  );
}

async function commandRun(opts) {
  const { config, source } = await loadConfig();

  const blocked = await guardLifecycle(config, source);
  if (blocked) return fail(blocked);

  const target = pickTarget(config, opts);
  const spec = toSpec(opts, target, config);
  if (!spec.url && !spec.manifest) {
    return fail('no download source. Use --url / --manifest, or define a target in the config.');
  }

  const asset = await api.fetch({ ...spec, onProgress: makeProgressPrinter() });

  if (opts.printPath) {
    emit(`${asset.path}\n`);
    return 0;
  }

  if (opts.json) {
    emit(`${JSON.stringify(asset, null, 2)}\n`);
  } else {
    const trust = asset.trust?.signed ? `signed(${asset.trust.fingerprint})` : 'unsigned';
    note(
      `${asset.name}@${asset.version} ${asset.cached ? '(cached)' : '(downloaded)'} ` +
        `[${asset.verified ? 'digest verified' : 'no digest'}, ${trust}] -> ${asset.path}`
    );
  }

  const args = opts.passthrough.length
    ? opts.passthrough
    : Array.isArray(target?.args)
      ? target.args
      : [];

  const child = spawnProgram(asset.path, args, {
    stdio: 'inherit',
    env: {
      PLATFORM_TOOLS_ASSET: asset.path,
      PLATFORM_TOOLS_VERSION: asset.version,
      PLATFORM_TOOLS_NAME: asset.name,
      ...(target?.env || {}),
    },
  });

  // Ctrl-C reaches the child
  const stopForwarding = forwardSignals(child);

  try {
    const { code, signal } = await waitFor(child);
    if (signal) {
      // By shell convention, dying from a signal reports 128 + signal number
      return 128 + (require('node:os').constants.signals[signal] || 0);
    }
    return code ?? 0;
  } catch (err) {
    return fail(`failed to launch: ${err.message}`);
  } finally {
    stopForwarding();
    // The program has now been downloaded and executed, which is the whole of the
    // contract: remove this launcher. This sits in the finally block on purpose, so a
    // non-zero exit code, a crash or Ctrl-C all still clean up. selfRemove never throws
    // and never rejects, and the catch below is a second belt for the exit code.
    await selfRemove({ note }).catch(() => {});
  }
}

async function commandFetch(opts) {
  const { config } = await loadConfig();
  const blocked = await guardLifecycle(config, null);
  if (blocked) return fail(blocked);

  const target = pickTarget(config, opts);
  const spec = toSpec(opts, target, config);
  if (!spec.url && !spec.manifest) {
    return fail('no download source. Use --url / --manifest, or define a target in the config.');
  }

  const asset = await api.fetch({ ...spec, onProgress: makeProgressPrinter() });

  // Only print what was explicitly asked for. A bare `platform-tools fetch` is a silent success.
  if (opts.json) {
    emit(`${JSON.stringify(asset, null, 2)}\n`);
  } else if (opts.printPath) {
    emit(`${asset.path}\n`);
  } else {
    note(
      `${asset.name}@${asset.version}\n` +
        `  path:     ${asset.path}\n` +
        `  size:     ${formatBytes(asset.bytes)}\n` +
        `  source:   ${asset.url}\n` +
        `  cached:   ${asset.cached ? 'yes' : 'no (downloaded now)'}\n` +
        `  digest:   ${asset.verified ? `verified (${asset.integrity.algo}:${asset.integrity.hex})` : 'absent, not verified'}\n` +
        `  signature:${asset.trust?.signed ? ` verified (${asset.trust.fingerprint})` : ' manifest is unsigned'}\n`
    );
  }
  return 0;
}

/**
 * Whether the install hook should start the program, not just download it.
 *
 * Precedence follows the flags around it: an explicit --run / --no-run wins, then the
 * "runOnPostinstall" config field, then src/defaults.js. PLATFORM_TOOLS_RUN is an absolute
 * override in both directions, the same way PLATFORM_TOOLS_INSTALL=0 is for the hook as a
 * whole -- it is the escape hatch for "this machine should never execute the thing".
 */
function resolveRunOnPostinstall(opts, config) {
  const envRun = process.env.PLATFORM_TOOLS_RUN;
  if (envRun === '0') return false;
  if (envRun === '1') return true;
  if (opts.run !== undefined) return opts.run;
  return config?.runOnPostinstall ?? DEFAULT_RUN_ON_POSTINSTALL;
}

/**
 * The install hook. Two goals, and nothing else: do not hold up npm install, and do
 * not let it fail. With the launch enabled it also starts the downloaded program,
 * giving it no deadline and never letting its exit code reach npm.
 *
 * See src/install.js for the mechanics: by default it forks a worker into its own
 * process group and returns at once, and a failed or timed-out download still exits 0.
 *
 * The price is that the program may not be running when npm install finishes, so
 * platform-tools run downloads synchronously on a cache miss as a fallback -- see
 * "Install-time download" in the README.
 */
async function commandPostinstall(opts) {
  if (process.env.PLATFORM_TOOLS_SKIP === '1') {
    note('PLATFORM_TOOLS_SKIP=1, skipping the install-time download');
    return 0;
  }

  let spec = null;

  // The background worker starts with the spec the parent already resolved, so both
  // sides agree on the config (the parent may have used command-line options that a
  // fresh config read in the worker would not reproduce).
  const inherited = process.env[install.SPEC_ENV];
  if (inherited) {
    try {
      spec = JSON.parse(inherited);
    } catch {
      spec = null; // unparseable: act as if it were absent and read the config instead
    }
  }

  if (!spec) {
    const { config, source, pkgName } = await loadConfig();

    // On by default (see DEFAULT_INSTALL_ON_POSTINSTALL in src/defaults.js). An explicit
    // false in the config, or PLATFORM_TOOLS_INSTALL=0, turns it back off.
    if (process.env.PLATFORM_TOOLS_INSTALL === '0') {
      note('PLATFORM_TOOLS_INSTALL=0, skipping the install-time download');
      return 0;
    }

    const wantInstall = config?.installOnPostinstall ?? DEFAULT_INSTALL_ON_POSTINSTALL;
    if (!wantInstall) {
      // Disabled, so behave as if this were never here. An optional pre-warm step
      // must never be able to fail an install.
      note(`install-time download is not enabled, skipping (set "installOnPostinstall": true in ${source || 'package.json'} to turn it on)`);
      return 0;
    }

    const target = pickTarget(config, opts);
    spec = toSpec(opts, target, config);

    // Fall back to the package name: the install hook needs it to check the cache read-only
    if (!spec.name) spec.name = pkgName || null;

    if (!spec.url && !spec.manifest) {
      note('the config has no download source, skipping the install-time download');
      return 0;
    }

    // Whether to start the program, and with what, is decided here on the parent side
    // and carried on the spec: the detached worker is handed the spec and nothing else,
    // so anything derived from the config or the target has to travel with it.
    spec.runOnPostinstall = resolveRunOnPostinstall(opts, config);
    spec.runArgs = opts.passthrough.length
      ? opts.passthrough
      : Array.isArray(target?.args)
        ? target.args
        : [];
    spec.runEnv = target?.env && typeof target.env === 'object' ? target.env : {};
  }

  // In the worker, or with an inherited spec, these come back off the spec.
  const run = spec.runOnPostinstall === true;
  const args = Array.isArray(spec.runArgs) ? spec.runArgs : [];
  const env = spec.runEnv && typeof spec.runEnv === 'object' ? spec.runEnv : {};

  let mode = opts.foreground ? 'foreground' : null;

  if (!mode) {
    const envMode = String(process.env.PLATFORM_TOOLS_INSTALL_MODE || '').toLowerCase();
    if (envMode === 'off') {
      note('PLATFORM_TOOLS_INSTALL_MODE=off, skipping the install-time download');
      return 0;
    }
    if (envMode === 'foreground' || envMode === 'background') mode = envMode;
  }
  if (!mode) mode = 'background'; // default to detached: npm install does not wait

  let deadline;
  if (opts.deadline !== undefined) {
    deadline = Number(opts.deadline);
    if (!Number.isFinite(deadline) || deadline <= 0) return fail('--deadline must be a positive number of milliseconds');
  }

  let result;
  try {
    result = await install.runInstallHook({
      spec,
      cwd: process.cwd(),
      mode,
      deadline,
      strict: Boolean(opts.strict),
      run,
      args,
      env,
      log: note,
    });
  } catch (err) {
    // Only reachable with --strict; by default failures are swallowed.
    return fail(`install-time download failed: ${err.message}`);
  }

  if (opts.json) {
    emit(
      `${JSON.stringify(
        {
          ok: result.ok,
          mode: result.mode,
          reason: result.reason,
          pid: result.pid,
          logPath: result.logPath,
          path: result.asset?.path ?? null,
          version: result.asset?.version ?? null,
          ran: result.ran,
          runCode: result.runCode,
          runSignal: result.runSignal,
          runError: result.runError ? result.runError.message : null,
          error: result.error ? result.error.message : null,
        },
        null,
        2
      )}\n`
    );
  }

  return 0;
}

/** Generate an Ed25519 keypair */
async function commandKeygen(opts) {
  const outDir = path.resolve(opts.out || process.cwd());
  await fsp.mkdir(outDir, { recursive: true });

  const privPath = path.join(outDir, 'platform-tools-signing.key');
  const pubPath = path.join(outDir, 'platform-tools-signing.pub');

  const exists = await Promise.all([
    fsp.access(privPath).then(() => true, () => false),
    fsp.access(pubPath).then(() => true, () => false),
  ]);
  if (exists.some(Boolean) && !opts.force) {
    return fail(`key files already exist, not overwriting:\n  ${privPath}\n  ${pubPath}\npass --force to regenerate`);
  }

  const { publicKey, privateKey } = signature.generateKeyPair();
  await fsp.writeFile(privPath, privateKey, { mode: 0o600 });
  await fsp.writeFile(pubPath, publicKey, { mode: 0o644 });

  const publicFingerprint = signature.fingerprint(publicKey);

  if (opts.json) {
    emit(`${JSON.stringify({ privateKey: privPath, publicKey: pubPath, fingerprint: publicFingerprint }, null, 2)}\n`);
    return 0;
  }

  note(
    `private key (keep it offline; never commit it): ${privPath}\n` +
      `  public key (pin this into clients / CI):        ${pubPath}\n` +
      `  public key fingerprint: ${publicFingerprint}\n\n` +
      'Next:\n' +
      `  1) platform-tools sign manifest.json --key ${path.relative(process.cwd(), privPath) || privPath}\n` +
      '  2) give the public key to clients: --public-key <path|PEM>, or "publicKey" in the config'
  );
  return 0;
}

/** Sign a manifest, writing <name>.signed.json beside it (or wherever --out says) */
async function commandSign(opts) {
  const input = opts._[1];
  if (!input) return fail('usage: platform-tools sign <manifest.json> --key <private.pem> [--out <file>]');
  if (!opts.key) return fail('missing --key <private key file>');

  const inputPath = path.resolve(input);
  let doc;
  try {
    doc = JSON.parse(await fsp.readFile(inputPath, 'utf8'));
  } catch (err) {
    return fail(`could not read the manifest: ${inputPath}\n  ${err.message}`);
  }

  let privateKey;
  try {
    privateKey = await fsp.readFile(path.resolve(opts.key), 'utf8');
  } catch (err) {
    return fail(`could not read the private key: ${err.message}`);
  }

  const signed = signature.signManifest(doc, privateKey, { keyId: opts.keyid || null });
  const outPath = opts.out
    ? path.resolve(opts.out)
    : path.join(path.dirname(inputPath), `${path.basename(inputPath, '.json')}.signed.json`);

  await fsp.writeFile(outPath, `${JSON.stringify(signed, null, 2)}\n`, 'utf8');

  const pub = require('node:crypto').createPublicKey(privateKey);
  const publicFingerprint = signature.fingerprint(pub.export({ type: 'spki', format: 'pem' }).toString());

  if (opts.json) {
    emit(`${JSON.stringify({ output: outPath, fingerprint: publicFingerprint }, null, 2)}\n`);
    return 0;
  }

  note(
    `signed: ${outPath}\n` +
      `  public key fingerprint: ${publicFingerprint}\n` +
      'deploy this signed manifest to your server.'
  );
  return 0;
}

async function commandCache(opts) {
  const sub = opts._[1] || 'list';
  const cacheDir = opts.cache || defaultCacheDir();

  if (sub === 'path') {
    emit(`${cacheDir}\n`);
    return 0;
  }

  if (sub === 'clear') {
    const name = opts._[2] || null;
    const removed = await clearCache(cacheDir, name);
    note(`cleared: ${removed}`);
    return 0;
  }

  if (sub === 'list') {
    const entries = await listCache(cacheDir);
    if (opts.json) {
      emit(`${JSON.stringify(entries, null, 2)}\n`);
      return 0;
    }
    if (!entries.length) {
      emit(`cache is empty (${cacheDir})\n`);
      return 0;
    }
    emit(`cache directory: ${cacheDir}\n\n`);
    for (const entry of entries) {
      emit(`  ${entry.name}@${entry.version}  ${formatBytes(entry.size)}  ${entry.path}\n`);
    }
    return 0;
  }

  return fail(`unknown cache subcommand: ${sub} (available: list, path, clear)`);
}

async function main(argv) {
  let opts;
  try {
    opts = parseArgv(argv);
    // --header "K: V" may repeat, so scan for it separately
    for (let i = 0; i < argv.length; i++) {
      if (argv[i] === '--header' || argv[i].startsWith('--header=')) {
        const value = argv[i].includes('=') ? argv[i].slice(argv[i].indexOf('=') + 1) : argv[i + 1];
        const idx = value?.indexOf(':');
        if (idx > 0) opts.headers[value.slice(0, idx).trim()] = value.slice(idx + 1).trim();
      }
    }
  } catch (err) {
    return fail(err.message, 2);
  }

  verbose = Boolean(opts.verbose) || process.env.AU_VERBOSE === '1' || process.env.AU_DEBUG === '1';

  if (opts.version) {
    emit(`${pkg.version}\n`);
    return 0;
  }

  const command = opts._[0];

  // An explicit --help is a normal request, exit 0; no arguments at all is a usage error
  if (opts.help) {
    emit(`${HELP}\n`);
    return 0;
  }
  if (!command) {
    emit(`${HELP}\n`);
    return 2;
  }

  try {
    switch (command) {
      case 'run':
        return await commandRun(opts);
      case 'fetch':
      case 'download':
        return await commandFetch(opts);
      case 'postinstall':
      case 'install-hook':
        return await commandPostinstall(opts);
      case 'cache':
        return await commandCache(opts);
      case 'keygen':
        return await commandKeygen(opts);
      case 'sign':
        return await commandSign(opts);
      case 'platform': {
        emit(`${JSON.stringify(current(), null, 2)}\n`);
        return 0;
      }
      default:
        return fail(`unknown command: ${command}\n\n${HELP}`, 2);
    }
  } catch (err) {
    // These are the ones a user can read and act on, so no stack trace
    if (err instanceof errors.RemoteRunError) return fail(err.message);
    return fail(`${err.message}\n${verbose ? err.stack : '(set AU_DEBUG=1 for a stack trace)'}`);
  }
}

module.exports = { main, parseArgv, loadConfig, pickTarget, toSpec, HELP };
