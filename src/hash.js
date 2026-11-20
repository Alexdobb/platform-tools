'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');

const HEX_LENGTHS = { sha256: 64, sha384: 96, sha512: 128 };
const BY_HEX_LENGTH = { 64: 'sha256', 96: 'sha384', 128: 'sha512' };

/**
 * Parse an integrity value. Three forms are supported:
 *   "sha256:<hex>" / "sha256-<hex>"
 *   "sha256-<base64>"      (the npm / SRI integrity format)
 *   "<hex>"                (algorithm inferred from the length)
 *
 * @returns {{algo: string, hex: string}|null}
 */
function parseHash(spec) {
  if (spec == null || spec === '') return null;
  const value = String(spec).trim();

  const withAlgo = /^(sha256|sha384|sha512)\s*[-:]\s*(.+)$/i.exec(value);
  if (withAlgo) {
    const algo = withAlgo[1].toLowerCase();
    return { algo, hex: toHex(withAlgo[2], algo) };
  }

  if (/^[0-9a-f]+$/i.test(value) && BY_HEX_LENGTH[value.length]) {
    return { algo: BY_HEX_LENGTH[value.length], hex: value.toLowerCase() };
  }

  throw new Error(`Unrecognized integrity value: ${value}`);
}

function toHex(body, algo) {
  const expected = HEX_LENGTHS[algo] * 1;
  const trimmed = body.trim();

  if (/^[0-9a-f]+$/i.test(trimmed)) {
    if (trimmed.length !== expected) {
      throw new Error(`${algo} checksum should be ${expected} hex characters, got ${trimmed.length}`);
    }
    return trimmed.toLowerCase();
  }

  const buf = Buffer.from(trimmed, 'base64');
  if (buf.length * 2 !== expected) {
    throw new Error(`Invalid ${algo} checksum: ${trimmed}`);
  }
  return buf.toString('hex');
}

/** Constant-time comparison to avoid timing side channels */
function equalHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

/** Compute the digest of a file */
function hashFile(file, algo = 'sha256') {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash(algo);
    const source = fs.createReadStream(file);
    const chunks = [];

    source.on('error', reject);
    hash.on('error', reject);
    hash.on('data', (chunk) => chunks.push(chunk));
    hash.on('end', () => resolve(Buffer.concat(chunks).toString('hex')));

    source.pipe(hash);
  });
}

/** Convert to npm integrity format so it can be written into a lockfile for comparison */
function toSRI({ algo, hex }) {
  return `${algo}-${Buffer.from(hex, 'hex').toString('base64')}`;
}

module.exports = { parseHash, equalHex, hashFile, toSRI, HEX_LENGTHS };
