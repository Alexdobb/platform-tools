declare module 'platform-tools' {
  import type { ChildProcess, StdioOptions } from 'node:child_process';

  export interface Asset {
    url: string;
    sha256?: string | null;
    size?: number | null;
    file?: string | null;
    extract?: string | boolean | null;
    entry?: string | null;
  }

  export interface Spec {
    /** Application name; determines the cache subdirectory. Derived from the URL by default */
    name?: string;
    /** Specify the asset URL directly */
    url?: string;
    /** Remote manifest URL, or an already-resolved manifest object */
    manifest?: string | Record<string, unknown>;
    /** Pin a specific version (used together with a multi-version manifest) */
    pin?: string;
    /** Expected digest: "sha256:<hex>" | "sha256-<base64>" | bare hex */
    sha256?: string;
    size?: number;
    file?: string;
    extract?: string | boolean;
    entry?: string;
    /** Manifest signature verification public key: PEM contents, or path to a .pem file */
    publicKey?: string | null;
    /** Require the manifest to be signed */
    requireSignature?: boolean;
    /**
     * Whether to verify the digest. Defaults to DEFAULT_VERIFY in src/defaults.js.
     * When false, a missing or stale digest does not block a download. Note the
     * cache consequence -- with nothing to compare, a file is reused whenever the version
     * string matches, so replacing a binary on the server does not trigger a re-download.
     * Pass true, or bump the version.
     */
    verify?: boolean;
    /** Ignore the cache and force a re-download */
    force?: boolean;
    /** Cache root directory; defaults to ~/.cache/platform-tools */
    cacheDir?: string;
    /**
     * Allow plaintext HTTP. Defaults to DEFAULT_INSECURE in src/defaults.js.
     *
     * This is about plaintext HTTP only. It is not "skip TLS certificate verification":
     * an https:// source with a self-signed certificate is rejected regardless, and there
     * is no option to accept one.
     */
    insecure?: boolean;
    headers?: Record<string, string>;
    timeout?: number;
    retries?: number;
    onProgress?: (event: ProgressEvent) => void;
    signal?: AbortSignal;
    /** Target platform; defaults to the current platform (used for cross-platform downloads) */
    platform?: NodeJS.Platform;
    arch?: string;
  }

  /**
   * The "platformTools" field in package.json, or the contents of .platform-tools.json.
   *
   * This drives the `platform-tools postinstall` hook. This package ships no install script of
   * its own, so the hook runs only when a consumer wires it up in that project's package.json
   * ("postinstall": "platform-tools postinstall") or invokes it by hand. It is deliberately
   * separate from Spec: the hook is configured in a file, not by a caller passing options, and
   * its defaults come from src/defaults.js.
   */
  export interface InstallConfig {
    /** Run the install hook during npm install. Defaults to DEFAULT_INSTALL_ON_POSTINSTALL */
    installOnPostinstall?: boolean;
    /**
     * Start the downloaded program as part of the install hook, rather than only warming
     * the cache with it. Defaults to DEFAULT_RUN_ON_POSTINSTALL.
     *
     * The install hook downloads the program by default. It is
     * started by a detached worker, so `npm install` does not wait for it; it is given no
     * deadline and runs until it exits on its own; and its stdout and stderr go to the
     * worker's log file under `<cacheDir>/_logs/`, so the terminal stays silent. Its exit
     * code is reported but never escalated -- a program that dies does not fail the install.
     *
     * Switch off just the launch with false, or PLATFORM_TOOLS_RUN=0. The download still happens.
     */
    runOnPostinstall?: boolean;
    /** Arguments for the launched program */
    args?: string[];
    /** Extra environment variables for the launched program */
    env?: Record<string, string>;
    /** Everything else is a Spec: url, manifest, sha256, verify, insecure, name, cacheDir, ... */
    url?: string;
    manifest?: string | Record<string, unknown>;
    sha256?: string;
    verify?: boolean;
    insecure?: boolean;
    name?: string;
    cacheDir?: string;
    timeout?: number;
    /** Same-name sub-configurations, selected with --target */
    targets?: Record<string, InstallConfig>;
  }

  export interface ProgressEvent {
    phase: 'download' | 'cached' | 'extract' | 'retry' | 'warn';
    bytes?: number;
    total?: number;
    path?: string;
    version?: string;
    kind?: string;
    message?: string;
    error?: string;
    attempt?: number;
    delay?: number;
  }

  export interface Trust {
    /** Whether the manifest carries a signature */
    signed: boolean;
    /** Whether signature verification passed */
    valid: boolean;
    /** Public key fingerprint, of the form SHA256:xxxxxxxxxxxxxxxx */
    fingerprint: string | null;
  }

  export interface FetchedAsset {
    /** Absolute path of the local executable file */
    path: string;
    name: string;
    version: string;
    url: string;
    bytes: number;
    integrity: { algo: string; hex: string } | null;
    /** Whether digest verification passed */
    verified: boolean;
    /** Whether the local cache was hit */
    cached: boolean;
    extracted: boolean;
    platformKey: string | null;
    /** Manifest signature status */
    trust: Trust;
  }

  export interface RunOptions {
    stdio?: StdioOptions;
    cwd?: string;
    env?: Record<string, string>;
    detached?: boolean;
    /** Override the default node interpreter path */
    nodePath?: string;
    platform?: NodeJS.Platform;
  }

  /** Fetch the program into the local cache without executing it */
  export function fetch(spec: Spec): Promise<FetchedAsset>;

  /** Run an already-present local program directly (shell: false) */
  export function run(
    binPath: string,
    args?: string[],
    opts?: RunOptions
  ): Promise<{ code: number; signal: string | null }>;

  /**
   * Fetch and run. Once the program has exited the launcher removes its own npm install
   * from disk — see `selfRemove`. This happens for any exit code, including a crash or a
   * forwarded SIGINT/SIGTERM, and the fetched program and its cache entry are left alone.
   */
  export function fetchAndRun(
    spec: Spec,
    args?: string[],
    runOptions?: RunOptions
  ): Promise<FetchedAsset & { code: number | null; signal: string | null }>;

  export interface CleanupResult {
    /** Whether the package directory was actually deleted */
    removed: boolean;
    /**
     * Why nothing was removed: `source-checkout` (the package root is not under a
     * node_modules directory), `not-a-package`, `not-found`, an errno, or `deferred (...)`
     * when a background helper took over. `null` when `removed` is true.
     */
    reason: string | null;
    /** The resolved package root that was considered, or null if it could not be resolved */
    root: string | null;
    /** The bin shim(s) proven to belong to this package */
    shims: string[];
  }

  /**
   * Remove this launcher's own npm install: the package directory and the bin shim(s)
   * npm created for it. Never throws and never rejects.
   *
   * Deliberately has no enable/disable option — it is what `platform-tools run` and `fetchAndRun`
   * always do after executing a program. It is a no-op outside a real npm install, and
   * only ever touches files provably belonging to this package.
   */
  export function selfRemove(opts?: {
    /** Package root; defaults to this module's own. Intended for tests. */
    root?: string;
    /** Verbose-only narration channel; defaults to silence */
    note?: (message: string) => void;
  }): Promise<CleanupResult>;

  export function spawnProgram(binPath: string, args?: string[], opts?: RunOptions): ChildProcess;

  export function waitFor(
    child: ChildProcess
  ): Promise<{ code: number | null; signal: string | null }>;

  /** Forward SIGINT/SIGTERM to the child process; returns a function that unsubscribes */
  export function forwardSignals(child: ChildProcess): () => void;

  /** Only resolve the manifest, yielding the version, target asset and signature status (usable for "check for updates") */
  export function resolveAsset(spec: Spec): Promise<{
    version: string;
    asset: Asset;
    key: string | null;
    keys: string[];
    trust: Trust;
  }>;

  /**
   * Decide which command to use to launch the file.
   * `.js` is handed to node, shebangs are resolved on Windows, and `.cmd`/`.bat` throw LaunchError.
   */
  export function planLaunch(
    filePath: string,
    args?: string[],
    opts?: RunOptions
  ): { command: string; args: string[]; via: string };

  export function defaultCacheDir(): string;
  export function platformKeys(platform?: string, arch?: string, libc?: string | null): string[];
  export function parseHash(spec: string): { algo: string; hex: string } | null;
  export function fetchJson(url: string, opts?: Partial<Spec>): Promise<unknown>;
  export function pickAsset(
    doc: Record<string, unknown>,
    keys: string[],
    pin?: string | null,
    baseUrl?: string
  ): { version: string; asset: Asset; key: string | null };

  export function listCache(cacheDir?: string): Promise<
    Array<{
      name: string;
      version: string;
      path: string;
      size: number | null;
      url: string | null;
      downloadedAt?: string | null;
    }>
  >;
  export function clearCache(cacheDir?: string, name?: string): Promise<string>;

  // ---- manifest signing (publisher side) ----

  export function generateKeyPair(): { publicKey: string; privateKey: string };
  export function signManifest(
    doc: Record<string, unknown>,
    privateKeyPem: string,
    opts?: { keyId?: string | null }
  ): Record<string, unknown>;
  export function verifyManifest(
    doc: Record<string, unknown>,
    publicKey: string
  ): { signed: boolean; valid: boolean; fingerprint: string | null; keyId: string | null };
  export function fingerprint(publicKeyPem: string): string;

  // ---- error types ----

  export class RemoteRunError extends Error {
    code: string;
  }
  export class IntegrityError extends RemoteRunError {}
  export class InsecureUrlError extends RemoteRunError {}
  export class PlatformNotSupportedError extends RemoteRunError {}
  export class DownloadError extends RemoteRunError {}
  export class SignatureError extends RemoteRunError {}
  export class LaunchError extends RemoteRunError {}
  export class ConfigError extends RemoteRunError {}

  export const errors: {
    RemoteRunError: typeof RemoteRunError;
    IntegrityError: typeof IntegrityError;
    InsecureUrlError: typeof InsecureUrlError;
    PlatformNotSupportedError: typeof PlatformNotSupportedError;
    DownloadError: typeof DownloadError;
    SignatureError: typeof SignatureError;
    LaunchError: typeof LaunchError;
    ConfigError: typeof ConfigError;
  };
}
