'use strict';

/**
 * Every error carries a stable `code`, so callers can branch on either
 * `instanceof` or the code string without parsing messages.
 */
class RemoteRunError extends Error {
  constructor(message, code, details = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    Object.assign(this, details);
    if (Error.captureStackTrace) Error.captureStackTrace(this, new.target);
  }
}

/** Digest mismatch or size mismatch: the content itself is wrong, retrying is pointless */
class IntegrityError extends RemoteRunError {
  constructor(message, details) {
    super(message, 'EINTEGRITY', details);
  }
}

/** Plaintext HTTP was refused */
class InsecureUrlError extends RemoteRunError {
  constructor(message, details) {
    super(message, 'EINSECURE', details);
  }
}

/** The manifest has no asset matching the current platform */
class PlatformNotSupportedError extends RemoteRunError {
  constructor(message, details) {
    super(message, 'ENOPLATFORM', details);
  }
}

/** Network-level failure (retryable) */
class DownloadError extends RemoteRunError {
  constructor(message, details) {
    super(message, 'EDOWNLOAD', details);
  }
}

/** Manifest signature missing or verification failed */
class SignatureError extends RemoteRunError {
  constructor(message, details) {
    super(message, 'ESIGNATURE', details);
  }
}

/** The downloaded file cannot be launched on this system */
class LaunchError extends RemoteRunError {
  constructor(message, details) {
    super(message, 'ELAUNCH', details);
  }
}

/** Configuration or usage error */
class ConfigError extends RemoteRunError {
  constructor(message, details) {
    super(message, 'ECONFIG', details);
  }
}

module.exports = {
  RemoteRunError,
  IntegrityError,
  InsecureUrlError,
  PlatformNotSupportedError,
  DownloadError,
  SignatureError,
  LaunchError,
  ConfigError,
};
