#!/usr/bin/env bun
// Usage:
//   bun scripts/platform-tests.ts binary --binary <azine-…> --sums <SHA256SUMS> [--only checksum,help,…]
//   bun scripts/platform-tests.ts railpack <folder>
//   bun scripts/platform-tests.ts docker <folder>
//   bun scripts/platform-tests.ts tests [<bun test args>]
//
// Platform tests (.github/workflows/platform-tests.yml): the binaries on Windows and macOS, with no
// Azure credentials.
//
// `binary` runs the `binary` job's checks on GitHub's Windows and macOS
// runners against a binary built from the commit or a release draft's own.
// Each check prints `pass <check>` or `FAIL <check>: <why>`, and the script
// exits 1 when one failed, after running the others. It runs on Linux too,
// against a binary built here (`bun run build`).
//
//   checksum      the binary's SHA-256 is its line in the release's SHA256SUMS
//   help          `--help` exits 0 and starts with `azine:`
//   config-dir    a relative AZINE_CONFIG_DIR is INVALID_ARGUMENTS naming it
//   azine-json    scripts/platform-checks.ts run on a copy of
//                 scripts/platform-tests/project writes an azine.json byte for byte
//                 the same as scripts/platform-tests/azine.json, written on Linux
//                 (a test pins it there)
//   railpack-home a first deploy of a folder without a Dockerfile downloads
//                 azine's Railpack into <home>/.azine (%USERPROFILE%\.azine
//                 on Windows) and runs it, then stops at the sign-in
//   railpack-dir  the same with AZINE_CONFIG_DIR, nothing written to <home>/.azine
//
// The deploys need no Azure and no Docker: a login saved in the config
// folder signs in at a stand-in token endpoint on 127.0.0.1 that refuses
// it (`--cloud floci`, AZINE_FLOCI_URL), and a stand-in `docker`
// (scripts/platform-docker.ts, compiled here) answers the probes a local build
// makes before Railpack runs. azine signs in only once Railpack has
// planned the App, so the deploy ends AUTH_FAILED.
//
// `railpack <folder>` keeps azine's pinned Railpack for this machine in
// <folder> (railpackBinary, its download and SHA-256 check) and prints the
// folder holding the program, for the workflow to put on PATH before the tests
// that deploy.
//
// `tests` runs the product's tests (packages/) where the repository has them,
// with the command line the tests themselves give (unitTestArgs), so the
// workflow keeps no copy of it or of its limit per test.

import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { railpackBinary, railpackPath, railpackVersion } from "../packages/cli/src/build/railpack-tool.ts";
import { envValue } from "../packages/cli/src/command.ts";

import { platformChecks, platformCommands } from "./platform-checks.ts";

import type { PlatformCheck } from "./platform-checks.ts";

const fixtures = resolve(import.meta.dir, "platform-tests");

/** What a run of the binary gave. */
type Ran = { code: number; stdout: string; stderr: string };

const [mode, ...rest] = process.argv.slice(2);

if (mode === "railpack") {
  const folder = rest[0];

  if (folder === undefined) usage();

  const program = await railpackBinary({ fetch, configFolder: resolve(folder) });

  console.log(dirname(program));
  process.exit(0);
}

if (mode === "docker") {
  const folder = rest[0];

  if (folder === undefined) usage();

  // The tests that deploy find docker on PATH and never run it; macOS runners have none.
  if (Bun.which("docker") === null) console.log(await fakeDocker(resolve(folder)));

  process.exit(0);
}

if (mode === "tests") {
  // The tests' own command line over packages/ alone, run with this Bun; `rest` goes to `bun test`.
  // Imported here alone: the public repository holds no tests and runs none, and its binary checks must still load.
  const { unitTestArgs } = await import("../e2e/harness/unit-tests.ts");
  const child = Bun.spawn([process.execPath, ...unitTestArgs(rest, ["packages"])], { cwd: resolve(import.meta.dir, ".."), stdio: ["inherit", "inherit", "inherit"] });

  process.exit(await child.exited);
}

if (mode !== "binary") usage();

const options = flags(rest);
const binary = resolve(options.get("binary") ?? usage());
const sums = resolve(options.get("sums") ?? usage());
const only = options.get("only")?.split(",") ?? [...platformChecks];
const unknown = only.filter((name) => !platformChecks.some((check) => check === name));

if (unknown.length > 0) usage(`no check named ${unknown.join(", ")}; the checks are ${platformChecks.join(", ")}`);

const scratch = await mkdtemp(join(tmpdir(), "azine-platform-"));
let failed = 0;

// A download loses the executable bit outside Windows.
if (process.platform !== "win32") await chmod(binary, 0o755);

const run: Record<PlatformCheck, () => Promise<void>> = {
  checksum,
  help,
  "config-dir": configDir,
  "azine-json": azineJson,
  "railpack-home": () => railpackDeploy("home"),
  "railpack-dir": () => railpackDeploy("dir"),
};

try {
  for (const name of platformChecks) {
    if (!only.includes(name)) continue;

    try {
      await run[name]();
      console.log(`pass ${name}`);
    } catch (error) {
      failed += 1;
      console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
} finally {
  await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
}

// One closing line, with the count of failed checks.
console.log(failed === 0 ? `platform-tests: ${basename(binary)} passed ${only.join(", ")}` : `platform-tests: ${basename(binary)} FAILED ${failed} of ${only.length}`);

process.exit(failed === 0 ? 0 : 1);

function usage(why?: string): never {
  if (why !== undefined) console.error(`platform-tests: ${why}`);

  console.error("usage: bun scripts/platform-tests.ts binary --binary <azine-…> --sums <SHA256SUMS> [--only <check,…>] | bun scripts/platform-tests.ts railpack <folder> | bun scripts/platform-tests.ts docker <folder> | bun scripts/platform-tests.ts tests [<bun test args>]");
  process.exit(2);
}

function flags(args: string[]): Map<string, string> {
  const found = new Map<string, string>();

  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index] ?? "";
    const value = args[index + 1];

    if (!flag.startsWith("--") || value === undefined) usage(`${flag} needs a value`);

    found.set(flag.slice(2), value);
  }

  return found;
}

/** The binary run with `args` in `cwd`, its environment this process's with `env` over it (an undefined value removes a variable, whatever its case on Windows). */
async function azine(args: string[], cwd: string, env: Record<string, string | undefined> = {}): Promise<Ran> {
  const child = Bun.spawn([binary, ...args], { cwd, env: environment(env), stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  return { code, stdout, stderr };
}

/** This process's environment with `changes` over it; on Windows a change replaces the variable whatever its case (`PATH` replaces `Path`), as Windows reads it (command.ts `envValue`). */
function environment(changes: Record<string, string | undefined>) {
  const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  const kept = Object.entries(process.env).filter(([name]) => !Object.keys(changes).some((changed) => same(changed, name)));

  return Object.fromEntries([...kept, ...Object.entries(changes)].filter(([, value]) => value !== undefined));
}

/** The error envelope's code `--json` printed (`{"error":{"code":…`, its first field), or a failure quoting what it printed. */
function errorCode(ran: Ran): string {
  const code = /^\{"error":\{"code":"([A-Z_]+)"/.exec(ran.stdout.trim())?.[1];

  if (code !== undefined) return code;

  throw new Error(`no error envelope (exit ${ran.code}): ${ran.stdout.trim() || ran.stderr.trim()}`);
}

async function checksum(): Promise<void> {
  const name = basename(binary);
  const line = (await readFile(sums, "utf8")).split("\n").find((each) => each.trim().endsWith(`  ${name}`) || each.trim().endsWith(` *${name}`));

  if (line === undefined) throw new Error(`${basename(sums)} has no line for ${name}`);

  const expected = line.trim().split(/\s+/)[0]?.toLowerCase();
  const got = new Bun.CryptoHasher("sha256").update(await readFile(binary)).digest("hex");

  if (got !== expected) throw new Error(`${name}'s SHA-256 is ${got}, ${basename(sums)} says ${expected}`);
}

async function help(): Promise<void> {
  const ran = await azine(["--help"], scratch);

  if (ran.code !== 0 || !ran.stdout.startsWith("azine:")) throw new Error(`--help exited ${ran.code} and printed: ${(ran.stdout || ran.stderr).slice(0, 300)}`);
}

async function configDir(): Promise<void> {
  const ran = await azine(["status", "--json"], scratch, { AZINE_CONFIG_DIR: "relative-folder" });
  const code = errorCode(ran);

  if (code !== "INVALID_ARGUMENTS" || !ran.stdout.includes("AZINE_CONFIG_DIR")) throw new Error(`a relative AZINE_CONFIG_DIR gave ${code}: ${ran.stdout.trim()}`);
}

async function azineJson(): Promise<void> {
  const project = join(scratch, "project");
  await cp(join(fixtures, "project"), project, { recursive: true });

  for (const args of platformCommands) {
    const ran = await azine([...args, "--json"], project, { AZINE_CONFIG_DIR: join(scratch, "azine-json-config") });

    if (ran.code !== 0) throw new Error(`azine ${args.join(" ")} exited ${ran.code}: ${(ran.stdout || ran.stderr).trim()}`);
  }

  const written = await readFile(join(project, "azine.json"));
  const golden = await readFile(join(fixtures, "azine.json"));

  if (written.equals(golden)) return;

  const writtenLines = written.toString("utf8").split("\n");
  const goldenLines = golden.toString("utf8").split("\n");
  const at = writtenLines.findIndex((line, index) => line !== goldenLines[index]);

  throw new Error(`azine.json differs from scripts/platform-tests/azine.json at line ${at + 1}: ${JSON.stringify(writtenLines[at])}, golden ${JSON.stringify(goldenLines[at])}${written.includes("\r\n") ? " (it was written with CRLF line endings)" : ""}`);
}

/**
 * A first deploy of scripts/platform-tests/project/web with a saved login and a
 * stand-in Docker, in the home's `.azine` (`home`) or AZINE_CONFIG_DIR
 * (`dir`): Railpack is downloaded there, runs `--version` as the pinned
 * version, and the deploy goes on to the sign-in, which is refused.
 */
async function railpackDeploy(where: "home" | "dir"): Promise<void> {
  const root = join(scratch, `railpack-${where}`);
  const home = join(root, "home");
  const folder = where === "home" ? join(home, ".azine") : join(root, "elsewhere", "azine");
  const app = join(root, "web");

  await mkdir(home, { recursive: true });
  await cp(join(fixtures, "project", "web"), app, { recursive: true });
  await saveLogin(folder, root);

  const bin = await fakeDocker();
  const delimiter = process.platform === "win32" ? ";" : ":";
  const stub = tokenStub();

  try {
    const json = await azine(["deploy", "--local", "--cloud", "floci", "--json"], app, {
      // os.homedir(): USERPROFILE on Windows, HOME elsewhere.
      HOME: home,
      USERPROFILE: home,
      AZINE_CONFIG_DIR: where === "dir" ? folder : undefined,
      AZINE_FLOCI_URL: stub.url.href,
      AZINE_FLOCI_HEALTH_TIMEOUT: "1",
      AZINE_FLOCI_RETRY_WAIT: "0",
      // CI mode would sign in with the run's OIDC token in place of the saved login.
      GITHUB_ACTIONS: undefined,
      PATH: `${bin}${delimiter}${envValue(process.env, "PATH") ?? ""}`,
    });

    const code = errorCode(json);

    const program = railpackPath(folder);

    // azine's part first, the download kept and runnable; then Railpack's own run.
    const kept = await stat(program).catch(() => null);

    if (kept?.isFile() !== true) throw new Error(`no Railpack at ${program}; the deploy ended ${code}: ${json.stdout.trim()}`);

    const version = Bun.spawnSync([program, "--version"], { stdout: "pipe", stderr: "pipe" });
    const said = `${version.stdout.toString()}${version.stderr.toString()}`.trim();

    if (version.exitCode !== 0 || !said.includes(railpackVersion)) throw new Error(`${program} --version exited ${version.exitCode}: ${said}`);

    // Railpack 0.42.0 on Windows looks for mise-<version>.exe in mise's zip, which holds mise/bin/mise.exe
    // (railpack core/mise/install.go extractZip; observed 2026-12-06).
    if (code === "DETECT_NONE" && json.stdout.includes("failed to ensure mise is installed")) {
      throw new Error(`azine downloaded and kept Railpack ${railpackVersion} at ${program}, but Railpack's prepare couldn't install mise (Railpack's Windows zip extraction): ${json.stdout.trim()}`);
    }

    if (code !== "AUTH_FAILED") throw new Error(`the deploy ended ${code}, not AUTH_FAILED at the sign-in: ${json.stdout.trim()}`);

    if (where === "dir" && (await stat(join(home, ".azine")).catch(() => null)) !== null) throw new Error(`with AZINE_CONFIG_DIR set, ${join(home, ".azine")} was written`);
  } finally {
    await stub.stop(true);
  }
}

/** A service principal saved in `folder` as `azine login` saves one, its secret in a file: azine finds it without asking Entra. */
async function saveLogin(folder: string, root: string): Promise<void> {
  const tenant = "00000000-0000-0000-0000-00000000000a";
  const clientId = "00000000-0000-0000-0000-00000000000b";
  const secretFile = join(root, "client-secret");

  await mkdir(folder, { recursive: true });
  await writeFile(secretFile, "not-a-secret\n");
  await writeFile(
    join(folder, "logins.json"),
    `${JSON.stringify({ logins: [{ kind: "service-principal", id: `sp:${tenant}/${clientId}`, tenant, clientId, credential: { kind: "secret-file", path: secretFile }, savedAt: "2026-12-06T00:00:00.000Z" }] }, null, 2)}\n`,
  );
}

/** The folder holding the stand-in `docker` (`docker.exe` on Windows), compiled once with this Bun. */
async function fakeDocker(bin = join(scratch, "bin")): Promise<string> {
  const program = join(bin, process.platform === "win32" ? "docker.exe" : "docker");

  if ((await stat(program).catch(() => null)) !== null) return bin;

  const built = Bun.spawnSync([process.execPath, "build", "--compile", join(import.meta.dir, "platform-docker.ts"), "--outfile", program], { stdout: "pipe", stderr: "pipe" });

  if (built.exitCode !== 0) throw new Error(`compiling the stand-in docker failed: ${built.stderr.toString()}`);

  return bin;
}

/** A token endpoint that refuses every sign-in as Entra refuses a wrong secret (invalid_client, AADSTS7000215; the wording is a stand-in, nothing here imitates an Azure answer azine relies on). */
function tokenStub(): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({ error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided. (Platform tests' stand-in)" }, { status: 401 }),
  });
}
