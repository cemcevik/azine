import { chmod, mkdir, mkdtemp, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, win32 } from "node:path";
import { inflateRawSync } from "node:zlib";

import { AzineError } from "@azine/engine";

import { platformKey, platformOf, programName } from "./host-platform.ts";

import type { HostPlatform } from "./host-platform.ts";
import type { Fetch } from "@azine/engine";

/**
 * azine's own Railpack: one pinned
 * version, downloaded from Railpack's GitHub release once per machine and
 * checked against the SHA-256 below before it is kept, on a laptop and a
 * CI runner alike. A `railpack` on PATH is never run: the BuildKit
 * frontend azine builds with is pinned at the same version
 * (`local.ts`'s `railpackFrontend`, `@azine/engine`'s build tools), and a
 * plan made by another version could read differently there.
 */
export const railpackVersion = "0.42.0";

/**
 * Each platform's archive and its SHA-256, as GitHub lists the v0.42.0
 * release's assets (`gh api repos/railwayapp/railpack/releases/tags/v0.42.0`,
 * each asset's `digest`, read 2026-11-28). Windows's two `.zip` archives
 * were read
 * the same way on 2026-12-06; the files downloaded that
 * day hashed to the same digests and held `railpack.exe` at their top.
 */
const archives = new Map<string, { name: string; format: "tar.gz" | "zip"; sha256: string }>([
  ["linux-x64", { name: "x86_64-unknown-linux-musl", format: "tar.gz", sha256: "81bca91d0577c7650378762609116d12d8630e2cfc1779e41d3ac3964fc7194b" }],
  ["linux-arm64", { name: "arm64-unknown-linux-musl", format: "tar.gz", sha256: "63c0417d6c0a437162fa2c688ddf58aabf9e4433eeffb69d8c3fb498603e2c3b" }],
  ["darwin-x64", { name: "x86_64-apple-darwin", format: "tar.gz", sha256: "34b3cd7de9067d962f1ebbdea6e7c747434d63cc56ffc9dbc2a15bc48854a658" }],
  ["darwin-arm64", { name: "arm64-apple-darwin", format: "tar.gz", sha256: "5805f3ae2b4f8ee4e4946d56f80d0828bf6c5db532f32a65532fd9556725f2a9" }],
  ["win32-x64", { name: "x86_64-pc-windows-msvc", format: "zip", sha256: "1ea1d7b1aa1496ce81e70cc4e47e71f4b7c08b83fa6be515b360b5dee7f4e408" }],
  ["win32-arm64", { name: "arm64-pc-windows-msvc", format: "zip", sha256: "1461ea46736d0ac7a3b524faf12ff67dd2f6f46d4d6301bcfe3c108be926de23" }],
]);

const releases = `https://github.com/railwayapp/railpack/releases/download/v${railpackVersion}`;

/** Where one platform's Railpack comes from: the archive's URL, its SHA-256, how it is packed, and the program it holds. */
export type RailpackArchive = { url: string; sha256: string; format: "tar.gz" | "zip"; program: string };

/** The archive Railpack publishes for a platform, or undefined when it publishes none. */
export function railpackArchive(host: HostPlatform): RailpackArchive | undefined {
  return fromTable(archives, host, (archive) => ({
    url: `${releases}/railpack-v${railpackVersion}-${archive.name}.${archive.format}`,
    sha256: archive.sha256,
    format: archive.format,
    program: programName("railpack", host.platform),
  }));
}

/** A platform's row of one of the archive tables (`archives`, `miseArchives`), made into where its download comes from; undefined where the table has none. */
function fromTable<Row, Made>(table: ReadonlyMap<string, Row>, host: HostPlatform, made: (row: Row) => Made): Made | undefined {
  const row = table.get(platformKey(host));

  return row === undefined ? undefined : made(row);
}

/**
 * What `railpack prepare` printed when it failed because a download did,
 * or null for any other failure: the line that names it. Railpack 0.42.0
 * fetches mise on a machine that has none, then runs it to read each
 * tool's versions. With the network cut it printed `ERRO failed to ensure
 * mise is installed: … temporary failure fetching <url>…`; with mise
 * there, a `✖` line naming the package, then mise's own lines, among them
 * `mise ERROR error sending request` (observed 2026-12-23). A server that
 * refuses mise for now is the same failure: GitHub limits requests without a
 * login by address, with a 403 or a 429 (GitHub Docs, "Rate limits for the
 * REST API"). mise 2026.10.8 holds the words `HTTP status client error (403
 * Forbidden) for url (…)` for one (read in its binary, not seen in a run).
 * A 404 isn't:
 * the version asked for may not exist. mise's WARN for the same request
 * stands for one it recovered from.
 */
export function fetchFailure(output: string): string | null {
  const lines = output.split("\n").map((line) => line.trim());
  const unfetched = lines.find((line) => /^ERRO\b.*\btemporary failure fetching /.test(line));

  if (unfetched !== undefined) return unfetched.replace(/^ERRO\s+/, "");

  if (!lines.some((line) => /^mise ERROR .*(?:\berror sending request\b|\bHTTP status (?:client error \((?:403|429)\b|server error \())/.test(line))) return null;

  return lines.find((line) => line.startsWith("✖ "))?.slice("✖ ".length) ?? "mise couldn't download what it needs";
}

/**
 * The mise Railpack 0.42.0 runs to resolve versions (its
 * `core/mise/version.txt`, read at v0.42.0 on 2026-12-06). Railpack
 * downloads it itself, except on Windows (`miseArchive`).
 */
export const miseVersion = "2026.10.8";

/**
 * mise's two Windows archives and their SHA-256s, as GitHub lists the
 * v2026.10.8 release's assets (`gh api repos/jdx/mise/releases/tags/v2026.10.8`,
 * each asset's `digest`, read 2026-12-06; the files downloaded that day
 * hashed to the same digests). Both hold `mise/bin/mise.exe` beside
 * `mise/bin/mise-shim.exe`, `mise/LICENSE` and `mise/README.md`, deflated
 * (`zipinfo`, 2026-12-06).
 */
const miseArchives = new Map<string, { name: string; sha256: string }>([
  ["win32-x64", { name: "windows-x64", sha256: "2548132f9e8b8dc29027933e47a98582557b448dfec791dbecad66e9c760582b" }],
  ["win32-arm64", { name: "windows-arm64", sha256: "c38a2353088896894df4a2e9c4ea4a9d1b2bee290c0dba9ea5a10e43646d41e1" }],
]);

/** Where one platform's mise comes from: the archive's URL, its SHA-256, and the program's path inside it. */
export type MiseArchive = { url: string; sha256: string; entry: string };

/**
 * The mise archive azine places for Railpack on a platform, or undefined
 * where Railpack fetches its own. Only Windows: Railpack 0.42.0's
 * `extractZip` (`core/mise/install.go`, unchanged at v0.45.0, read
 * 2026-12-06) looks for an entry ending in `mise-2026.10.8.exe`, which
 * mise's zips don't hold, so its `prepare` fails on every Windows machine
 * (observed 2026-12-06). Its `ensureInstalled` skips the download
 * when the program already stands at `railpackMisePath`, so azine puts it
 * there first.
 */
export function miseArchive(host: HostPlatform): MiseArchive | undefined {
  return fromTable(miseArchives, host, (archive) => ({ url: `https://github.com/jdx/mise/releases/download/v${miseVersion}/mise-v${miseVersion}-${archive.name}.zip`, sha256: archive.sha256, entry: "mise/bin/mise.exe" }));
}

/**
 * Where Railpack 0.42.0 on Windows looks for its mise: `mise.InstallDir`
 * (`/tmp/railpack/mise`, `core/mise/mise.go`) joined with
 * `mise-<version>.exe`. Windows reads a path without a drive against the
 * drive of the folder the program runs in, and azine runs Railpack in its
 * own (`runCommand`'s default), so `cwd` is azine's.
 */
export function railpackMisePath(cwd: string = process.cwd()): string {
  return win32.resolve(cwd, "\\tmp\\railpack\\mise", `mise-${miseVersion}.exe`);
}

/** What fetching azine's Railpack needs: the network, azine's folder on this machine, the platform (this process's by default), and who hears of a download. */
export type RailpackHost = Partial<HostPlatform> & {
  fetch: Fetch;
  configFolder: string;
  /** Where mise is placed for Railpack on Windows: `railpackMisePath()` unless a test names another file. */
  misePath?: string;
  /** Told once a download has been checked and kept: the deploy log's line. `program` is `mise` for the mise placed for Railpack on Windows. */
  downloaded?: (fields: { version: string; url: string; sha256: string; program?: "mise" }) => void;
};

/** Where azine keeps its Railpack: `<config folder>/tools/railpack-<version>/railpack` (`railpack.exe` on Windows). */
export function railpackPath(configFolder: string, platform: NodeJS.Platform = process.platform): string {
  return join(configFolder, "tools", `railpack-${railpackVersion}`, programName("railpack", platform));
}

/** The download each process makes at most once, by where it lands: Apps prepared side by side share it. */
const downloads = new Map<string, Promise<string>>();

/**
 * The path of azine's Railpack, downloaded first when this machine doesn't
 * keep it yet. A download that fails, a platform Railpack publishes no
 * archive for, or bytes whose SHA-256 differ from the pin are
 * RAILPACK_DOWNLOAD_FAILED, and nothing is kept.
 */
export async function railpackBinary(host: RailpackHost): Promise<string> {
  const machine = platformOf(host);
  const path = await once(railpackPath(host.configFolder, machine.platform), (at) => downloadTo(at, host));
  const mise = miseArchive(machine);

  if (mise !== undefined) await railpackMise(host, mise);

  return path;
}

/**
 * Railpack's mise on Windows (`miseArchive`): placed at
 * `railpackMisePath` unless a file stands there already, which is left as
 * it is (Railpack's own, or one placed earlier). mise's zip is checked
 * against its SHA-256 first; a failure is RAILPACK_DOWNLOAD_FAILED, as
 * Railpack's own download is, and nothing is placed.
 */
export async function railpackMise(host: RailpackHost, archive: MiseArchive): Promise<string> {
  return once(host.misePath ?? railpackMisePath(), async (path) => {
    const label = `mise ${miseVersion}, which Railpack ${railpackVersion} runs,`;
    const bytes = await fetchChecked(host.fetch, archive.url, archive.sha256, label, { mise: miseVersion });
    const binary = zipFile(bytes, archive.entry);

    if (binary === null) throw failed(`${label} was downloaded from ${archive.url}, which holds no ${archive.entry}`, archive.url, "checksum", { mise: miseVersion });

    // Railpack's own folder, shared by every Railpack on this machine: made as Railpack makes it.
    await mkdir(dirname(path), { recursive: true });
    await keep(path, binary, "win32");

    host.downloaded?.({ version: miseVersion, url: archive.url, sha256: archive.sha256, program: "mise" });

    return path;
  });
}

/** `path` when a file stands there, else `make(path)`, run at most once at a time per path: Apps prepared side by side share it. */
async function once(path: string, make: (path: string) => Promise<string>): Promise<string> {
  const kept = await stat(path).catch(() => null);

  if (kept?.isFile() === true) return path;

  const running = downloads.get(path);

  if (running !== undefined) return running;

  const download = make(path).finally(() => downloads.delete(path));

  downloads.set(path, download);

  return download;
}

async function downloadTo(path: string, host: RailpackHost): Promise<string> {
  const machine = platformOf(host);
  const platform = platformKey(machine);
  const archive = railpackArchive(machine);

  if (archive === undefined) {
    throw failed(`azine builds with Railpack ${railpackVersion}, which has no download for ${platform}`, releases, "platform", { platform });
  }

  const { url, sha256 } = archive;
  const bytes = await fetchChecked(host.fetch, url, sha256, `Railpack ${railpackVersion}`, {});
  const binary = archive.format === "zip" ? zipFile(bytes, archive.program) : tarFile(Bun.gunzipSync(bytes), archive.program);

  if (binary === null) throw failed(`Railpack ${railpackVersion}'s download from ${url} holds no ${archive.program} program`, url, "checksum", {});

  // Written beside its place and renamed into it: another azine never runs half a file.
  // Owner-only, as the rest of azine's folder (the folder itself, when this makes it).
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await keep(path, binary, machine.platform);

  host.downloaded?.({ version: railpackVersion, url, sha256 });

  return path;
}

/** A program written beside its place and renamed into it: another azine or Railpack never runs half a file. */
async function keep(path: string, binary: Uint8Array, os: NodeJS.Platform): Promise<void> {
  const scratch = await mkdtemp(join(dirname(path), ".download-"));

  try {
    const file = join(scratch, basename(path));

    await writeFile(file, binary);

    // Windows runs a program by its .exe name and keeps no executable bit.
    if (os !== "win32") await chmod(file, 0o755);

    await rename(file, path);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

/** The bytes at `url` once their SHA-256 is `expected`; `label` names the program in the error (`Railpack 0.42.0`). */
async function fetchChecked(fetch: Fetch, url: string, expected: string, label: string, more: Record<string, string>): Promise<Uint8Array<ArrayBuffer>> {
  let response: Response;

  try {
    response = await fetch(new Request(url));
  } catch (error) {
    throw failed(`${label} couldn't be downloaded from ${url}: ${error instanceof Error ? error.message : String(error)}`, url, "network", more, error);
  }

  if (!response.ok) throw failed(`${label} couldn't be downloaded from ${url}: HTTP ${response.status}`, url, "network", { ...more, status: response.status });

  const bytes = new Uint8Array(await response.arrayBuffer());
  const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

  if (sha256 !== expected) throw failed(`${label}'s download from ${url} isn't the file azine expects (SHA-256 ${sha256}, expected ${expected}); nothing was kept`, url, "checksum", { ...more, expected, got: sha256 });

  return bytes;
}

function failed(message: string, url: string, reason: "network" | "checksum" | "platform", more: Record<string, string | number>, cause?: unknown): AzineError {
  return new AzineError("RAILPACK_DOWNLOAD_FAILED", message, { details: { url, reason, version: railpackVersion, ...more }, retryable: reason === "network", cause });
}

/**
 * One regular file of a tar archive, by its name's last part: Railpack's
 * archive holds `railpack`, `README.md` and `LICENSE` at its top. Reads
 * ustar headers (512-byte blocks, the size in octal) and skips the rest.
 */
function tarFile(tar: Uint8Array, name: string): Uint8Array | null {
  const text = new TextDecoder();
  let offset = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);

    if (header.every((byte) => byte === 0)) return null;

    const field = (start: number, length: number) => text.decode(header.subarray(start, start + length)).replace(/\0.*$/s, "");
    const prefix = field(345, 155);
    const entry = prefix === "" ? field(0, 100) : `${prefix}/${field(0, 100)}`;
    const size = Number.parseInt(field(124, 12).trim() || "0", 8);
    const type = field(156, 1);
    const start = offset + 512;

    if ((type === "" || type === "0") && basename(entry) === name) return tar.slice(start, start + size);

    offset = start + Math.ceil(size / 512) * 512;
  }

  return null;
}

/**
 * One regular file of a zip archive, by its whole path (mise's
 * `mise/bin/mise.exe`) or its name's last part: Railpack's
 * Windows archives hold `railpack.exe`, `README.md` and `LICENSE` at their
 * top, deflated, with each size written after the data (a data
 * descriptor). So the sizes come from the central directory at the
 * archive's end (PKWARE's APPNOTE.TXT 4.3), and the local header gives
 * only where the data starts. A stored or deflated entry is read; zip64 or
 * another method isn't Railpack's and reads as no file.
 */
export function zipFile(zip: Uint8Array, name: string): Uint8Array | null {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const text = new TextDecoder();
  // The end of central directory record: 22 bytes, then a comment of at most 65535.
  let end = -1;

  for (let at = zip.length - 22; at >= Math.max(0, zip.length - 22 - 0xffff); at -= 1) {
    if (view.getUint32(at, true) === 0x06054b50) {
      end = at;
      break;
    }
  }

  if (end === -1) return null;

  const entries = view.getUint16(end + 10, true);
  let at = view.getUint32(end + 16, true);

  for (let index = 0; index < entries && at + 46 <= zip.length; index += 1) {
    if (view.getUint32(at, true) !== 0x02014b50) return null;

    const method = view.getUint16(at + 10, true);
    const compressed = view.getUint32(at + 20, true);
    const size = view.getUint32(at + 24, true);
    const nameLength = view.getUint16(at + 28, true);
    const local = view.getUint32(at + 42, true);
    const entry = text.decode(zip.subarray(at + 46, at + 46 + nameLength));

    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);

    if (entry.endsWith("/") || (entry !== name && basename(entry) !== name)) continue;

    if (local + 30 > zip.length || view.getUint32(local, true) !== 0x04034b50) return null;

    const start = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
    const data = zip.subarray(start, start + compressed);

    if (data.length !== compressed) return null;

    if (method === 0) return data.slice();

    if (method !== 8) return null;

    const file = new Uint8Array(inflateRawSync(data));

    return file.length === size ? file : null;
  }

  return null;
}
