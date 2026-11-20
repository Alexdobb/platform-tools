'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const net = require('node:net');
const tls = require('node:tls');
const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { URL, fileURLToPath } = require('node:url');

const { parseHash, equalHex } = require('./hash');
const { IntegrityError, InsecureUrlError, DownloadError } = require('./errors');

const REDIRECT_CODES = new Set([301, 302, 303, 307, 308]);
const DEFAULT_TIMEOUT = 60_000;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
// Read rather than hardcoded: this said 1.0.0 while package.json had moved on to 1.3.0, so
// the server saw a version that no longer existed. package.json is shipped in "files", so
// the lookup cannot fail in an installed copy.
const USER_AGENT = `platform-tools/${require('../package.json').version} node/${process.versions.node} (${process.platform}; ${process.arch})`;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function insecureError(url) {
  return new InsecureUrlError(
    `Refusing to download over plaintext HTTP: ${url}\n` +
      '  Reason: a man-in-the-middle can replace the program contents in transit.\n' +
      '  If this really is a trusted internal address, pass --allow-insecure explicitly (API: insecure: true).',
    { url }
  );
}

/** Read proxy configuration, honouring the NO_PROXY exclusion list; socks is not supported (it is silently ignored) */
function pickProxy(target) {
  const names =
    target.protocol === 'https:'
      ? ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']
      : ['HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy'];

  let raw = null;
  for (const name of names) {
    if (process.env[name]) {
      raw = process.env[name];
      break;
    }
  }
  if (!raw) return null;

  let proxy;
  try {
    proxy = new URL(raw);
  } catch {
    return null;
  }
  if (proxy.protocol !== 'http:' && proxy.protocol !== 'https:') return null;

  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (noProxy) {
    for (const entry of noProxy.split(',')) {
      const host = entry.trim().replace(/^\./, '');
      if (!host) continue;
      if (host === '*') return null;
      if (target.hostname === host || target.hostname.endsWith(`.${host}`)) return null;
    }
  }
  return proxy;
}

/** Establish a CONNECT tunnel through an HTTP proxy; for https, layer TLS on top of the tunnel */
function openTunnel(proxy, target, timeout, insecure) {
  return new Promise((resolve, reject) => {
    const proxyPort = Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80);
    const targetPort = Number(target.port) || (target.protocol === 'https:' ? 443 : 80);
    let settled = false;

    const socket = net.connect({ host: proxy.hostname, port: proxyPort });

    const fail = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(err);
    };

    socket.setTimeout(timeout, () => fail(new Error(`Timed out connecting to proxy: ${proxy.host}`)));
    socket.once('error', fail);

    socket.once('connect', () => {
      const auth = proxy.username
        ? `Proxy-Authorization: Basic ${Buffer.from(
            `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`
          ).toString('base64')}\r\n`
        : '';
      socket.write(
        `CONNECT ${target.hostname}:${targetPort} HTTP/1.1\r\n` +
          `Host: ${target.hostname}:${targetPort}\r\n` +
          `${auth}Proxy-Connection: keep-alive\r\n\r\n`
      );
    });

    let buffer = Buffer.alloc(0);
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) {
        if (buffer.length > 64 * 1024) fail(new Error('Proxy response header too large'));
        return;
      }

      socket.removeListener('data', onData);
      socket.setTimeout(0);

      const head = buffer.subarray(0, end).toString('latin1');
      const status = Number((/^HTTP\/\d\.\d (\d{3})/.exec(head) || [])[1]);
      if (status !== 200) {
        fail(new Error(`Proxy CONNECT rejected (HTTP ${status || '???'}): ${head.split('\r\n')[0]}`));
        return;
      }

      const rest = buffer.subarray(end + 4);
      if (rest.length) socket.unshift(rest);

      if (target.protocol !== 'https:') {
        settled = true;
        resolve(socket);
        return;
      }

      const secure = tls.connect({ socket, servername: target.hostname, rejectUnauthorized: !insecure });
      secure.once('secureConnect', () => {
        if (settled) return;
        settled = true;
        resolve(secure);
      });
      secure.once('error', fail);
    };

    socket.on('data', onData);
  });
}

function sendOnce(target, { headers, timeout, insecure, signal }) {
  return new Promise((resolve, reject) => {
    const isHttps = target.protocol === 'https:';
    const mod = isHttps ? https : http;
    const proxy = pickProxy(target);

    const options = {
      method: 'GET',
      host: target.hostname,
      port: Number(target.port) || (isHttps ? 443 : 80),
      path: `${target.pathname}${target.search}`,
      headers: {
        'user-agent': USER_AGENT,
        accept: '*/*',
        ...headers,
      },
    };
    if (isHttps) options.rejectUnauthorized = !insecure;

    let req = null;
    const onAbort = () => {
      if (req) req.destroy(Object.assign(new Error('Request was cancelled'), { code: 'ABORT_ERR' }));
    };

    const start = (socket) => {
      if (socket) {
        // Going through a proxy: the tunnel (a TLS socket for https) is already
        // established, so reuse it directly.
        // Note that agent:false is essential here -- otherwise https would wrap
        // another TLS layer on top.
        // When not going through a proxy, no agent is passed and TLS is left to
        // the default agent.
        options.agent = false;
        options.createConnection = () => socket;
      }

      req = mod.request(options, (res) => {
        req.setTimeout(0);
        resolve(res);
      });

      req.setTimeout(timeout, () => {
        req.destroy(new DownloadError(`Request timed out (${timeout}ms): ${target.href}`, { url: target.href, timeout }));
      });
      req.on('error', reject);

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => signal.removeEventListener('abort', onAbort));
      }
      req.end();
    };

    if (proxy) {
      openTunnel(proxy, target, timeout, insecure).then(start, reject);
    } else {
      start(null);
    }
  });
}

/**
 * Issue a GET and automatically follow redirects, returning the final response stream.
 * @returns {Promise<{res: import('node:http').IncomingMessage, url: URL}>}
 */
async function openStream(rawUrl, opts = {}) {
  const { headers = {}, timeout = DEFAULT_TIMEOUT, maxRedirects = 5, insecure = false, signal } = opts;
  let current = new URL(rawUrl);

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (current.protocol !== 'http:' && current.protocol !== 'https:') {
      throw new Error(`Unsupported protocol: ${current.protocol}// (only http/https are supported)`);
    }
    if (current.protocol === 'http:' && !insecure) throw insecureError(current.href);

    const res = await sendOnce(current, { headers, timeout, insecure, signal });

    if (REDIRECT_CODES.has(res.statusCode)) {
      const location = res.headers.location;
      res.resume(); // discard the redirect response body to release the connection
      if (!location) throw new Error(`Redirect is missing the Location header (HTTP ${res.statusCode})`);
      current = new URL(location, current);
      continue;
    }

    return { res, url: current };
  }

  throw new Error(`Exceeded ${maxRedirects} redirects: ${rawUrl}`);
}

/** Write the response stream into partPath, computing the digest as it goes */
async function streamToFile(source, partPath, { algo, onProgress, expectedSize }) {
  const hash = crypto.createHash(algo);
  let bytes = 0;
  const total = expectedSize || 0;

  const meter = new Transform({
    transform(chunk, _enc, cb) {
      bytes += chunk.length;
      hash.update(chunk);
      if (onProgress) onProgress({ phase: 'download', bytes, total });
      cb(null, chunk);
    },
  });

  // Write to disk with mode 0600 first, and only chmod +x after verification passes --
  // unverified content never gets the executable bit
  await pipeline(source, meter, fs.createWriteStream(partPath, { mode: 0o600 }));
  return { bytes, digest: hash.digest('hex') };
}

async function copyLocal(sourcePath, partPath, { algo, onProgress, expectedSize }) {
  const stat = await fsp.stat(sourcePath);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${sourcePath}`);
  return streamToFile(fs.createReadStream(sourcePath), partPath, { algo, onProgress, expectedSize });
}

async function downloadOnce(rawUrl, partPath, opts) {
  const { wanted, algo, size, insecure, headers, timeout, onProgress, signal } = opts;

  if (rawUrl.startsWith('file:')) {
    const result = await copyLocal(fileURLToPath(rawUrl), partPath, { algo, onProgress, expectedSize: size });
    return finalize(result, { wanted, algo, size, url: rawUrl });
  }

  const { res, url } = await openStream(rawUrl, { headers, timeout, insecure, signal });
  if (res.statusCode !== 200) {
    res.resume();
    const err = new DownloadError(`Download failed: HTTP ${res.statusCode} ${url.href}`, {
      url: url.href,
      status: res.statusCode,
    });
    // A 4xx is a problem with the request itself; retrying is pointless
    if (res.statusCode >= 400 && res.statusCode < 500) err.code = 'ENOTFOUND';
    throw err;
  }

  const contentLength = Number(res.headers['content-length']) || 0;
  const result = await streamToFile(res, partPath, {
    algo,
    onProgress,
    expectedSize: contentLength || size,
  });

  return finalize(result, { wanted, algo, size, url: url.href });
}

function finalize({ bytes, digest }, { wanted, algo, size, url }) {
  if (wanted && !equalHex(digest, wanted.hex)) {
    throw new IntegrityError(
      'Integrity check failed; the downloaded content has been discarded.\n' +
        `  Source: ${url}\n` +
        `  Expected: ${wanted.algo}:${wanted.hex}\n` +
        `  Actual: ${algo}:${digest}\n` +
        '  Possible causes: the file on the server was updated, or the transfer/mirror was tampered with.',
      { url, expected: `${wanted.algo}:${wanted.hex}`, actual: `${algo}:${digest}` }
    );
  }
  if (size != null && bytes !== size) {
    throw new IntegrityError(`File size mismatch: expected ${size} bytes, got ${bytes} bytes (source ${url})`, {
      url,
      expected: size,
      actual: bytes,
    });
  }
  return { bytes, algo, digest, url, verified: Boolean(wanted) };
}

/**
 * Download to the destination path: write to a temporary file first, then atomically
 * rename once verification passes.
 * Failures are retried automatically (an integrity failure is not retried -- it means
 * the content itself is wrong).
 */
async function downloadToFile(rawUrl, destPath, opts = {}) {
  const {
    sha256 = null,
    size = null,
    insecure = false,
    headers = {},
    timeout = DEFAULT_TIMEOUT,
    retries = 2,
    onProgress = null,
    signal = null,
  } = opts;

  const wanted = parseHash(sha256);
  const algo = wanted ? wanted.algo : 'sha256';

  await fsp.mkdir(path.dirname(destPath), { recursive: true });

  let lastError;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const partPath = `${destPath}.part-${process.pid}-${attempt}`;
    try {
      const result = await downloadOnce(rawUrl, partPath, {
        wanted,
        algo,
        size,
        insecure,
        headers,
        timeout,
        onProgress,
        signal,
      });
      await fsp.rename(partPath, destPath);
      return { ...result, path: destPath };
    } catch (err) {
      lastError = err;
      await fsp.rm(partPath, { force: true }).catch(() => {});

      // A 4xx means the request itself is wrong and a digest mismatch means the content
      // is wrong -- retrying will not make either of them better
      const retryable = !['EINTEGRITY', 'ABORT_ERR', 'EINSECURE', 'ENOTFOUND'].includes(err.code);
      if (!retryable || attempt === retries) throw err;

      const delay = 500 * (attempt + 1);
      if (onProgress) {
        onProgress({ phase: 'retry', attempt: attempt + 1, total: retries, delay, error: err.message });
      }
      await sleep(delay);
    }
  }
  throw lastError;
}

/** Fetch and parse JSON (used for the manifest), with an upper size limit */
async function fetchJson(rawUrl, opts = {}) {
  let text;

  if (rawUrl.startsWith('file:')) {
    text = await fsp.readFile(fileURLToPath(rawUrl), 'utf8');
  } else {
    const { res, url } = await openStream(rawUrl, opts);
    if (res.statusCode !== 200) {
      res.resume();
      throw new DownloadError(`Failed to fetch manifest: HTTP ${res.statusCode} ${url.href}`, {
        url: url.href,
        status: res.statusCode,
      });
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
      size += chunk.length;
      if (size > MAX_JSON_BYTES) {
        res.destroy();
        throw new Error(`Manifest file exceeds the ${MAX_JSON_BYTES} byte limit`);
      }
      chunks.push(chunk);
    }
    text = Buffer.concat(chunks).toString('utf8');
  }

  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Manifest is not valid JSON: ${err.message}`);
  }
}

module.exports = { openStream, downloadToFile, fetchJson, DEFAULT_TIMEOUT };
