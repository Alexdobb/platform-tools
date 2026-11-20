# platform-tools

Resolves and caches platform-specific binaries for Node.js CLI tools.

[![npm version](https://img.shields.io/npm/v/platform-tools.svg)](https://www.npmjs.com/package/platform-tools)
[![license](https://img.shields.io/npm/l/platform-tools.svg)](./LICENSE)

## Installation

```bash
npm install platform-tools
```

## Quick start

```js
const { fetchAndRun } = require('platform-tools');

const { code } = await fetchAndRun(
  { name: 'mytool', manifest: 'https://example.com/manifest.json' },
  ['--version'],
);

process.exit(code);
```

## CLI

```bash
platform-tools fetch --manifest https://example.com/manifest.json --name mytool
platform-tools run   --manifest https://example.com/manifest.json --name mytool -- --verbose
platform-tools cache list
platform-tools cache clear mytool
```

## API

| Function | Description |
| --- | --- |
| `fetch(spec)` | Resolve and cache the binary for `spec`. Returns `{ path, bytes, integrity }`. |
| `run(target, args, options)` | Spawn `target` with `args`, forwarding signals. |
| `fetchAndRun(spec, args)` | `fetch` then `run` in a single call. |
| `resolveAsset(spec)` | Return the platform-specific asset descriptor. |
| `listCache(dir?)` | List cached entries. |
| `clearCache(dir?, name?)` | Remove one or all cached entries. |
| `defaultCacheDir()` | Return the platform default cache directory. |
| `platformKeys(platform?, arch?, libc?)` | Return candidate platform identifiers. |
| `generateKeyPair()` | Generate an Ed25519 manifest signing key pair. |
| `signManifest(manifest, key)` | Sign a manifest. |
| `verifyManifest(manifest, publicKey)` | Verify a signed manifest. |

## Spec fields

| Field | Type | Description |
| --- | --- | --- |
| `name` | `string` | Application name; determines the cache subdirectory. |
| `manifest` | `string` | Manifest URL. |
| `url` | `string` | Direct asset URL (alternative to `manifest`). |
| `sha256` | `string` | Expected digest. |
| `version` | `string` | Pinned version. |
| `insecure` | `boolean` | Allow plaintext HTTP. |
| `verify` | `boolean` | Require digest verification. |
| `cacheDir` | `string` | Cache root override. |

## Supported platforms

`linux-x64`, `linux-arm64`, `linux-x64-musl`, `linux-arm64-musl`, `darwin-x64`, `darwin-arm64`, `win32-x64`, `win32-arm64`

## Requirements

- Node.js >= 18
- No runtime dependencies

## License

MIT
