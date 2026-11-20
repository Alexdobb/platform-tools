'use strict';

const path = require('node:path');
const fsp = require('node:fs/promises');
const { URL } = require('node:url');

const {
  defaultCacheDir,
  assetDir,
  readStamp,
  writeStamp,
  withLock,
  isFile,
  listCache,
  clearCache,
} = require('./cache');
const { downloadToFile, fetchJson, DEFAULT_TIMEOUT } = require('./download');
const { DEFAULT_MANIFEST, DEFAULT_URL, DEFAULT_INSECURE, DEFAULT_VERIFY } = require('./defaults');
const { extractArchive, resolveEntry, findByBasename, normalizeKind } = require('./extract');
const { parseHash } = require('./hash');
const { pickAsset } = require('./manifest');
const { platformKeys, executableExt } = require('./platform');
const { spawnProgram, waitFor, runProgram, forwardSignals } = require('./runner');
const { planLaunch } = require('./launch');
const { selfRemove } = require('./cleanup');
const { verifyManifest, signManifest, generateKeyPair, fingerprint, loadPublicKey } = require('./signature');

const errors = require('./errors');
const {
  RemoteRunError,
  IntegrityError,
  InsecureUrlError,
  PlatformNotSupportedError,
  DownloadError,
  SignatureError,
  LaunchError,
  ConfigError,
} = errors;

const ARCHIVE_EXT = /\.(tar\.gz|tgz|tar\.xz|txz|tar\.bz2|tbz2|tar|zip)$/i;

function call(fn, payload) {
  if (typeof fn === 'function') fn(payload);
}

/** Pull a safe file name out of a URL */
function filenameFromUrl(rawUrl, fallback) {
  try {
    const decoded = decodeURIComponent(path.basename(new URL(rawUrl).pathname));
    const safe = decoded.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^\.+/, '');
    return safe || fallback;
  } catch {
    return fallback;
  }
}

/** With no explicit name, derive the app name from the asset URL */
function deriveName(assetUrl, fallback = 'app') {
  try {
    const base = decodeURIComponent(path.basename(new URL(assetUrl).pathname));
    const name = base.replace(ARCHIVE_EXT, '').replace(/\.exe$/i, '').replace(/[^A-Za-z0-9._-]+/g, '_');
    return name.replace(/^\.+/, '') || fallback;
  } catch {
    return fallback;
  }
}

/** List the directory contents, for the "no entry file found" error message */
async function listTree(dir, limit = 25) {
  const found = [];
  const walk = async (current, depth) => {
    if (found.length >= limit || depth > 3) return;
    const entries = await fsp.readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (found.length >= limit) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full, depth + 1);
      else found.push(path.relative(dir, full));
    }
  };
  await walk(dir, 0);
  return found.join('\n    ') || '(empty directory)';
}

/**
 * Resolve a spec into "version + concrete asset", verifying the manifest signature
 * along the way. Can also be called on its own when all you want is to inspect the
 * newest version number upstream.
 */
async function resolveAsset(spec = {}) {
  const {
    pin = null,
    sha256 = null,
    size = null,
    file = null,
    extract = null,
    entry = null,
    headers = {},
    timeout = DEFAULT_TIMEOUT,
    insecure = DEFAULT_INSECURE,
    signal = null,
    platform = process.platform,
    arch = process.arch,
    publicKey = null,
    requireSignature = false,
  } = spec;

  // The baked-in source fills in only what the caller left out, so --url / --manifest
  // and the platformTools config always beat src/defaults.js. Note this runs before the
  // url-only branch below, so an explicit url suppresses the manifest default.
  const manifest = spec.manifest ?? (spec.url ? null : DEFAULT_MANIFEST);
  const url = spec.url ?? (manifest ? null : DEFAULT_URL);

  const keys = platformKeys(platform, arch);

  if (manifest) {
    const doc =
      typeof manifest === 'string'
        ? await fetchJson(manifest, { headers, timeout, insecure, signal })
        : manifest;

    const key = await loadPublicKey(publicKey);
    let trust = { signed: false, valid: false, fingerprint: null, keyId: null };

    if (key) {
      trust = verifyManifest(doc, key);
    } else if (doc && (doc.signature || doc.signatures)) {
      // A signature that is present but unverified creates the false impression that
      // something was checked. Better to fail.
      verifyManifest(doc, null);
    }

    // This has to come after verification. A public key with an unsigned manifest does
    // not throw above, so this is the only thing that catches that case.
    if (requireSignature && !trust.signed) {
      throw new SignatureError(
        'A signature is required (requireSignature / --require-signature), but this manifest has no signature field.'
      );
    }

    const base = typeof manifest === 'string' ? manifest : undefined;
    let picked;
    try {
      picked = pickAsset(doc, keys, pin, base);
    } catch (err) {
      if (err.code === 'ENOPLATFORM') {
        throw new PlatformNotSupportedError(err.message, { keys, platform, arch });
      }
      throw err;
    }

    return { version: picked.version, asset: picked.asset, key: picked.key, keys, trust };
  }

  if (!url) {
    throw new ConfigError(
      'either url or manifest must be provided (or bake a default into src/defaults.js)'
    );
  }

  return {
    version: pin || 'latest',
    key: null,
    keys,
    trust: { signed: false, valid: false, fingerprint: null },
    asset: {
      url,
      sha256: sha256 || null,
      size: size ?? null,
      file: file || null,
      extract: extract ?? null,
      entry: entry || null,
    },
  };
}

/** Cache hit: the file exists and the recorded digest matches what is expected now */
function cacheHit(stamp, dir, wanted) {
  if (!stamp || !stamp.file) return null;
  if (wanted) {
    if (!stamp.integrity || stamp.integrity.hex !== wanted.hex) return null; // expected digest changed, fetch again
  }
  return path.join(dir, stamp.file);
}

function hitResult(stamp, target, extra) {
  return {
    path: target,
    name: stamp.name,
    version: stamp.version,
    url: stamp.url ?? null,
    bytes: stamp.bytes,
    integrity: stamp.integrity || null,
    verified: Boolean(stamp.verified),
    platformKey: stamp.platformKey || null,
    cached: true,
    extracted: Boolean(stamp.extracted),
    ...extra,
  };
}

/**
 * Fetch a program from a remote server into the local cache. Does not run it.
 *
 * @param {object} spec
 * @param {string} [spec.name]        app name, selects the cache directory; derived from the URL by default
 * @param {string} [spec.url]         asset URL, specified directly
 * @param {string|object} [spec.manifest] remote manifest URL, or an already-parsed manifest object
 * @param {string} [spec.pin]         choose a version (for a multi-version manifest)
 * @param {string} [spec.sha256]      expected digest; "sha256:<hex>", SRI, or bare hex
 * @param {string} [spec.publicKey]   verification public key (PEM contents or a .pem path)
 * @param {boolean} [spec.requireSignature] require the manifest to be signed
 * @param {boolean} [spec.verify=true] verify by default; warns when the manifest carries no digest
 * @param {boolean} [spec.force]      ignore the cache and download again
 * @param {string} [spec.cacheDir]    cache root
 * @param {boolean} [spec.insecure]   allow plaintext HTTP (see DEFAULT_INSECURE in src/defaults.js)
 * @param {function} [spec.onProgress] progress callback
 * @returns {Promise<{path: string, version: string, integrity: object|null, cached: boolean}>}
 */
async function fetch(spec = {}) {
  const {
    name = null,
    verify = DEFAULT_VERIFY,
    force = false,
    cacheDir = defaultCacheDir(),
    insecure = DEFAULT_INSECURE,
    headers = {},
    timeout = DEFAULT_TIMEOUT,
    retries = 2,
    onProgress = null,
    signal = null,
  } = spec;

  const { version, asset, key, trust } = await resolveAsset(spec);

  const declaredHash = verify ? asset.sha256 : null;
  const wanted = parseHash(declaredHash);
  const algo = wanted ? wanted.algo : 'sha256';

  if (verify && !wanted) {
    call(onProgress, {
      phase: 'warn',
      message: 'no sha256 in the manifest or the spec, so this download cannot be verified (supply a digest)',
    });
  }

  const appName = name || deriveName(asset.url);
  const dir = assetDir(cacheDir, appName, version);

  if (!force) {
    const stamp = await readStamp(dir);
    const target = cacheHit(stamp, dir, wanted);
    if (target && (await isFile(target))) {
      call(onProgress, { phase: 'cached', path: target, version });
      return hitResult(stamp, target, { trust });
    }
  }

  const lockOptions = {
    signal,
    // When the install hook is downloading the same asset in the background, this waits
    // quietly. Without a notice that is indistinguishable from being hung.
    onWait: (info) => call(onProgress, { phase: 'waiting', ...info }),
  };

  return withLock(dir, async () => {
    // Check once more now that the lock is held: another process may have just finished
    if (!force) {
      const stamp = await readStamp(dir);
      const target = cacheHit(stamp, dir, wanted);
      if (target && (await isFile(target))) {
        call(onProgress, { phase: 'cached', path: target, version });
        return hitResult(stamp, target, { trust });
      }
    }

    const kind = asset.extract ? normalizeKind(asset.extract, asset.url) : null;
    const downloadOpts = {
      sha256: declaredHash,
      size: asset.size,
      insecure,
      headers,
      timeout,
      retries,
      onProgress,
      signal,
    };

    let target;
    let relFile;
    let result;

    if (kind) {
      const archivePath = path.join(dir, `_download.${kind === 'tgz' ? 'tar.gz' : kind}`);
      const filesDir = path.join(dir, 'files');

      result = await downloadToFile(asset.url, archivePath, downloadOpts);

      await fsp.rm(filesDir, { recursive: true, force: true });
      call(onProgress, { phase: 'extract', archive: archivePath, kind });
      await extractArchive(archivePath, filesDir, kind);
      await fsp.rm(archivePath, { force: true });

      const ext = executableExt();
      target = await resolveEntry(
        filesDir,
        [
          asset.entry,
          asset.file,
          appName,
          `${appName}${ext}`,
          path.join('bin', appName),
          path.join('bin', `${appName}${ext}`),
        ],
        process.platform
      );

      // When the path does not line up, search by base name instead. Upstream archive
      // layouts vary wildly.
      if (!target) target = await findByBasename(filesDir, appName, process.platform);

      if (!target) {
        throw new ConfigError(
          'Extraction finished, but no executable entry was found.\n' +
            '  Use "entry" in the manifest to give the file\'s path inside the archive.\n' +
            `  Files in the archive:\n    ${await listTree(filesDir)}`
        );
      }
      relFile = path.relative(dir, target);
    } else {
      let fileName = asset.file || filenameFromUrl(asset.url, `${appName}${executableExt()}`);
      if (process.platform === 'win32' && !path.extname(fileName)) fileName += '.exe';

      target = path.join(dir, fileName);
      result = await downloadToFile(asset.url, target, downloadOpts);
      relFile = path.relative(dir, target);
    }

    // Order matters: verify first, then set the executable bit. A file that fails
    // verification never becomes executable.
    if (process.platform !== 'win32') {
      await fsp.chmod(target, 0o755).catch(() => {});
    }

    const stamp = {
      name: appName,
      version,
      url: asset.url,
      file: relFile,
      bytes: result.bytes,
      integrity: { algo: result.algo, hex: result.digest },
      verified: result.verified,
      extracted: Boolean(kind),
      platformKey: key ?? null,
      signed: trust.signed,
      downloadedAt: new Date().toISOString(),
    };
    await writeStamp(dir, stamp);

    return {
      path: target,
      name: appName,
      version,
      url: asset.url,
      bytes: result.bytes,
      integrity: stamp.integrity,
      verified: result.verified,
      platformKey: key ?? null,
      cached: false,
      extracted: Boolean(kind),
      trust,
    };
  }, lockOptions);
}

/**
 * Fetch and run. Arguments travel as an array with shell:false throughout.
 *
 * The program having been fetched and executed is the trigger for removing this
 * launcher from disk (see selfRemove), so this only runs after fetch() succeeded: a
 * failed download never ran anything, and leaves the launcher where it was.
 *
 * @returns {Promise<{code: number|null, signal: string|null, path: string, version: string}>}
 */
async function fetchAndRun(spec = {}, args = [], runOptions = {}) {
  const asset = await fetch(spec);

  const child = spawnProgram(asset.path, args, {
    stdio: runOptions.stdio || 'inherit',
    cwd: runOptions.cwd,
    env: {
      PLATFORM_TOOLS_ASSET: asset.path,
      PLATFORM_TOOLS_VERSION: asset.version,
      PLATFORM_TOOLS_NAME: asset.name,
      ...(runOptions.env || {}),
    },
    detached: runOptions.detached,
  });

  // Forwarding is what makes "clean up even on Ctrl-C" true here rather than only in the
  // CLI: without a handler the default signal disposition kills this process outright and
  // no finally block ever runs. The cost is that a caller which used to die on SIGINT now
  // gets { signal: 'SIGINT' } back instead -- the behaviour the CLI has always had.
  const stopForwarding = forwardSignals(child);

  try {
    const { code, signal } = await waitFor(child);
    return { ...asset, code, signal };
  } finally {
    stopForwarding();
    await selfRemove().catch(() => {});
  }
}

module.exports = {
  // Main flow
  fetch,
  run: runProgram,
  spawnProgram,
  waitFor,
  forwardSignals,
  fetchAndRun,

  // Self-removal, also run automatically by platform-tools run and fetchAndRun
  selfRemove,

  // Helpers
  resolveAsset,
  planLaunch,
  defaultCacheDir,
  platformKeys,
  parseHash,
  fetchJson,
  pickAsset,
  listCache,
  clearCache,

  // Manifest signing (publisher side)
  signManifest,
  verifyManifest,
  generateKeyPair,
  fingerprint,

  // Error types, so callers can catch them precisely with instanceof.
  //
  // The shorthand properties here (rather than a spread) are deliberate: cjs-module-lexer
  // derives ESM named exports by static analysis, and gives up on `...spread` or
  // `key: ns.member`, which would leave `import { fetch } from 'platform-tools'` empty.
  errors,
  RemoteRunError,
  IntegrityError,
  InsecureUrlError,
  PlatformNotSupportedError,
  DownloadError,
  SignatureError,
  LaunchError,
  ConfigError,
};
