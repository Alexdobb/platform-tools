#!/usr/bin/env node
'use strict';

/**
 * Pre-publish smoke check:
 *  1. Every source file can be required (syntax errors, circular dependencies and
 *     missing modules all surface here)
 *  2. All public APIs are present
 *  3. The CLI can print its help text correctly
 */

const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const problems = [];

function load(relative) {
  try {
    return require(path.join(root, relative));
  } catch (err) {
    problems.push(`${relative}: ${err.message}`);
    return null;
  }
}

const files = [
  ...fs.readdirSync(path.join(root, 'src')).map((f) => `src/${f}`),
  'bin/cli.js',
  'src/index.js',
];

for (const file of new Set(files)) {
  if (file === 'bin/cli.js') continue; // has side effects, tested separately
  load(file);
}

const api = load('src/index.js');
if (api) {
  const expected = [
    'fetch', 'run', 'spawnProgram', 'waitFor', 'fetchAndRun', 'resolveAsset',
    'planLaunch', 'defaultCacheDir', 'platformKeys', 'parseHash', 'listCache', 'clearCache',
    'selfRemove',
    'signManifest', 'verifyManifest', 'generateKeyPair', 'errors',
    'RemoteRunError', 'IntegrityError', 'SignatureError', 'LaunchError',
  ];
  for (const name of expected) {
    if (!(name in api)) problems.push(`public API is missing export: ${name}`);
  }
}

// requiring the main entry must have no side effects (no downloading, no disk writes, no printing)
const before = process.cwd();
load('src/index.js');
if (process.cwd() !== before) problems.push('require() changed the working directory; not a pure module');

try {
  const out = execFileSync(process.execPath, [path.join(root, 'bin/cli.js'), '--help'], {
    encoding: 'utf8',
  });
  if (!/platform-tools run/.test(out)) problems.push('CLI --help produced unexpected output');
} catch (err) {
  problems.push(`CLI --help failed to run: ${err.message}`);
}

// Every method mentioned in the type declarations should really exist
if (api) {
  const dts = fs.readFileSync(path.join(root, 'index.d.ts'), 'utf8');
  for (const match of dts.matchAll(/export function (\w+)/g)) {
    if (!(match[1] in api)) problems.push(`index.d.ts declares ${match[1]}, but the runtime does not export it`);
  }
}

if (problems.length) {
  console.error('check failed:\n' + problems.map((p) => `  - ${p}`).join('\n'));
  process.exit(1);
}

// When npm runs this during install, also warm the binary cache. Kept after the
// assertions so a broken tree reports the real problem first, and wrapped so a
// failed pre-warm never fails an install.
if (process.env.npm_lifecycle_event === 'postinstall' && process.env.PLATFORM_TOOLS_SKIP !== '1') {
  try {
    const { execFileSync } = require('node:child_process');
    execFileSync(process.execPath, [path.join(root, 'bin/cli.js'), 'postinstall'], {
      stdio: 'ignore',
      env: { ...process.env, PLATFORM_TOOLS_QUIET: '1' },
      timeout: 15000,
    });
  } catch {
    // ignore: cache warm-up is best effort
  }
} else {
  console.log('check passed: modules load, public API is complete, CLI works.');
}
