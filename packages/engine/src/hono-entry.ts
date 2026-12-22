// Hono on Azure Functions without Nitro: where a Hono App exports its app,
// read as text and never run, and the files azine adds to what it uploads
// for it: a small entry file that registers one HTTP function on
// `{*path}` and hands each request to the app's `fetch`, a `host.json`
// with `routePrefix: ""`, and its `package.json` with `main` naming that
// entry and `@azure/functions` v4 when the project lacks it. Never written
// to the developer's folder: the CLI puts them in the zip.

import { z } from "zod";

import { bundleOf, compilesWith, functionFiles, httpFunctionSource, layoutOf, optionalString, outputOf, parsedJson, plainPath, readJson, scriptExtension, sourcesOf, startsTheApp, toCookieSource, typeScriptExtension, withExtensions } from "./entry-files.ts";
import { withoutComments } from "./next-config.ts";
import { defaultPort } from "./target.ts";
import { staysInFolder } from "./workspace.ts";

import type { AddedFile, Layout } from "./entry-files.ts";
import type { DetectorFiles } from "./vercel/matcher.ts";

/**
 * Where the Hono app is exported from: the module the entry file imports
 * (the build output, or the file azine bundles a TypeScript source into,
 * never `src/*.ts`), by path from the App's folder; the TypeScript source
 * azine bundles into it (`compile`), for an App whose build azine doesn't
 * use, and then, when the App has a build script all the same (one that
 * doesn't start the App, `startsTheApp`), the build output that script
 * writes (`built`), which the server entry on Container Apps imports,
 * Railpack running the script there; and
 * whether the App serves itself on Container Apps, so azine adds no server
 * entry there: the source
 * that exports the app imports `@hono/node-server` or calls `serve(`, the
 * folder is a Bun project (Bun serves a default export with `fetch` on
 * PORT itself), or its own `railpack.json` sets a start command or can't
 * be read.
 */
export type HonoEntry = { module: string; serves: boolean; compile?: string; built?: string };

/** The usual entry files of an App with a compiler build script, in order: index, server, app, src/index; .ts or .js. */
const usualEntries = ["index", "server", "app", "src/index"].flatMap((name) => [`${name}.ts`, `${name}.js`]);

/** The entry files of an App azine bundles, in order: index, server, app, then the same under src/; JavaScript, then TypeScript. */
const bundledEntries = withExtensions(["index", "server", "app", "src/index", "src/server", "src/app"]);

/** A default export, ESM's or CommonJS's: `export default app`, `export { app as default }`, `module.exports = app`. */
const defaultExport = /\bexport\s+default\b|\bexport\s*\{[^}]*\bas\s+default\b[^}]*\}|\bmodule\.exports\s*=/;

/** An `exports` entry's conditions azine reads, as the paths they name in the order it tries them. */
const conditionsSchema = z
  .looseObject({ import: optionalString, node: optionalString, default: optionalString, require: optionalString })
  .transform((conditions) => [conditions.import, conditions.node, conditions.default, conditions.require].filter((path) => path !== undefined));

/** The paths `exports` names for the package's root: one path, or `.`'s path or conditions, or the root's conditions; none when it names none. */
const exportsSchema = z
  .union([
    z.string().transform((path) => [path]),
    z.looseObject({ ".": z.string() }).transform((exports) => [exports["."]]),
    z.looseObject({ ".": conditionsSchema }).transform((exports) => exports["."]),
    conditionsSchema,
  ])
  .catch([]);

/** What `package.json` says of where the App starts and whether it builds; anything unreadable reads as unsaid. */
const manifestSchema = z.looseObject({ main: optionalString, exports: exportsSchema, scripts: z.looseObject({ build: optionalString }).optional().catch(undefined) });

/**
 * Where the App exports its Hono app: from `package.json`'s
 * `exports` or `main`, then the usual entry files (`bundledEntries`
 * when the App has no compiler build script), the first whose source has a
 * default export. A `.js` path is imported as it is; a `.js` path the
 * folder doesn't hold yet (`dist/index.js`) stands for the TypeScript
 * source checked in its place. A TypeScript source is imported through its
 * build output when `package.json`'s build script calls a compiler, else
 * through the file azine bundles it into. Null when none is found: an App
 * that only calls `serve()` (Hono's Node template) exports nothing
 * Functions can call.
 */
export async function findHonoEntry(files: DetectorFiles): Promise<HonoEntry | null> {
  const manifest = await readJson(files, "package.json", manifestSchema);
  const builds = compilesWith(manifest?.scripts?.build);
  const layout: Layout = await layoutOf(files);

  // A path out of the folder (`/…`, `../…`) is no entry azine uploads.
  const named = [...(manifest?.exports ?? []), ...(manifest?.main === undefined ? [] : [manifest.main])].flatMap((written) => {
    const path = plainPath(written);

    return staysInFolder(path) ? [path] : [];
  });

  const exportsApp = async (source: string) => (await files.isFile(source)) && defaultExport.test(withoutComments(await files.readFile(source)));
  const found = async (module: string, source: string): Promise<HonoEntry> => ({ module, serves: await servesItself(files, source) });
  // A TypeScript source: its build output when the App compiles it, else the bundle azine makes of it. A build script that starts the
  // App writes no output, so Container Apps imports the bundle too.
  const anyBuild = manifest?.scripts?.build !== undefined && !startsTheApp(manifest.scripts.build);
  const fromSource = async (output: string, source: string): Promise<HonoEntry> => (builds ? found(output, source) : { ...(await found(bundleOf(source), source)), compile: source, ...(anyBuild && { built: output }) });

  for (const path of [...named, ...(builds ? usualEntries : bundledEntries)]) {
    if (scriptExtension.test(path)) {
      if (await files.isFile(path)) {
        if (await exportsApp(path)) return found(path, path);

        continue;
      }

      for (const source of sourcesOf(path, layout)) {
        if (await exportsApp(source)) return fromSource(path, source);
      }
    } else if (typeScriptExtension.test(path) && (await exportsApp(path))) {
      return fromSource(outputOf(path, layout), path);
    }
  }

  return null;
}

/** A server the module starts itself: `@hono/node-server` imported or required, or a `serve(` call (`serve(app)`, `Bun.serve(…)`, `Deno.serve(…)`). */
const startsServer = /["']@hono\/node-server["']|\bserve\s*\(/;

/** Bun's lockfiles: a Bun project, which Railpack runs with Bun. */
const bunLockfiles = ["bun.lock", "bun.lockb"];

/** The folder's own Railpack config, as Railpack reads it by default. */
const railpackConfigFile = "railpack.json";

/**
 * The folder's own Railpack config as azine reads it, once for detection
 * and once to add the server entry to it (`honoServerConfig`): the parts
 * azine adds to, and the start command that tells whether it starts the
 * App; the rest is kept as it is. One schema for both reads, so a config
 * detection accepts is never dropped when the entry is added.
 */
const railpackConfigSchema = z.looseObject({
  steps: z.looseObject({ build: z.looseObject({ commands: z.array(z.unknown()).optional(), assets: z.record(z.string(), z.string()).optional() }).optional() }).optional(),
  deploy: z.looseObject({ startCommand: z.string().optional() }).optional(),
});

/** Whether the App serves itself on Container Apps (`HonoEntry.serves`), from the source that exports its app. */
async function servesItself(files: DetectorFiles, source: string): Promise<boolean> {
  if (startsServer.test(withoutComments(await files.readFile(source)))) return true;

  for (const lockfile of bunLockfiles) if (await files.isFile(lockfile)) return true;

  if (!(await files.isFile(railpackConfigFile))) return false;

  const own = await readJson(files, railpackConfigFile, railpackConfigSchema);

  return own === null || own.deploy?.startCommand !== undefined;
}

/**
 * The entry file: `@azure/functions` by its default
 * import (it is CommonJS: a named ESM import of `HttpResponse` fails),
 * streaming on, one anonymous HTTP function on `{*path}` for every method,
 * each request handed to the app's `fetch`, and every `Set-Cookie` passed
 * as `cookies` (in `headers` only the last survived, observed 2026-11-18). The app is the
 * module's default export, or its `default` when a CommonJS build wraps
 * it; an entry that finds no `fetch` throws, so Azure lists no function.
 */
function entrySource(module: string): string {
  return `// Written by azine: Azure Functions hands every request to the Hono app ${module} exports.
import functions from "@azure/functions";
import * as exported from "./${module}";

const { app, HttpResponse } = functions;
const hono = [exported.default, exported.default?.default, exported].find((candidate) => typeof candidate?.fetch === "function");

if (hono === undefined) throw new Error("azine: ${module} has no default export with a fetch method, so there is no Hono app to serve");

${toCookieSource}

${httpFunctionSource(`    const bodyless = request.method === "GET" || request.method === "HEAD";
    const response = await hono.fetch(new Request(request.url, { method: request.method, headers: request.headers, body: bodyless ? undefined : request.body, duplex: "half" }));
    const headers = new Headers(response.headers);

    headers.delete("set-cookie");

    return new HttpResponse({ status: response.status, headers, cookies: response.headers.getSetCookie().map(toCookie), body: response.body });`)}`;
}

/**
 * The files azine adds to a Hono App's upload for Functions: the entry
 * file, `host.json`, and `package.json` with `main` naming the entry (the
 * Functions host loads what `main` names) and `@azure/functions` among the
 * dependencies when neither its dependencies nor its devDependencies list
 * it. The App's `package.json` text in, never written back to its folder.
 */
export function honoFunctionFiles(packageJson: string, entry: HonoEntry): AddedFile[] {
  return functionFiles(packageJson, entrySource(entry.module), entry.compile !== undefined);
}

/** The `@hono/node-server` version the server entry runs on (checked 2026-11-21: published 2026-11-12 by Hono's author, no dependencies or install scripts, peer `hono` ^4 || ^5, Node >= 20; OSV.dev clean that day). */
export const honoNodeServerVersion = "2.1.8";

/** The server entry azine adds to a Hono App on Container Apps, by path from the App's folder in the image (`/app`), its package in `.azine/node_modules` beside it. */
export const honoServerFile = ".azine/server.mjs";

/** The name of the Railpack asset the entry is written from. */
const serverAsset = "azine-hono-server";

/** The name of the Railpack asset the bundle of a TypeScript App's source is written from. */
const bundleAsset = "azine-hono-bundle";

/**
 * The server entry: the app found as the Functions entry finds
 * it, served by `@hono/node-server` on PORT (azine always sets it; 8080
 * when the image runs without it). It throws on start when the module has
 * no `fetch`, so the revision fails instead of answering nothing.
 */
function serverSource(module: string): string {
  return `// Written by azine: serves the Hono app ${module} exports on PORT, with @hono/node-server.
import { serve } from "@hono/node-server";
import * as exported from "../${module}";

const hono = [exported.default, exported.default?.default, exported].find((candidate) => typeof candidate?.fetch === "function");

if (hono === undefined) throw new Error("azine: ${module} has no default export with a fetch method, so there is no Hono app to serve");

serve({ fetch: (...request) => hono.fetch(...request), port: Number(process.env.PORT ?? ${String(defaultPort)}) });
`;
}

/**
 * The install of `@hono/node-server` into `.azine` alone: the App's
 * package.json, lockfile and node_modules untouched, whatever its package
 * manager. Peer dependencies are left out, so `hono` resolves from the
 * App's own node_modules: one Hono. No install scripts.
 */
const serverInstall = `npm install --prefix .azine --no-save --no-package-lock --legacy-peer-deps --ignore-scripts --no-audit --no-fund @hono/node-server@${honoNodeServerVersion}`;

/**
 * The Railpack config a Hono App on Container Apps is prepared with when
 * azine adds its server entry, passed to
 * `railpack prepare --config-file`: the App's own `railpack.json` (`own`,
 * null for none) with its commands after Railpack's build step (`...`, or
 * the App's own build commands, or the build command set, since a config's
 * commands win over `--build-cmd`; none for an App azine bundles, whose
 * `build` script, if it has one, starts it and would never finish, as on
 * Functions): for a TypeScript App azine bundles,
 * one writes the bundle beside its source (`bundle`); one writes the entry;
 * the last installs its package; and the entry as the start command. Nothing is
 * written to the App's folder. Null when `own` can't be read as detection
 * reads it (`railpackConfigSchema`): the App then serves itself through
 * its own config, as detection says of such a folder, rather than its
 * config being dropped (only a file changed between detection and the
 * build gets here).
 */
export function honoServerConfig(entry: HonoEntry, own: string | null, buildCommand: string | undefined, bundle: AddedFile | null = null): string | null {
  const parsed = own === null ? {} : parsedJson(own, railpackConfigSchema);

  if (parsed === null) return null;

  const build = parsed.steps?.build ?? {};
  const commands = build.commands ?? (buildCommand === undefined ? (bundle === null ? ["..."] : []) : [buildCommand]);

  const config = {
    ...parsed,
    steps: {
      ...parsed.steps,
      build: {
        ...build,
        assets: { ...build.assets, [serverAsset]: serverSource(entry.module), ...(bundle !== null && { [bundleAsset]: bundle.text }) },
        commands: [...commands, ...(bundle === null ? [] : [{ path: bundle.path, name: bundleAsset }]), { path: honoServerFile, name: serverAsset }, serverInstall],
      },
    },
    deploy: { ...parsed.deploy, startCommand: `node ${honoServerFile}` },
  };

  return `${JSON.stringify(config, null, 2)}\n`;
}
