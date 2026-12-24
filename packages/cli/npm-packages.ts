// azine's npm packages: the `azine` launcher and the eight
// `@azine/cli-<os>-<arch>[-musl]` platform packages, each a folder and the
// tarball `npm pack` makes of it, and their publish. The release script
// (release.ts) packs them from its eight binaries and dry-runs each publish;
// the tests pack them from a test build's binary and publish them to an npm
// registry stand-in on this machine.
//
// A platform package declares `os`, `cpu` and, on Linux, `libc`, and holds
// one file, the binary; npm installs only the one whose fields match the
// machine. The launcher (npm/azine.js) lists all eight as optional
// dependencies at its own version and starts the one that's there. No
// package has an install script.
import { isPrerelease, isPublicVersion } from "@azine/engine";
import { chmod, copyFile, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";

import { programName } from "./src/build/host-platform.ts";
import { type ReleaseTarget, releaseTargets } from "./targets.ts";

/** One packed package: its npm name, its folder, and the tarball `npm pack` made of it. */
export type NpmPackage = { name: string; folder: string; tarball: string };

/** Where a publish goes: the registry's URL and the npm user config holding its login; the user's own npm settings (npmjs.com) when absent. */
export type NpmRegistry = { url: string; userconfig: string };

/** The launcher's own source, copied into its package as bin/azine.js. */
const launcherSource = join(import.meta.dir, "npm", "azine.js");

/** The repository's licence, copied into every package: npm ships a LICENSE file whatever `files` lists. */
const licenceSource = join(import.meta.dir, "..", "..", "LICENSE");

/** The repository's README, copied into the launcher's package for npmjs.com's page (`npmReadme`). */
const readmeSource = join(import.meta.dir, "..", "..", "README.md");

/** azine's repository on GitHub. */
const repositoryUrl = "https://github.com/cemcevik/azine";

/** azine's website, npmjs.com's homepage link. */
const websiteUrl = "https://azine.dev";

/** What every package's package.json says about azine, for npmjs.com's page. */
function metadata(description: string) {
  return {
    description,
    license: "Apache-2.0",
    homepage: websiteUrl,
    repository: { type: "git", url: `git+${repositoryUrl}.git` },
    bugs: { url: `${repositoryUrl}/issues` },
  };
}

/** The platform package's npm name for a release target: `@azine/cli-linux-arm64-musl`. */
function platformPackageName(target: ReleaseTarget): string {
  return `@azine/cli-${target.name}`;
}

/** The binary's file name inside its platform package. */
function platformBinaryName(target: ReleaseTarget): string {
  return programName("azine", target.host.platform);
}

/** A platform package's package.json: npm's `os`, `cpu` and (Linux) `libc` fields pick it for the machine it runs on. */
export function platformManifest(target: ReleaseTarget, version: string) {
  const linuxLibc = target.host.platform === "linux" ? { libc: [target.musl ? "musl" : "glibc"] } : {};

  return {
    name: platformPackageName(target),
    version,
    ...metadata(`azine's binary for ${target.name}; installed by the azine package, not on its own`),
    os: [target.host.platform],
    cpu: [target.host.arch],
    ...linuxLibc,
    files: [platformBinaryName(target)],
    preferUnplugged: true,
    publishConfig: { access: "public" },
  };
}

/** The words npm search and agents match the launcher on: what it deploys, where, and how. */
const launcherKeywords = [
  "azure",
  "deploy",
  "deployment",
  "cli",
  "azure-container-apps",
  "container-apps",
  "azure-functions",
  "serverless",
  "nextjs",
  "hono",
  "nodejs",
  "docker",
  "railpack",
  "github-actions",
  "ci-cd",
  "preview-environments",
  "devops",
  "paas",
  "vercel-alternative",
  "ai-agents",
];

/** The launcher's package.json: its one script as `azine`, and every platform package at exactly its own version. */
export function launcherManifest(version: string) {
  return {
    name: "azine",
    version,
    ...metadata("Deploy apps to Azure with no Dockerfile, from a terminal, an agent or CI"),
    keywords: launcherKeywords,
    bin: { azine: "bin/azine.js" },
    files: ["bin/azine.js", "README.md"],
    engines: { node: ">=18" },
    optionalDependencies: Object.fromEntries(releaseTargets.map((target) => [platformPackageName(target), version])),
    publishConfig: { access: "public" },
  };
}

/** Runs npm in `cwd`; its stdout, or an error with its stderr. */
async function npm(args: string[], cwd: string, env: Record<string, string> = {}): Promise<string> {
  const child = Bun.spawn(["npm", ...args], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, npm_config_update_notifier: "false", npm_config_fund: "false", ...env } });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);

  if (code !== 0) throw new Error(`npm ${args.join(" ")} failed in ${cwd} (exit ${code}):\n${stderr.trim()}`);

  return stdout;
}

/** Packs one folder into `out`; the tarball's path. */
export async function pack(folder: string, out: string): Promise<string> {
  const packed: { filename: string }[] = JSON.parse(await npm(["pack", "--json", "--ignore-scripts", "--pack-destination", out], folder));
  const filename = packed[0]?.filename;

  if (filename === undefined) throw new Error(`npm pack in ${folder} named no tarball`);

  return join(out, filename);
}

/**
 * Writes the nine package folders under `out` and packs each next to them:
 * the eight platform packages first, each holding the binary `binaryOf`
 * names for its target, then the launcher, the order they publish in.
 */
export async function packNpmPackages(version: string, out: string, binaryOf: (target: ReleaseTarget) => string): Promise<NpmPackage[]> {
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });

  const packages: NpmPackage[] = [];

  for (const { name, folder, target } of npmPackageLayout(out)) {
    if (target === null) {
      await mkdir(join(folder, "bin"), { recursive: true });
      await Bun.write(join(folder, "package.json"), `${JSON.stringify(launcherManifest(version), null, 2)}\n`);
      await Bun.write(join(folder, "README.md"), npmReadme(await Bun.file(readmeSource).text(), version));
      await copyFile(launcherSource, join(folder, "bin", "azine.js"));
      await chmod(join(folder, "bin", "azine.js"), 0o755);
    } else {
      const binary = join(folder, platformBinaryName(target));

      await mkdir(folder, { recursive: true });
      await Bun.write(join(folder, "package.json"), `${JSON.stringify(platformManifest(target, version), null, 2)}\n`);
      await copyFile(binaryOf(target), binary);
      await chmod(binary, 0o755);
    }

    await copyFile(licenceSource, join(folder, "LICENSE"));
    packages.push({ name, folder, tarball: await pack(folder, out) });
  }

  return packages;
}

/**
 * The nine packages' names and folders under `out`, in the order they
 * publish in: the eight platform packages (each with its target), then
 * the launcher (no target), so the launcher never names a package that
 * isn't there.
 */
function npmPackageLayout(out: string): { name: string; folder: string; target: ReleaseTarget | null }[] {
  return [...releaseTargets.map((target) => ({ name: platformPackageName(target), folder: join(out, `cli-${target.name}`), target })), { name: "azine", folder: join(out, "azine"), target: null }];
}

/** Where azine's GitHub repository serves a file of the tag `v<version>`: the file's page, or with `raw` the file itself, as an image needs. */
function taggedFileUrl(path: string, version: string, raw: boolean): string {
  const relative = path.replace(/^\.\//, "");
  const hash = relative.indexOf("#");
  const [file, fragment] = hash === -1 ? [relative, ""] : [relative.slice(0, hash), relative.slice(hash)];

  return `${repositoryUrl}/blob/v${version}/${file}${raw ? "?raw=true" : ""}${fragment}`;
}

/** Whether the Markdown link whose `](` is at `end` is an image: its opening `[`, found by counting brackets back, follows a `!`. */
function isMarkdownImage(text: string, end: number): boolean {
  let depth = 0;

  for (let index = end; index >= 0; index -= 1) {
    if (text[index] === "]") depth += 1;
    else if (text[index] === "[") depth -= 1;

    if (depth === 0) return text[index - 1] === "!";
  }

  return false;
}

/** Whether a URL in the README is relative to it: no scheme, not `//host`, not a `#fragment` alone. */
function isRelativeUrl(url: string): boolean {
  return url !== "" && !/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("//") && !url.startsWith("#");
}

/**
 * The README as the `azine` package ships it: the repository's README.md,
 * each relative URL made absolute at the release's own tag, since npmjs.com
 * shows the README without the repository's files beside it. An image's
 * `src`, each `srcset` candidate and a Markdown image get the file itself
 * (`?raw=true`); an `href`, a Markdown link and a link definition get the
 * file's page. Fenced code is left as written.
 */
export function npmReadme(markdown: string, version: string): string {
  const absolute = (url: string, raw: boolean) => (isRelativeUrl(url) ? taggedFileUrl(url, version, raw) : url);

  return markdown
    .split(/(^(?:```|~~~)[^\n]*\n[\s\S]*?^(?:```|~~~)[^\n]*$)/m)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(/\b(src|href)="([^"]*)"/g, (_, name: string, url: string) => `${name}="${absolute(url, name === "src")}"`)
            .replace(/\bsrcset="([^"]*)"/g, (_, set: string) => `srcset="${set.replace(/(^|,\s*)(\S+)/g, (__, before: string, url: string) => `${before}${absolute(url, true)}`)}"`)
            .replace(/\]\(\s*([^)\s]+)/g, (_, url: string, offset: number, text: string) => `](${absolute(url, isMarkdownImage(text, offset))}`)
            .replace(/^( {0,3}\[[^\]]+\]:\s*)(\S+)/gm, (_, before: string, url: string) => `${before}${absolute(url, /\.(svg|png|jpe?g|gif|webp)(#.*)?$/i.test(url))}`),
    )
    .join("");
}

/** The tarball `npm pack` names for a package at `version`: the scope's `@` dropped and its `/` a `-` (`azine-cli-linux-x64-0.1.0.tgz`). */
export function tarballName(name: string, version: string): string {
  return `${name.replace(/^@/, "").replace("/", "-")}-${version}.tgz`;
}

/**
 * The nine packages `packNpmPackages` packed into `out`, read back in
 * publish order (the release workflow's npm job, from the build job's
 * artifact); an error names the first tarball missing.
 */
export async function packedNpmPackages(version: string, out: string): Promise<NpmPackage[]> {
  const packages: NpmPackage[] = npmPackageLayout(out).map(({ name, folder }) => ({ name, folder, tarball: join(out, tarballName(name, version)) }));

  for (const each of packages) {
    if (!(await Bun.file(each.tarball).exists())) throw new Error(`${each.tarball} is missing: the build step packs it`);
  }

  return packages;
}

/** Whether `url` is a registry on this machine (a test's stand-in), never npm's own. */
function onThisMachine(url: string): boolean {
  const { hostname } = new URL(url);

  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "[::1]";
}

/**
 * Why a real publish of `version` to `registry` is refused, or null. Below
 * 0.1.0, the public launch (the train's own versions are 0.0.N), and for
 * any prerelease (a prerelease is never public), nothing reaches a
 * registry but one on this machine: npm versions can't be reused, and the
 * names go public at the launch.
 */
export function publishRefusal(version: string, registry: NpmRegistry | undefined): string | null {
  if (isPublicVersion(version)) return null;

  if (registry !== undefined && onThisMachine(registry.url)) return null;

  const why = isPrerelease(version) ? "a prerelease" : "below 0.1.0";

  return `azine ${version} is ${why}: --publish reaches npm from 0.1.0 on, never with a prerelease (npm versions can't be reused)`;
}

/** The dist-tag a version publishes under: `latest` for a release, `dev` for a run's `-dev.<n>` prerelease (npm asks a prerelease for one). */
function distTag(version: string): string {
  return isPrerelease(version) ? "dev" : "latest";
}

/**
 * Publishes each tarball as packed, in order (platform packages first, the
 * launcher last, so the launcher never names a package that isn't there),
 * or with `dryRun` only reports what npm would publish. A real publish is
 * refused below 0.1.0 except to a registry on this machine. A package the
 * registry already holds at `version` with the same bytes is passed over,
 * so a publish that stopped halfway goes on when it is run again; one it
 * holds with other bytes stops the publish, as npm versions can't be
 * reused. `report` gets a line per package.
 */
export async function publishNpmPackages(packages: readonly NpmPackage[], version: string, registry: NpmRegistry | undefined, dryRun: boolean, report: (line: string) => void = () => {}): Promise<void> {
  const refusal = dryRun ? null : publishRefusal(version, registry);

  if (refusal !== null) throw new Error(refusal);

  const where = registry === undefined ? [] : ["--registry", registry.url, "--userconfig", registry.userconfig];

  for (const each of packages) {
    const held = dryRun ? null : await publishedIntegrity(each, version, where);

    if (held !== null) {
      if (held !== (await integrityOf(each.tarball))) throw new Error(`${each.name}@${version} is on npm already, with other contents than ${each.tarball}`);

      report(`${each.name}@${version} is on npm already`);
      continue;
    }

    await npm(["publish", each.tarball, "--access", "public", "--tag", distTag(version), "--ignore-scripts", ...where, ...(dryRun ? ["--dry-run"] : [])], each.folder);
    report(`${dryRun ? "would publish" : "published"} ${each.name}@${version}`);
  }
}

/** The integrity (`sha512-<base64>`) the registry gives for a package at `version`, or null when it holds no such version. */
async function publishedIntegrity(each: NpmPackage, version: string, where: string[]): Promise<string | null> {
  // npm answers a package or a version it doesn't hold with the error code E404 (npm 10.9.9, observed 2026-12-23); an empty answer is read the same.
  const shown = await npm(["view", `${each.name}@${version}`, "dist.integrity", "--prefer-online", ...where], each.folder).catch((error: Error) => {
    if (/\bE404\b/.test(error.message)) return "";

    throw error;
  });

  return shown.trim() === "" ? null : shown.trim();
}

/** A tarball's integrity as npm's registry writes it. */
async function integrityOf(tarball: string): Promise<string> {
  return `sha512-${new Bun.CryptoHasher("sha512").update(await Bun.file(tarball).arrayBuffer()).digest("base64")}`;
}
