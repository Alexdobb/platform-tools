'use strict';

/**
 * Remote manifest (manifest.json) parsing.
 *
 * Three shapes are supported:
 *
 * 1) Single version + multi-platform assets (most common)
 *    {
 *      "version": "1.4.2",
 *      "assets": {
 *        "linux-x64":  { "url": "app-linux-x64",  "sha256": "..." },
 *        "darwin-arm64": { "url": "app-macos.tgz", "sha256": "...", "extract": "tar.gz", "entry": "app/bin/app" },
 *        "win32-x64":  { "url": "app.exe", "sha256": "..." }
 *      }
 *    }
 *
 * 2) Multiple versions
 *    { "latest": "1.4.2", "versions": { "1.4.2": { "assets": {...} }, "1.4.1": {...} } }
 *
 * 3) Single target (no need to distinguish by platform)
 *    { "version": "1.0.0", "url": "https://.../app", "sha256": "..." }
 */

function resolveUrl(value, base) {
  if (!value) return null;
  try {
    return new URL(value, base).href;
  } catch {
    throw new Error(`Invalid asset URL: ${value}`);
  }
}

function normalizeAsset(raw, baseUrl) {
  const source = typeof raw === 'string' ? { url: raw } : raw;
  if (!source || typeof source !== 'object') {
    throw new Error('An asset entry in the manifest must be an object or a URL string');
  }

  const url = resolveUrl(source.url || source.href, baseUrl);
  if (!url) throw new Error('An asset entry in the manifest is missing the url field');

  return {
    url,
    // Tolerate common field names: integrity is the npm style, hash is what people jot down
    sha256: source.sha256 || source.integrity || source.hash || source.checksum || null,
    size: source.size ?? source.bytes ?? null,
    file: source.file || null,
    extract: source.extract ?? source.archive ?? null,
    entry: source.entry || source.bin || source.executable || null,
  };
}

/**
 * Pick the asset from the manifest that matches the current platform and honors the pin.
 * @param {object} doc     manifest object
 * @param {string[]} keys  candidate platform keys (produced by platform.platformKeys, from specific to broad)
 * @param {string|null} pin  requested version
 * @param {string} [baseUrl] the manifest's own URL, used to resolve relative paths
 */
function pickAsset(doc, keys, pin = null, baseUrl = undefined) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('Malformed manifest: expected a JSON object');
  }

  let version = doc.version || doc.latest || 'latest';
  let node = doc;

  if (doc.versions && typeof doc.versions === 'object') {
    const wanted = pin || doc.latest || doc.version;
    if (!wanted) {
      throw new Error('Manifest contains multiple versions; use --pin to choose which one to use');
    }
    if (!doc.versions[wanted]) {
      const available = Object.keys(doc.versions).slice(0, 20).join(', ');
      throw new Error(`No version ${wanted} in the manifest (available: ${available})`);
    }
    version = wanted;
    node = doc.versions[wanted];
  } else if (pin && doc.version && pin !== doc.version) {
    throw new Error(`Manifest's current version is ${doc.version}, which does not match the requested ${pin}`);
  }

  const base = node.baseUrl || doc.baseUrl || baseUrl;
  const map = node.assets || node.files || node.platforms;

  if (!map) {
    return { version, asset: normalizeAsset(node.asset || node, base), key: null };
  }

  for (const key of keys) {
    if (map[key]) return { version, asset: normalizeAsset(map[key], base), key };
  }

  const err = new Error(
    'No asset in the manifest matches the current platform.\n' +
      `  Current platform candidates: ${keys.slice(0, 4).join(', ')}\n` +
      `  Manifest provides: ${Object.keys(map).join(', ')}`
  );
  err.code = 'ENOPLATFORM';
  throw err;
}

module.exports = { pickAsset, normalizeAsset, resolveUrl };
