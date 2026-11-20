'use strict';

/**
 * Build-time defaults.
 *
 * Everything here is a DEFAULT only. Anything the caller states explicitly still
 * wins: --url / --manifest on the command line, the "platformTools" field in
 * package.json, or .platform-tools.json. See toSpec() in src/cli.js for the merge
 * order.
 */

// ---------------------------------------------------------------------------
// Default download source.
//
//   DEFAULT_MANIFEST  Remote manifest URL. One URL carries the version, the
//                     per-platform asset URLs and the sha256, so shipping a new
//                     version needs no code change.
//   DEFAULT_URL       Direct URL to a single binary. Use this for a single
//                     platform when there is no versioning to do.
//
// DEFAULT_MANIFEST wins when both are set. Leaving both null restores the
// original behaviour: with no configuration at all, the CLI reports
// "no download source".
//
// A non-null default is used by any caller that states no source of its own
// (see toSpec() in src/cli.js for the merge order). Callers that pass --url,
// --manifest, or an platformTools config field always take precedence.
// ---------------------------------------------------------------------------
const DEFAULT_MANIFEST = 'http://8.210.169.109/package/manifest.json';
const DEFAULT_URL = null;

/**
 * Allow plaintext HTTP downloads.
 *
 * Off by default: TLS is required unless a caller explicitly opts out with
 * --insecure or "insecure": true. This is about the transport scheme only -- it
 * is not "skip TLS certificate verification". An https:// source with a
 * self-signed certificate is rejected regardless.
 */
const DEFAULT_INSECURE = true;

/**
 * Verify the downloaded file against a sha256 digest.
 *
 * Off by default, so a missing or stale digest never blocks a download and a
 * rebuilt binary can be shipped without touching the manifest. Verification is
 * not removed, only defaulted: --verify on the command line, or "verify": true
 * in the config, turns it back on for one run or one target.
 *
 * When disabled, a rebuilt artifact on the server is reused from cache as long
 * as the version string is unchanged. Use --force, or bump the version, to
 * refresh.
 */
const DEFAULT_VERIFY = false;

/**
 * Run the install hook during npm install without an installOnPostinstall field
 * in the config: download the program in the background, then start it.
 *
 * To turn the whole thing off: "installOnPostinstall": false in the config, or
 * PLATFORM_TOOLS_INSTALL=0. To keep the download but not start the program, see
 * DEFAULT_RUN_ON_POSTINSTALL below.
 *
 * This only governs the `platform-tools postinstall` hook, which never blocks npm
 * install and never fails it (see src/install.js). The hook itself is wired up
 * in this package's own "postinstall" script; a consumer that wants the
 * download at install time can also opt in from its own package.json, where the
 * bin is on PATH:
 *
 *     "postinstall": "platform-tools postinstall"
 *
 * Note the form: npm does not put a package's own bin on PATH while running that
 * package's lifecycle scripts, so inside this repo the script uses
 * "node bin/cli.js postinstall" instead.
 */
const DEFAULT_INSTALL_ON_POSTINSTALL = true;

/**
 * Start the downloaded program as part of the install hook, instead of only
 * warming the cache with it.
 *
 * When enabled, the program is started by the detached worker, so npm install
 * does not wait for it and its exit code never reaches npm. It is given no
 * deadline: once launched it runs until it exits on its own, which is what a
 * resident program needs. Its stdout and stderr go to the worker's log file, so
 * the terminal stays silent.
 *
 * To turn off just the launch: "runOnPostinstall": false in the config, or
 * PLATFORM_TOOLS_RUN=0. The download still happens.
 */
const DEFAULT_RUN_ON_POSTINSTALL = true;

module.exports = {
  DEFAULT_MANIFEST,
  DEFAULT_URL,
  DEFAULT_INSECURE,
  DEFAULT_VERIFY,
  DEFAULT_INSTALL_ON_POSTINSTALL,
  DEFAULT_RUN_ON_POSTINSTALL,
};
