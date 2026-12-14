// JS workspaces and web servers: root detection lists a package of a JS
// workspace (package.json `workspaces`, `pnpm-workspace.yaml`, Turborepo
// over either, Nx, Rush), which Railpack builds from the workspace's root
// with the commands azine writes for its manager, and refuses one of a
// manager it writes none for with WORKSPACE_APP_UNSUPPORTED; and it tells a
// folder that looks like a web server from one that doesn't (a job
// script), which starts unticked. Read through the detection port only (no
// `node:*` here).

import { z } from "zod";

import { detectFrameworks } from "./vercel/matcher.ts";
import { workspaceManagers } from "./vercel/data.ts";

import type { Detection, FolderFiles, NamedFramework } from "./detect.ts";
import type { DetectorFiles } from "./vercel/matcher.ts";

/** A workspace's root as the folder at it says: its manager, and the patterns that name its packages (relative to it). */
export type WorkspaceRoot = { manager: NamedFramework; patterns: string[] };

/** How a workspace's manager is named in a sentence (`the pnpm workspace`): Vercel's `default` entry is a package.json with `workspaces` and no lock file azine knows, which is npm's format. */
const managerNames = new Map([
  ["pnpm", "pnpm"],
  ["npm", "npm"],
  ["yarn", "Yarn"],
  ["nx", "Nx"],
  ["rush", "Rush"],
]);

/** A field of a file azine reads but doesn't own: one it can't read counts as absent. */
const lenient = <T extends z.ZodType>(schema: T) => schema.optional().catch(undefined);

/** What azine reads of a package.json: its workspaces, entry file, start script and dependencies. */
const packageJson = z.object({
  workspaces: lenient(z.union([z.array(z.string()), z.object({ packages: z.array(z.string()) })])),
  main: lenient(z.string()),
  scripts: lenient(z.object({ start: lenient(z.string()) })),
  dependencies: lenient(z.record(z.string(), z.json())),
  devDependencies: lenient(z.record(z.string(), z.json())),
});

type PackageJson = z.infer<typeof packageJson>;

/** Nx's workspace.json: each project's folder, as a path or as its `root`. */
const nxWorkspace = z.object({ projects: z.record(z.string(), z.union([z.string(), z.object({ root: z.string() }).transform((project) => project.root)])) });

/** The workspace manager whose workspace's root the folder is (`pnpm`, `npm`, `yarn`, `nx`, `rush`), or null. */
export async function workspaceManagerOf(files: DetectorFiles): Promise<NamedFramework | null> {
  const [manager] = await detectFrameworks(files, workspaceManagers);

  return manager === undefined ? null : { slug: manager.slug, name: manager.name };
}

/** The file's text, or null when there is none. */
async function textOf(files: DetectorFiles, path: string): Promise<string | null> {
  return (await files.isFile(path)) ? files.readFile(path) : null;
}

/** The JSON file read with `schema`, or null when there is none, or it doesn't parse or fit. */
async function jsonOf<T extends z.ZodType>(files: DetectorFiles, path: string, schema: T): Promise<z.infer<T> | null> {
  const text = await textOf(files, path);

  if (text === null) return null;

  try {
    const parsed = schema.safeParse(JSON.parse(text));

    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** A YAML scalar as written in a list: quotes and a trailing comment taken off. */
function scalar(text: string): string {
  const bare = text.replace(/\s+#.*$/, "").trim();

  return bare.replace(/^(['"])(.*)\1$/, "$2");
}

/**
 * `packages` in a `pnpm-workspace.yaml`, as a block list (`- 'apps/*'`) or
 * a flow list (`[apps/*, packages/*]`); the rest of the file isn't read.
 */
function pnpmPackages(text: string): string[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));

  if (start === -1) return [];

  const inline = /^packages\s*:\s*\[(.*)\]\s*$/.exec(lines[start] ?? "")?.[1];

  if (inline !== undefined) return inline.split(",").map(scalar).filter((entry) => entry !== "");

  const found: string[] = [];

  for (const line of lines.slice(start + 1)) {
    if (/^\s*(#.*)?$/.test(line)) continue;

    const item = /^\s*-\s*(.+)$/.exec(line)?.[1];

    if (item === undefined) break;

    found.push(scalar(item));
  }

  return found;
}

/** The patterns naming the workspace's packages, as its manager's own file lists them. */
async function patternsOf(files: DetectorFiles, slug: string): Promise<string[]> {
  if (slug === "pnpm") return pnpmPackages((await textOf(files, "pnpm-workspace.yaml")) ?? "");

  if (slug === "nx") return Object.values((await jsonOf(files, "workspace.json", nxWorkspace))?.projects ?? {});

  // rush.json allows comments, so its folders are read by their key.
  if (slug === "rush") return [...((await textOf(files, "rush.json")) ?? "").matchAll(/"projectFolder"\s*:\s*"([^"]+)"/g)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));

  const workspaces = (await jsonOf(files, "package.json", packageJson))?.workspaces;

  if (workspaces === undefined) return [];

  return Array.isArray(workspaces) ? workspaces : workspaces.packages;
}

/**
 * The workspace whose root the folder is, or null. A manager whose file
 * names no package azine can read counts every folder below as one of its
 * packages: a refusal azine can't explain is better than a build that
 * fails for want of the workspace's root.
 */
export async function workspaceAt(files: DetectorFiles): Promise<WorkspaceRoot | null> {
  const manager = await workspaceManagerOf(files);

  if (manager === null) return null;

  const patterns = await patternsOf(files, manager.slug);

  // Vercel's `default` entry is npm's format (its slug says yarn).
  const slug = manager.name === "default" ? "npm" : manager.slug;

  return { manager: { slug, name: managerNames.get(slug) ?? manager.name }, patterns: patterns.length === 0 ? ["**"] : patterns };
}

/** The commands Railpack builds and starts a workspace's package with, run at the workspace's root. */
export type WorkspaceCommands = { buildCommand: string; startCommand: string };

/**
 * The commands azine writes for a package of a JS workspace, run at the
 * workspace's root:
 * - pnpm: `--filter <pkg>...` builds the package's internal dependencies
 *   first, and its start runs in the package's own folder (observed
 *   2026-11-20).
 * - npm: `npm run build -w <dep> … -w <pkg> --if-present`, the package's
 *   internal dependencies in build order (`ref.order`, azine's own reading
 *   of the workspace, `buildOrderOf`); npm runs the `-w` list in the order
 *   given (seen with npm 10.9.9, 2026-11-23, no third-party package).
 * - Yarn 2+: `yarn workspaces foreach -Rt --from <pkg> run build`, which
 *   skips a workspace without the script (yarnpkg.com/cli/workspaces/foreach,
 *   from memory: a guess, not run).
 * - Yarn 1: `yarn workspace <dep> run build && …` over the packages of the
 *   order that have a `build` script (Yarn 1 fails on a missing script:
 *   a guess), `true` when none has one.
 * - With Turborepo (`ref.turbo`): `<pm> turbo run build --filter=<pkg>...`
 *   through the manager, `npx turbo` for npm, which has no `npm turbo`
 *   (Turborepo's `--filter` follows pnpm's syntax, `...` its
 *   dependencies: from memory, a guess).
 * `ref.selector` is pnpm's and Turborepo's selector; npm and Yarn name the
 * package by its name, else its folder (npm's `-w` takes a folder; Yarn
 * wants a name, so a nameless package fails there as at the user's
 * terminal). Null for a manager azine writes none for.
 */
export function workspaceCommands(slug: string, ref: PackageRef): WorkspaceCommands | null {
  if (!writesCommandsFor(slug)) return null;

  const plain = ref.name ?? ref.at;
  const startCommand = slug === "pnpm" ? `pnpm --filter ${ref.selector} start` : slug === "npm" ? `npm start -w ${plain}` : `yarn workspace ${plain} start`;

  if (ref.turbo === true) return { buildCommand: `${slug === "npm" ? "npx" : slug} turbo run build --filter=${ref.selector}...`, startCommand };

  if (slug === "pnpm") return { buildCommand: `pnpm --filter ${ref.selector}... run build`, startCommand };

  const order = ref.order ?? [{ ref: plain, at: ref.at, build: true, version: true }];

  if (slug === "npm") return { buildCommand: `npm run build ${order.map((entry) => `-w ${entry.ref}`).join(" ")} --if-present`, startCommand };

  if (ref.yarn === "berry") return { buildCommand: `yarn workspaces foreach -Rt --from ${plain} run build`, startCommand };

  const built = order.filter((entry) => entry.build).map((entry) => `yarn workspace ${entry.ref} run build`);

  return { buildCommand: built.length === 0 ? "true" : built.join(" && "), startCommand };
}

/** The managers azine writes a package's commands for; Nx and Rush packages need theirs named. */
const managersWithCommands = new Set(["pnpm", "npm", "yarn"]);

/** Whether azine writes the commands that build and start a package of a workspace of this manager. */
export function writesCommandsFor(slug: string): boolean {
  return managersWithCommands.has(slug);
}

/**
 * A package in a build order: how npm and Yarn name it (its name, else its
 * folder from the workspace's root), its folder from the workspace's root,
 * whether its package.json has a `build` script, and whether it has a
 * `version` (Yarn 1 ignores a workspace package without one).
 */
type OrderedPackage = { ref: string; at: string; build: boolean; version: boolean };

/** What azine reads of a workspace package's package.json for its build order. */
const memberJson = z.object({
  name: lenient(z.string()),
  version: lenient(z.string()),
  scripts: lenient(z.object({ build: lenient(z.string()) })),
  dependencies: lenient(z.record(z.string(), z.json())),
  devDependencies: lenient(z.record(z.string(), z.json())),
  optionalDependencies: lenient(z.record(z.string(), z.json())),
});

/** Folders a workspace's packages are never looked for in. */
const notPackages = new Set(["node_modules"]);

/** How deep below a workspace's root its packages are looked for (`packages/**` reaches `packages/ui/icons`). */
const packageDepth = 4;

type Member = { at: string; name: string | null; build: boolean; version: boolean; dependencies: string[] };

/** The workspace's packages (folders its patterns name that hold a package.json), by path from its root. */
async function membersOf(files: FolderFiles, workspace: WorkspaceRoot): Promise<Member[]> {
  const members: Member[] = [];
  let level = [""];

  for (let depth = 1; depth <= packageDepth; depth += 1) {
    const next: string[] = [];

    for (const parent of level) {
      for (const entry of (await files.list(parent)).toSorted()) {
        const path = parent === "" ? entry : `${parent}/${entry}`;

        if (entry.startsWith(".") || notPackages.has(entry) || (await files.isFile(path)) || !(await files.hasPath(path))) continue;

        next.push(path);

        const found = isPackageOf(workspace, path) ? await jsonOf(files, `${path}/package.json`, memberJson) : null;

        if (found === null) continue;

        const name = found.name?.trim() ?? "";

        members.push({ at: path, name: name === "" ? null : name, build: found.scripts?.build !== undefined, version: (found.version?.trim() ?? "") !== "", dependencies: Object.keys({ ...found.dependencies, ...found.devDependencies, ...found.optionalDependencies }) });
      }
    }

    level = next;
  }

  return members;
}

/**
 * The package at `at` (from the workspace's root) and its internal
 * dependencies, in build order: each package after the workspace's
 * packages its package.json depends on (dependencies, devDependencies and
 * optionalDependencies naming another package of the workspace), deepest
 * first, each once; a cycle is broken where it closes. azine's own
 * reading of the workspace, for npm's `-w` list and Yarn 1's chain. Empty
 * when no package is at `at`.
 */
export async function buildOrderOf(files: FolderFiles, workspace: WorkspaceRoot, at: string): Promise<OrderedPackage[]> {
  const members = await membersOf(files, workspace);
  const own = members.find((member) => member.at === at);

  return own === undefined ? [] : orderFrom(members, own);
}

/** `start` and the members it depends on, each after its own dependencies, deepest first, each once. */
function orderFrom(members: Member[], start: Member): OrderedPackage[] {
  const byName = new Map(members.flatMap((member) => (member.name === null ? [] : [[member.name, member] as const])));
  const order: Member[] = [];
  const seen = new Set<Member>();

  const visit = (member: Member) => {
    if (seen.has(member)) return;

    seen.add(member);

    for (const dependency of member.dependencies) {
      const found = byName.get(dependency);

      if (found !== undefined) visit(found);
    }

    order.push(member);
  };

  visit(start);

  return order.map((member) => ({ ref: member.name ?? member.at, at: member.at, build: member.build, version: member.version }));
}

/**
 * The build of an App at a JS workspace's root: each workspace package the
 * root's package.json depends on that has a `build` script, deepest first,
 * then the root's own `build` when it has one, as a package App's
 * dependencies are built:
 * - pnpm: `pnpm --filter <dep> run build && … && pnpm run build`
 * - npm: `npm run build -w <dep> … --if-present && npm run build`
 * - Yarn 1 and 2+: `yarn workspace <dep> run build && … && yarn run build`
 * - Turborepo: `<pm> turbo run build --filter=<dep> … && <pm> run build`
 * `order` is every package it builds first (for Yarn 1's version check).
 * Null when no such package has a `build` script (Railpack's own build
 * runs the root's), or for a manager azine writes no commands for.
 */
type RootBuild = { buildCommand: string; order: OrderedPackage[] };

export async function rootBuildOf(files: FolderFiles, workspace: WorkspaceRoot): Promise<RootBuild | null> {
  const slug = workspace.manager.slug;

  if (!writesCommandsFor(slug)) return null;

  const found = await jsonOf(files, "package.json", memberJson);

  if (found === null) return null;

  const root: Member = { at: ".", name: null, build: false, version: true, dependencies: Object.keys({ ...found.dependencies, ...found.devDependencies, ...found.optionalDependencies }) };
  const order = orderFrom(await membersOf(files, workspace), root).filter((entry) => entry.at !== ".");
  const built = order.filter((entry) => entry.build);

  if (built.length === 0) return null;

  const selectors = built.map((entry) => packageSelector(entry.ref === entry.at ? null : entry.ref, entry.at));
  const runner = slug === "npm" ? "npx" : slug;

  const first =
    (await usesTurbo(files)) ? `${runner} turbo run build ${selectors.map((selector) => `--filter=${selector}`).join(" ")}`
    : slug === "pnpm" ? selectors.map((selector) => `pnpm --filter ${selector} run build`).join(" && ")
    : slug === "npm" ? `npm run build ${built.map((entry) => `-w ${entry.ref}`).join(" ")} --if-present`
    : built.map((entry) => `yarn workspace ${entry.ref} run build`).join(" && ");

  const own = found.scripts?.build === undefined ? [] : [`${slug} run build`];

  return { buildCommand: [first, ...own].join(" && "), order };
}

/** Whether the workspace builds with Turborepo: a `turbo.json` at its root and `turbo` among the root package.json's dependencies. */
export async function usesTurbo(files: DetectorFiles): Promise<boolean> {
  if (!(await files.isFile("turbo.json"))) return false;

  const root = await jsonOf(files, "package.json", packageJson);

  return root?.dependencies?.["turbo"] !== undefined || root?.devDependencies?.["turbo"] !== undefined;
}

/** Where a workspace Function App's build leaves its flat folder inside the build (Railpack builds in `/app`). */
export const functionAppFolder = "/app/.azine/function-app";

/**
 * A Yarn workspace's line, which decides its commands: Yarn 1
 * (`classic`), or Yarn 2 and later (`berry`).
 */
export type YarnLine = "classic" | "berry";

/**
 * A package as the commands that build it name it: pnpm's selector, its
 * folder from the workspace's root, its package.json's name (null for
 * none), and for a Yarn workspace its line.
 */
export type PackageRef = { selector: string; at: string; name: string | null; yarn?: YarnLine; turbo?: boolean; order?: OrderedPackage[] };

/**
 * The Yarn line of the workspace whose root `files` reads: Yarn 2 and later
 * write a `.yarnrc.yml` and a yarn.lock that opens its entries with
 * `__metadata:`; Yarn 1's opens with `# yarn lockfile v1` (Yarn's docs,
 * yarnpkg.com "Migration", read 2026-11-23: "the lockfile format changed";
 * not run). Neither found reads as Yarn 1, which needs no file of its own.
 */
export async function yarnLineOf(files: DetectorFiles): Promise<YarnLine> {
  if (await files.isFile(".yarnrc.yml")) return "berry";

  const lock = await textOf(files, "yarn.lock");

  return lock !== null && /^__metadata:/m.test(lock) ? "berry" : "classic";
}

/**
 * The package and the `node_modules` the install left at the workspace's
 * root, copied into the flat folder with every link followed (internal
 * packages are links there), the package's own link left out.
 */
function copiedFlat(ref: PackageRef): string[] {
  const self = ref.name === null ? [] : [`rm -rf ${functionAppFolder}/node_modules/${ref.name}`];

  return [`mkdir -p ${functionAppFolder}/node_modules`, `cp -RL node_modules/. ${functionAppFolder}/node_modules/`, ...self, `cp -RL ${ref.at}/. ${functionAppFolder}/`];
}

/**
 * Yarn's install of a package's production dependencies at the
 * workspace's root, written from Yarn's documentation and marked a guess
 * (not run; its proof is a run on real Azure):
 * - Yarn 2+: `yarn workspaces focus --production`, run in the package's
 *   folder, installs that workspace alone with its regular dependencies
 *   (yarnpkg.com/cli/workspaces/focus, read 2026-11-23; built into Yarn 4,
 *   the workspace-tools plugin's before). `YARN_NODE_LINKER=node-modules`
 *   makes it a `node_modules` tree rather than Plug'n'Play, which nothing
 *   outside Yarn can load (yarnpkg.com/configuration/yarnrc, `nodeLinker`,
 *   and its note that every setting can be set as a `YARN_` variable).
 * - Yarn 1: `yarn install --frozen-lockfile --production` at the root
 *   installs every workspace's regular dependencies, hoisted, from the lock
 *   file, internal packages as links (classic.yarnpkg.com/en/docs/cli/install,
 *   read 2026-11-23): more than the package needs, never less.
 */
export function yarnInstall(ref: PackageRef, line: YarnLine): string {
  return line === "berry" ? `(cd ${ref.at} && YARN_NODE_LINKER=node-modules yarn workspaces focus --production)` : "yarn install --frozen-lockfile --production";
}

/**
 * The command Railpack's build runs at the workspace's root for a package
 * that is a Function App: the package built with its internal dependencies
 * (the manager's build command, `workspaceCommands`), then a flat,
 * self-contained folder of it with its production dependencies at
 * `functionAppFolder`, internal packages as real files, never links. pnpm:
 * `deploy --prod` with `node-linker=hoisted` (pnpm's linked layout loses
 * native bindings once zipped: seen on Azure 2026-11-20). npm: `npm ci
 * --omit=dev --workspace` at the root, the lock file's versions, then that
 * `node_modules` and the package copied with every link followed (seen with
 * npm 10, 2026-11-23: the package's dependencies alone, internal ones as
 * links), the package's own link left out. Yarn: its install (`yarnInstall`,
 * a guess), then the same copy. Null for a manager azine writes no build
 * command for.
 */
export function functionAppFolderCommand(slug: string, ref: PackageRef): string | null {
  const build = workspaceCommands(slug, ref)?.buildCommand;

  if (build === undefined) return null;

  if (slug === "pnpm") return `${build} && pnpm --filter ${ref.selector} deploy --prod --config.node-linker=hoisted ${functionAppFolder}`;

  if (slug === "npm") return [build, `npm ci --omit=dev --workspace ${ref.at}`, ...copiedFlat(ref)].join(" && ");

  if (slug === "yarn") return [build, yarnInstall(ref, ref.yarn ?? "classic"), ...copiedFlat(ref)].join(" && ");

  return null;
}

/**
 * How pnpm's `--filter` names a package (pnpm 9.12.0, seen 2026-11-23): by
 * its name, else by its folder from the workspace's root in braces
 * (`{./apps/api}`), which `...` follows as it follows a name.
 */
export function packageSelector(name: string | null, folder: string): string {
  return name ?? `{./${folder}}`;
}

/** The name a package's package.json gives it, or null for none. */
export async function packageNameOf(files: DetectorFiles): Promise<string | null> {
  const found = await jsonOf(files, "package.json", z.object({ name: lenient(z.string()) }));
  const name = found?.name?.trim();

  return name === undefined || name === "" ? null : name;
}

/** A glob as a workspace file writes it (`apps/*`, `packages/**`, `./tools/cli`) as a whole-path RegExp. */
function globRegExp(pattern: string): RegExp {
  const trimmed = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  let source = "";

  for (let index = 0; index < trimmed.length; index += 1) {
    const char = trimmed.charAt(index);

    if (char === "*" && trimmed.charAt(index + 1) === "*") {
      // `**/` matches no folder too.
      const slash = trimmed.charAt(index + 2) === "/";

      source += slash ? "(?:.*/)?" : ".*";
      index += slash ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else if (char === "?") source += "[^/]";
    else source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }

  return new RegExp(`^${source}$`);
}

/** Whether the folder at `path` (relative to the workspace's root, never the root itself) is one of the workspace's packages. */
export function isPackageOf(workspace: WorkspaceRoot, path: string): boolean {
  if (path === "" || path === ".") return false;

  const included = workspace.patterns.filter((pattern) => !pattern.startsWith("!"));
  const excluded = workspace.patterns.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1));

  return included.some((pattern) => globRegExp(pattern).test(path)) && !excluded.some((pattern) => globRegExp(pattern).test(path));
}

/**
 * Dependencies that make a folder a web server: server frameworks of Node,
 * Python, Ruby, Rust and Go that the copied data doesn't name, or names only
 * as a language.
 */
const serverPackages = ["express", "fastify", "hono", "koa", "@nestjs/core", "next", "@hapi/hapi", "restify", "polka", "h3", "elysia", "@adonisjs/core", "@remix-run/serve", "@sveltejs/kit", "nuxt", "astro"];
const serverPythonPackages = ["fastapi", "flask", "django", "starlette", "litestar", "aiohttp", "sanic", "tornado", "uvicorn", "gunicorn", "bottle", "falcon", "quart"];
const serverOtherPackages = [/^\s*gem\s+['"](rails|sinatra|puma|hanami|roda)['"]/m, /^\s*(actix-web|axum|rocket|warp|poem|tide)\s*=/m, /github\.com\/(gin-gonic\/gin|labstack\/echo|gofiber\/fiber|go-chi\/chi)/];

/** What an entry file of a web server calls, with Go's and Deno's own. */
const listens = /\.listen\(|\bcreateServer\b|\bBun\.serve\b|\bDeno\.serve\b|\buvicorn\.run\b|\bListenAndServe(TLS)?\(/;

/** The copied data's names for a language rather than a framework: a folder they name still needs a sign of a web server. */
const languagesOnly = new Set(["python", "rust", "node", "go"]);

/** Entry files read for `listens`, besides those package.json and the Dockerfile name. */
const entryFiles = ["index.js", "index.mjs", "index.cjs", "index.ts", "server.js", "server.mjs", "server.cjs", "server.ts", "app.js", "app.mjs", "app.ts", "main.js", "main.mjs", "main.ts", "src/index.js", "src/index.ts", "src/server.js", "src/server.ts", "src/main.js", "src/main.ts", "src/app.js", "src/app.ts", "main.py", "app.py", "server.py", "main.go", "cmd/server/main.go", "cmd/api/main.go"];

/** Whether a relative path stays in the folder: not absolute (`/…`), and no `..` step out of it. */
export function staysInFolder(path: string): boolean {
  return !path.startsWith("/") && !path.split("/").includes("..");
}

/** Files a command line names (`node dist/server.js`, `["python", "worker.py"]`), relative to the folder. */
function filesNamed(command: string): string[] {
  return [...command.matchAll(/[\w./-]+\.(?:[cm]?js|[cm]?ts|py|go)\b/g)].flatMap((match) => {
    const path = match[0].replace(/^\.\//, "");

    return staysInFolder(path) ? [path] : [];
  });
}

/** Whether the folder has a static site Railpack serves with Caddy. */
async function staticSite(files: DetectorFiles): Promise<boolean> {
  for (const path of ["index.html", "public/index.html", "Staticfile"]) {
    if (await files.isFile(path)) return true;
  }

  return false;
}

/**
 * Whether a JS workspace's package is a library rather than an App (the
 * user, 2026-11-24): a package.json without a `start` script, in a folder
 * with no Dockerfile, no `host.json` and no framework azine recognises
 * beyond a language. No web-server guess: a package with only `main` is a
 * library.
 */
export async function isLibrary(files: DetectorFiles, detection: Detection): Promise<boolean> {
  if (detection.build !== "railpack") return false;

  if (detection.framework !== null && !languagesOnly.has(detection.framework.slug)) return false;

  const found = await jsonOf(files, "package.json", packageJson);

  return found !== null && (found.scripts?.start?.trim() ?? "") === "";
}

/**
 * Whether the folder looks like a web server: a framework the copied data
 * names (not a language alone), a server framework among its dependencies,
 * an `EXPOSE` in its Dockerfile, a static site, or `.listen(`,
 * `createServer`, `Bun.serve`, `uvicorn.run` (or Go's `ListenAndServe`,
 * Deno's `Deno.serve`) in an entry file.
 */
export async function looksLikeWebServer(files: DetectorFiles, detection: Detection): Promise<boolean> {
  if (detection.build === "railpack" && detection.framework !== null && !languagesOnly.has(detection.framework.slug)) return true;

  const dockerfile = await textOf(files, "Dockerfile");

  if (dockerfile !== null && /^\s*EXPOSE\s+\S/im.test(dockerfile)) return true;

  const found: PackageJson = (await jsonOf(files, "package.json", packageJson)) ?? {};
  const dependencies = new Set([...Object.keys(found.dependencies ?? {}), ...Object.keys(found.devDependencies ?? {})]);

  if (serverPackages.some((name) => dependencies.has(name))) return true;

  const python = ((await Promise.all(["requirements.txt", "pyproject.toml", "Pipfile"].map((path) => textOf(files, path)))).join("\n")).toLowerCase();

  if (serverPythonPackages.some((name) => new RegExp(`(^|[\\s"'\\[,])${name}([\\s"'<>=~!\\[,;]|$)`, "m").test(python))) return true;

  const others = (await Promise.all(["Gemfile", "Cargo.toml", "go.mod"].map((path) => textOf(files, path)))).join("\n");

  if (serverOtherPackages.some((pattern) => pattern.test(others))) return true;

  if (await staticSite(files)) return true;

  const start = found.scripts?.start ?? "";
  const main = found.main === undefined ? [] : [found.main.replace(/^\.\//, "")];
  const commands = (dockerfile ?? "").split(/\r?\n/).filter((line) => /^\s*(CMD|ENTRYPOINT)\s/i.test(line)).join(" ");
  const named = [...main, ...filesNamed(start), ...filesNamed(commands), ...entryFiles];

  for (const path of new Set(named)) {
    const text = await textOf(files, path);

    if (text !== null && listens.test(text)) return true;
  }

  return false;
}
