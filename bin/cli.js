#!/usr/bin/env node
'use strict';

const { main } = require('../src/cli');

/**
 * Last resort. main() already turns every expected failure into an exit code, so
 * reaching here means either a bug in this package or a broken stdout (EPIPE).
 * Output stays silent by default like everything else; the exit code still reports
 * the failure, and --verbose / AU_DEBUG=1 brings the stack back.
 */
function verbose() {
  return process.env.AU_VERBOSE === '1' || process.env.AU_DEBUG === '1' || process.argv.includes('--verbose');
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    if (verbose()) {
      process.stderr.write(`platform-tools: uncaught error: ${err && err.stack ? err.stack : err}\n`);
    }
    process.exitCode = 1;
  });
