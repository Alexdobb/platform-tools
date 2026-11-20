'use strict';

// Common aliases for each platform/arch, so whichever one the manifest uses will match
const PLATFORM_ALIASES = {
  win32: ['win32', 'windows', 'win'],
  darwin: ['darwin', 'macos', 'mac', 'osx'],
  linux: ['linux'],
  freebsd: ['freebsd'],
  openbsd: ['openbsd'],
  netbsd: ['netbsd'],
  android: ['android'],
  sunos: ['sunos', 'solaris'],
  aix: ['aix'],
};

const ARCH_ALIASES = {
  x64: ['x64', 'x86_64', 'amd64'],
  arm64: ['arm64', 'aarch64'],
  arm: ['arm', 'armv7l', 'armhf', 'armv6l'],
  ia32: ['ia32', 'x86', 'i386', 'i686'],
  ppc64: ['ppc64', 'powerpc64'],
  s390x: ['s390x'],
  riscv64: ['riscv64'],
  loong64: ['loong64', 'loongarch64'],
};

let libcCache;

/** Distinguish glibc / musl (which Alpine users will run into) */
function detectLibc(platform = process.platform) {
  if (platform !== 'linux') return null;
  if (libcCache !== undefined) return libcCache;
  libcCache = null;
  try {
    const report = typeof process.report?.getReport === 'function' ? process.report.getReport() : null;
    if (report && report.header) {
      if (report.header.glibcVersionRuntime) {
        libcCache = 'glibc';
      } else if (Object.keys(report.sharedObjects || {}).some((p) => /musl/.test(p))) {
        libcCache = 'musl';
      }
    }
  } catch {
    libcCache = null;
  }
  return libcCache;
}

/**
 * Build candidate keys, ordered by priority from specific to broad.
 * Example: linux / x64 / glibc -> ['linux-x64-glibc', 'linux-x64', 'x86_64', 'x64']
 */
function platformKeys(platform = process.platform, arch = process.arch, libc = undefined) {
  const platforms = PLATFORM_ALIASES[platform] || [platform];
  const archs = ARCH_ALIASES[arch] || [arch];
  const libcName = libc === undefined ? detectLibc(platform) : libc;

  const keys = [];
  if (libcName) {
    for (const p of platforms) for (const a of archs) keys.push(`${p}-${a}-${libcName}`);
  }
  for (const p of platforms) for (const a of archs) keys.push(`${p}-${a}`);
  for (const a of archs) keys.push(a);
  for (const p of platforms) keys.push(p);

  return [...new Set(keys)];
}

/** Executable file suffix */
function executableExt(platform = process.platform) {
  return platform === 'win32' ? '.exe' : '';
}

/** Information about the current runtime environment */
function current() {
  const platform = process.platform;
  const arch = process.arch;
  return {
    platform,
    arch,
    libc: detectLibc(platform),
    key: `${platform}-${arch}`,
    keys: platformKeys(platform, arch),
    execExt: executableExt(platform),
    node: process.versions.node,
  };
}

module.exports = { platformKeys, detectLibc, executableExt, current, PLATFORM_ALIASES, ARCH_ALIASES };
