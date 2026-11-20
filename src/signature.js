'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const { SignatureError } = require('./errors');

/**
 * Manifest signing (Ed25519).
 *
 * A digest (sha256) can only prove that "what was downloaded matches what the
 * manifest says", but the manifest itself sits on the same server as the binary --
 * if the server is compromised, both are changed together. Signing the manifest with
 * an offline private key and pinning the public key into the client is the only way
 * to close that gap.
 *
 * The signed object is the canonical JSON of the manifest with the signature field
 * removed: keys sorted recursively, no extra whitespace, so neither field order nor
 * indentation affects the verification result.
 */

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;

  const keys = Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort();

  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`).join(',')}}`;
}

/** Extract the signed bytes (excluding the signature / signatures fields themselves) */
function signedPayload(doc) {
  const { signature, signatures, ...rest } = doc; // eslint-disable-line no-unused-vars
  return Buffer.from(canonicalize(rest), 'utf8');
}

/** Public key fingerprint, in an SSH-like format: base64 of SHA256, first 16 characters */
function fingerprint(publicKeyPem) {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
  return `SHA256:${crypto.createHash('sha256').update(der).digest('base64').replace(/=+$/, '').slice(0, 16)}`;
}

/** Accepts a PEM string directly, or a path to a PEM file */
async function loadPublicKey(value) {
  if (!value) return null;
  if (typeof value === 'object') return value; // already a KeyObject
  if (/-----BEGIN/.test(value)) return value;

  const file = path.resolve(value);
  try {
    return await fs.readFile(file, 'utf8');
  } catch (err) {
    throw new SignatureError(`Failed to read the verification public key: ${file}\n  ${err.message}`, { file });
  }
}

/**
 * Verify a manifest signature.
 * @returns {{signed: boolean, valid: boolean, fingerprint: string|null}}
 */
function verifyManifest(doc, publicKey) {
  const sig =
    (typeof doc?.signature === 'string' && doc.signature) ||
    (Array.isArray(doc?.signatures) && doc.signatures.find((s) => s && s.sig)?.sig) ||
    null;
  const keyId = Array.isArray(doc?.signatures) ? doc.signatures.find((s) => s && s.sig)?.keyid : null;

  if (!sig) return { signed: false, valid: false, fingerprint: null, keyId: null };

  if (!publicKey) {
    throw new SignatureError(
      'The manifest carries a signature, but no verification public key was provided.\n' +
        '  Not verifying is the same as not having a signature -- pass a public key with\n' +
        '  --public-key, or remove the signature field from the manifest so it does not\n' +
        '  create a false impression of being "signed".'
    );
  }

  let valid = false;
  try {
    valid = crypto.verify(null, signedPayload(doc), crypto.createPublicKey(publicKey), Buffer.from(sig, 'base64'));
  } catch (err) {
    throw new SignatureError(`Error during signature verification: ${err.message}`);
  }

  if (!valid) {
    throw new SignatureError(
      'Manifest signature verification failed, aborted.\n' +
        `  Public key fingerprint: ${fingerprint(publicKey)}\n` +
        '  Possible causes: the manifest was modified on the server, or the signature does not match the public key.'
    );
  }

  return { signed: true, valid: true, fingerprint: fingerprint(publicKey), keyId };
}

/** Sign a manifest (used by the publishing side / CLI) */
function signManifest(doc, privateKeyPem, { keyId = null } = {}) {
  const key = crypto.createPrivateKey(privateKeyPem);
  const sig = crypto.sign(null, signedPayload(doc), key).toString('base64');

  if (keyId) {
    return { ...doc, signatures: [{ keyid: keyId, sig }] };
  }
  return { ...doc, signature: sig };
}

/** Generate an Ed25519 key pair */
function generateKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
  };
}

module.exports = {
  canonicalize,
  signedPayload,
  verifyManifest,
  signManifest,
  generateKeyPair,
  loadPublicKey,
  fingerprint,
};
