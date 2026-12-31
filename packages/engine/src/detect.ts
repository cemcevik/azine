// Detection: what an App's folder is, read through a port the caller
// hands in (no `node:*` here, so a caller can read a folder its own way); its
// Framework, and so where it goes and why, is framework.ts's. In order: a
// Dockerfile; a framework Vercel's copied data names (which names FastAPI,
// Flask, Django and plain Python too); a folder Railpack's generic path builds;
// else nothing, which is DETECT_NONE.

import { isDotnetLibrary, isDotnetWeb } from "./dotnet.ts";
import { detectExpress } from "./express-entry.ts";
import { onlyBuildsAgainstFramework } from "./framework-library.ts";
import { findHonoEntry } from "./hono-entry.ts";
import { z } from "zod";

import { nextOutput } from "./next-config.ts";
import { frameworks } from "./vercel/data.ts";
import { detectFrameworks } from "./vercel/matcher.ts";
import { isLibrary, isPackageOf, looksLikeWebServer, workspaceAt } from "./workspace.ts";

import type { ExpressDetection } from "./express-entry.ts";
import type { HonoEntry } from "./hono-entry.ts";
import type { NextOutput } from "./next-config.ts";
import type { DetectorFiles } from "./vercel/matcher.ts";
import type { WorkspaceRoot } from "./workspace.ts";

/** What detection reads of a folder, by paths relative to it: the matcher's reads, and the names a folder holds. */
export type FolderFiles = DetectorFiles & {
  /** The names of the entries in the folder at `path` (`""` for the folder itself); none when it isn't one. */
  list(path: string): Promise<string[]>;
};

/** A framework the copied data names, by its slug (`nextjs`, `express`, `fastapi`) and its name as people know it (`Next.js`); what azine builds and runs is its Framework (framework.ts). */
export type NamedFramework = { slug: string; name: string };

/**
 * What a folder is: built from its own Dockerfile, or by Railpack, with the
 * framework the copied data names, or none when only Railpack's generic
 * path knows the folder. A Next.js App carries what its `next.config`
 * says of `output`: a literal `'export'` is a static site. A Hono App
 * carries where it exports its app, null when azine finds no export
 * Functions can call.
 */
export type Detection = { build: "dockerfile" } | { build: "railpack"; framework: NamedFramework | null; next?: NextOutput; hono?: HonoEntry | null; express?: ExpressDetection };

/**
 * Files Railpack 0.42's providers build a folder from, each found to make
 * `railpack prepare` succeed on a folder holding only it (observed with
 * Railpack 0.42.0, 2026-11-17); a folder with none of these, nor a
 * `.csproj`, is one Railpack refuses.
 */
const railpackFiles = [
  "package.json",
  "requirements.txt",
  "pyproject.toml",
  "Pipfile",
  "main.py",
  "app.py",
  "server.py",
  "go.mod",
  "go.work",
  "main.go",
  "index.php",
  "composer.json",
  "Gemfile",
  "Cargo.toml",
  "mix.exs",
  "deno.json",
  "deno.jsonc",
  "gleam.toml",
  "CMakeLists.txt",
  "pom.xml",
  "pom.atom",
  "gradlew",
  "Staticfile",
  "index.html",
  "public/index.html",
  "start.sh",
];

/** Whether the folder holds one of `names`, or a `.csproj`. */
async function holdsAnyOf(files: FolderFiles, names: readonly string[]): Promise<boolean> {
  for (const path of names) {
    if (await files.isFile(path)) return true;
  }

  return (await files.list("")).some((name) => name.endsWith(".csproj"));
}

/** Whether Railpack's generic path builds the folder: it holds a file one of Railpack's providers builds from. */
function railpackBuilds(files: FolderFiles): Promise<boolean> {
  return holdsAnyOf(files, railpackFiles);
}

/** Hono, as the copied data names it. */
const hono: NamedFramework = { slug: "hono", name: "Hono" };

/** Server frameworks besides Hono: `hono` among a folder's dependencies with none of these is a Hono App the copied data's entry files missed. */
const otherServers = ["express", "fastify", "koa", "@nestjs/core", "next", "@hapi/hapi", "restify", "polka", "h3", "elysia", "@adonisjs/core", "@remix-run/serve", "@sveltejs/kit", "nuxt", "astro"];

const dependencyLists = z.looseObject({ dependencies: z.record(z.string(), z.unknown()).optional().catch(undefined), devDependencies: z.record(z.string(), z.unknown()).optional().catch(undefined) });

/** Whether `package.json` lists `hono` and no other server framework among its dependencies or devDependencies. */
async function honoAlone(files: FolderFiles): Promise<boolean> {
  if (!(await files.isFile("package.json"))) return false;

  let manifest: z.infer<typeof dependencyLists>;

  try {
    manifest = dependencyLists.parse(JSON.parse(await files.readFile("package.json")));
  } catch {
    return false;
  }

  const listed = new Set([...Object.keys(manifest.dependencies ?? {}), ...Object.keys(manifest.devDependencies ?? {})]);

  return listed.has(hono.slug) && !otherServers.some((name) => listed.has(name));
}

/** A native Azure Functions project, as detection names it and the App line shows it: framework.ts's `azure-functions` Framework. */
export const azureFunctions: NamedFramework = { slug: "azure-functions", name: "Azure Functions (host.json)" };

/** What the folder is, or null when nothing azine or Railpack knows builds it. */
export async function detect(files: FolderFiles): Promise<Detection | null> {
  if (await files.isFile("Dockerfile")) return { build: "dockerfile" };

  // Its own host.json beside a package.json: a Node project written for Azure Functions.
  if ((await files.isFile("host.json")) && (await files.isFile("package.json"))) return { build: "railpack", framework: azureFunctions };

  const [named] = await detectFrameworks(files, frameworks);

  if (named?.slug === "nextjs") return { build: "railpack", framework: { slug: named.slug, name: named.name }, next: await nextOutput(files) };

  // Hono, by the copied data or by its package alone, with where it exports its app.
  if (named?.slug === hono.slug || (named === undefined && (await honoAlone(files)))) return { build: "railpack", framework: hono, hono: await findHonoEntry(files) };

  // Express, with the file that starts it and its websocket package, for Functions.
  if (named?.slug === "express") return { build: "railpack", framework: { slug: named.slug, name: named.name }, express: await detectExpress(files) };

  if (named !== undefined) return { build: "railpack", framework: { slug: named.slug, name: named.name } };

  return (await railpackBuilds(files)) ? { build: "railpack", framework: null } : null;
}

/**
 * A folder root detection found: its path from the root (`.` for the root
 * itself, `web`, `apps/web`), what it is, whether it looks like a web
 * server (one that doesn't starts unticked), and the JS workspace it is a
 * package of, if any (WORKSPACE_APP_UNSUPPORTED).
 */
export type FoundApp = { path: string; detection: Detection; web: boolean; workspace: AppWorkspace | null };

/** The JS workspace an App is a package of: its root, by path from the folder root detection ran in (`.`, `frontend`, `../..` above it), its manager's name (`pnpm`, `Yarn`) and slug (`pnpm`, `npm`, `yarn`, `nx`, `rush`). */
export type AppWorkspace = { path: string; manager: string; slug: string };

/**
 * A folder root detection skipped as a library, with no Dockerfile and no
 * `host.json`. `js`: a package with no `start` script, which is in a JS
 * workspace with no framework beyond a language, or only builds against a
 * framework. `dotnet`: a project that builds no program.
 */
export type FoundLibrary = { path: string; language: "js" | "dotnet"; workspace: AppWorkspace | null };

/** What root detection finds: the Apps, and the libraries it skipped, each by path from the folder it ran in. */
export type FoundApps = { apps: FoundApp[]; libraries: FoundLibrary[] };

/**
 * A workspace whose root is above the folder root detection runs in (a
 * deploy in `packages/admin` of a pnpm workspace): its root by path from
 * that folder (`../..`), and that folder by path from its root
 * (`packages/admin`).
 */
export type OuterWorkspace = WorkspaceRoot & { path: string; at: string };

/** Folders root detection never looks in, besides hidden ones: dependencies, fixtures and docs are never Apps. */
const skippedFolders = new Set(["node_modules", "test", "tests", "docs"]);

/**
 * What makes a folder below the root an App: a Dockerfile, or a project
 * file a build starts from. A file only Railpack's generic path reads on
 * its own (`index.html`, `main.py`, `start.sh`) doesn't, so a Next.js
 * App's `public/` or `out/` is never taken for one.
 */
const projectFiles = ["Dockerfile", "package.json", "requirements.txt", "pyproject.toml", "Pipfile", "go.mod", "go.work", "composer.json", "Gemfile", "Cargo.toml", "mix.exs", "deno.json", "deno.jsonc", "gleam.toml", "CMakeLists.txt", "pom.xml", "gradlew"];

/** How deep root detection looks: the root's subfolders and theirs (`web/`, `apps/web`). */
const appDepth = 2;

/** The folder at `path` (from the root) as detection reads it: every path relative to it. */
function within(files: FolderFiles, path: string): FolderFiles {
  const at = (inner: string) => (inner === "" ? path : `${path}/${inner}`);

  return { hasPath: (inner) => files.hasPath(at(inner)), isFile: (inner) => files.isFile(at(inner)), readFile: (inner) => files.readFile(at(inner)), list: (inner) => files.list(at(inner)) };
}

/** Whether a folder below the root holds a Dockerfile or a project file (a `.csproj` among them). */
function holdsProject(files: FolderFiles): Promise<boolean> {
  return holdsAnyOf(files, projectFiles);
}

/** The subfolders root detection looks in under `parent` (`.` for the root), by path from the root, in name order. */
async function subfolders(files: FolderFiles, parent: string): Promise<string[]> {
  const names = (await files.list(parent === "." ? "" : parent)).filter((name) => !name.startsWith(".") && !skippedFolders.has(name)).toSorted();
  const folders: string[] = [];

  for (const name of names) {
    const path = parent === "." ? name : `${parent}/${name}`;

    if ((await files.hasPath(path)) && !(await files.isFile(path))) folders.push(path);
  }

  return folders;
}

/**
 * Root detection: every App in the folder
 * and its subfolders to two levels, the folder itself first when it is
 * one, then the others by path. Hidden folders, `node_modules`, `test`,
 * `tests` and `docs` are skipped. The root is an App as `detect` finds it;
 * a folder below it also needs a Dockerfile or a project file. A folder
 * that is an App is still looked in: a Next.js App at the root and an API
 * in `api/` are two. A folder that is a library is no App; it is named
 * among the libraries instead.
 */
export async function findApps(files: FolderFiles, outer: OuterWorkspace | null = null): Promise<FoundApps> {
  const root = await detect(files);
  const below: { path: string; detection: Detection }[] = [];
  // The workspaces whose roots root detection walks through, by path: the folder's own, and those below it whose packages it still reaches.
  const workspaces = new Map<string, WorkspaceRoot>();
  const rootWorkspace = await workspaceAt(files);

  if (rootWorkspace !== null) workspaces.set(".", rootWorkspace);

  let level = ["."];

  for (let depth = 1; depth <= appDepth; depth += 1) {
    const next: string[] = [];

    for (const parent of level) next.push(...(await subfolders(files, parent)));

    for (const path of next) {
      const folder = within(files, path);
      const detection = (await holdsProject(folder)) ? await detect(folder) : null;
      const workspace = depth < appDepth ? await workspaceAt(folder) : null;

      if (workspace !== null) workspaces.set(path, workspace);

      if (detection !== null) below.push({ path, detection });
    }

    level = next;
  }

  const found = [...(root === null ? [] : [{ path: ".", detection: root }]), ...below.toSorted((one, other) => one.path.localeCompare(other.path))];

  const all = await Promise.all(
    found.map(async ({ path, detection }) => {
      const folder = path === "." ? files : within(files, path);
      const workspace = workspaceOf(path, workspaces, outer);

      return { path, detection, web: (await isDotnetWeb(folder)) || (await looksLikeWebServer(folder, detection)), workspace, library: await libraryOf(folder, detection, workspace, workspaces.has(path)) };
    }),
  );

  const libraries = all.flatMap(({ path, workspace, library }) => (library === null ? [] : [{ path, language: library, workspace }]));
  const apps = all.filter((app) => app.library === null).map(({ path, detection, web, workspace }): FoundApp => ({ path, detection, web, workspace }));

  // A JS workspace's root is the workspace, not an App, unless it looks like a web server itself (a Next.js App at the root beside its packages).
  return { apps: apps.filter((app) => !(app.path === "." && rootWorkspace !== null && !app.web && apps.length > 1)), libraries };
}

/** The language of the library the folder is, null when it is an App. A workspace's root (`isRoot`) names frameworks for its packages, not as a library. */
async function libraryOf(folder: FolderFiles, detection: Detection, workspace: AppWorkspace | null, isRoot: boolean): Promise<FoundLibrary["language"] | null> {
  if ((workspace !== null && (await isLibrary(folder, detection))) || (!isRoot && (await onlyBuildsAgainstFramework(folder, detection)))) return "js";

  return detection.build === "railpack" && (await isDotnetLibrary(folder, railpackFiles)) ? "dotnet" : null;
}

/** The workspace the folder at `path` is a package of: the nearest below the root whose patterns name it, then one above the root. */
function workspaceOf(path: string, workspaces: Map<string, WorkspaceRoot>, outer: OuterWorkspace | null): AppWorkspace | null {
  const holding = [...workspaces.entries()]
    .flatMap(([at, workspace]) => {
      if (at === path) return [];

      const inside = at === "." ? path : path.startsWith(`${at}/`) ? path.slice(at.length + 1) : null;

      return inside === null ? [] : [{ at, workspace, inside }];
    })
    .toSorted((one, other) => other.at.length - one.at.length);

  for (const { at, workspace, inside } of holding) {
    if (isPackageOf(workspace, inside)) return { path: at, manager: workspace.manager.name, slug: workspace.manager.slug };
  }

  if (outer !== null && isPackageOf(outer, path === "." ? outer.at : `${outer.at}/${path}`)) return { path: outer.path, manager: outer.manager.name, slug: outer.manager.slug };

  return null;
}

export { workspaceManagerOf } from "./workspace.ts";

/** The detection a saved framework slug stands for, as `frameworkSlug` gives it. */
export function savedDetection(slug: string): Detection {
  if (slug === "dockerfile") return { build: "dockerfile" };

  if (slug === "railpack") return { build: "railpack", framework: null };

  if (slug === azureFunctions.slug) return { build: "railpack", framework: azureFunctions };

  return { build: "railpack", framework: { slug, name: frameworks.find((entry) => entry.slug === slug)?.name ?? slug } };
}
