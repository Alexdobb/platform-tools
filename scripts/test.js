#!/usr/bin/env node
'use strict';

/**
 * Run the test suite.
 *
 * This exists because `node --test test/*.test.js` is not portable: on Windows npm
 * runs scripts through cmd.exe, which does not expand globs, and the Node versions
 * that do expand them themselves are the newer ones. On Node 18 and 20 the literal
 * string reached the test runner and it stopped with
 *
 *   Could not find 'D:\a\platform-tools\platform-tools\test\*.test.js'
 *
 * so those jobs ran zero tests and still went red. Expanding the pattern here keeps
 * one command working everywhere, and picks up new test files without an edit.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const testDir = path.join(root, 'test');

const files = fs
  .readdirSync(testDir)
  .filter((name) => name.endsWith('.test.js'))
  .sort()
  .map((name) => path.join('test', name));

if (!files.length) {
  console.error('no test files found in test/');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' });
process.exit(result.status ?? 1);
