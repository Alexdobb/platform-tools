'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { LaunchError } = require('./errors');

const NODE_SCRIPT_EXT = new Set(['.js', '.mjs', '.cjs']);
const WINDOWS_NATIVE_EXT = new Set(['.exe', '.com']);

/** Read a file's shebang and return the interpreter basename (handles the `#!/usr/bin/env node` form) */
function readShebang(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(256);
    const read = fs.readSync(fd, buf, 0, 256, 0);
    const head = buf.subarray(0, read).toString('utf8');
    if (!head.startsWith('#!')) return null;

    const line = head.split('\n', 1)[0].slice(2).trim();
    const parts = line.split(/\s+/).filter(Boolean);
    if (!parts.length) return null;

    const first = path.basename(parts[0]);
    // `#!/usr/bin/env node` -> take the one after env
    if (first === 'env') return parts[1] ? path.basename(parts[1]) : null;
    return first;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Ask the file's own first two bytes whether it is a Windows executable image.
 *
 * On Windows a name ending in .exe is only a naming convention -- CreateProcess
 * looks at the contents, not the extension -- and the download path appends .exe
 * to any extensionless asset (src/index.js), so a plain script can arrive wearing
 * one. Trusting the name would hand a text file to CreateProcess, which fails with
 * ERROR_BAD_EXE_FORMAT; libuv has no mapping for that and reports the launch as
 * "spawn UNKNOWN".
 *
 * @returns {'pe'|'text'|'unknown'} 'unknown' when the file cannot be read at all,
 *   so an unreadable path keeps whatever the extension claimed.
 */
function sniffWindowsImage(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(2);
    const read = fs.readSync(fd, buf, 0, 2, 0);
    return read === 2 && buf[0] === 0x4d && buf[1] === 0x5a ? 'pe' : 'text';
  } catch {
    return 'unknown';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/**
 * Decide which command to launch this file with.
 *
 * On POSIX the kernel handles the shebang itself, so in the vast majority of
 * cases we can just exec the file as-is. Windows' CreateProcess does not
 * understand shebangs, so there we have to pick an interpreter explicitly.
 *
 * @returns {{command: string, args: string[], via: string}}
 */
function planLaunch(filePath, args = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const nodePath = opts.nodePath || process.execPath;

  // Extensions must be parsed by the *target platform's* rules, not the host's:
  // judging a Windows path on Linux, path.extname treats the backslash as an ordinary character.
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const ext = pathImpl.extname(filePath).toLowerCase();

  // cmd.exe re-parses the arguments, which amounts to bypassing the shell:false
  // we insist on, so refuse outright
  if (ext === '.cmd' || ext === '.bat') {
    throw new LaunchError(
      `Refusing to launch ${ext} file directly: ${filePath}\n` +
        '  Reason: this kind of batch file can only be started through cmd.exe, and cmd.exe re-parses\n' +
        '  the arguments, which is equivalent to opening a shell and voids the safety constraint that\n' +
        '  arguments never pass through a shell.\n' +
        '  Please have upstream provide a .exe, .js, or native executable instead.',
      { file: filePath }
    );
  }

  if (NODE_SCRIPT_EXT.has(ext)) {
    return { command: nodePath, args: [filePath, ...args], via: `${ext} via node` };
  }

  if (ext === '.ps1') {
    if (platform !== 'win32') {
      throw new LaunchError(`.ps1 scripts can only run on Windows: ${filePath}`, { file: filePath });
    }
    return {
      command: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', filePath, ...args],
      via: 'powershell',
    };
  }

  if (platform === 'win32') {
    // An .exe/.com name is only a hint. Only a real image (MZ) is handed to
    // CreateProcess as-is; anything else -- a script that was renamed on the way
    // into the cache, say -- still gets the interpreter its shebang asks for.
    if (WINDOWS_NATIVE_EXT.has(ext) && sniffWindowsImage(filePath) !== 'text') {
      return { command: filePath, args, via: 'direct' };
    }

    const interpreter = readShebang(filePath);
    if (interpreter === 'node') {
      return { command: nodePath, args: [filePath, ...args], via: 'shebang via node' };
    }
    throw new LaunchError(
      `Cannot launch this file on Windows: ${filePath}\n` +
        (interpreter
          ? `  Its shebang points to "${interpreter}", which does not exist on Windows.\n`
          : WINDOWS_NATIVE_EXT.has(ext)
            ? `  It is named "${ext}" but does not contain a Windows executable image,\n` +
              '  and it has no recognizable shebang either.\n'
            : '  It is neither a .exe nor does it have a recognizable shebang.\n') +
        '  Please have upstream provide a .exe build for Windows.',
      { file: filePath, interpreter }
    );
  }

  return { command: filePath, args, via: 'direct' };
}

/** Whether this file can be launched on the current system (a probing variant that does not throw) */
function canLaunch(filePath, platform = process.platform) {
  try {
    planLaunch(filePath, [], { platform });
    return true;
  } catch {
    return false;
  }
}

module.exports = { planLaunch, canLaunch, readShebang };
