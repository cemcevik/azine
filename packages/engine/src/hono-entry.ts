// Hono on Azure Functions without Nitro: where a Hono App exports its app,
// read as text and never run, and the files azine adds to what it uploads
// for it: a small entry file that registers one HTTP function on
// `{*path}` and hands each request to the app's `fetch`, a `host.json`
// with `routePrefix: ""`, and its `package.json` with `main` naming that
// entry and `@azure/functions` v4 when the project lacks it. Never written
// to the developer's folder: the CLI puts them in the zip.

import { z } from "zod";

import { withoutComments } from "./next-config.ts";
import { defaultPort } from "./target.ts";
import { staysInFolder } from "./workspace.ts";

import type { DetectorFiles } from "./vercel/matcher.ts";

/**
 * Where the Hono app is exported from: the module the entry file imports
 * (the build output, never `src/*.ts`), by path from the App's folder; and
 * whether the App serves itself on Container Apps, so azine adds no server
 * entry there: the source
 * that exports the app imports `@hono/node-server` or calls `serve(`, the
 * folder is a Bun project (Bun serves a default export with `fetch` on
 * PORT itself), or its own `railpack.json` sets a start command or can't
 * be read.
 */
export type HonoEntry = { module: string; serves: boolean };

/** The usual entry files, in order: index, server, app, src/index; .ts or .js. */
const usualEntries = ["index", "server", "app", "src/index"].flatMap((name) => [`${name}.ts`, `${name}.js`]);

const scriptExtension = /\.(m|c)?js$/;
const typeScriptExtension = /\.(m|c)?tsx?$/;

/** A default export, ESM's or CommonJS's: `export default app`, `export { app as default }`, `module.exports = app`. */
const defaultExport = /\bexport\s+default\b|\bexport\s*\{[^}]*\bas\s+default\b[^}]*\}|\bmodule\.exports\s*=/;

/** A path as `package.json` and `tsconfig.json` write it, without a leading `./` or a trailing `/`. */
function plainPath(path: string): string {
  return path.replace(/^\.\//, "").replace(/\/+$/, "");
}

const optionalString = z.string().optional().catch(undefined);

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

/** What `tsconfig.json` says of where its build writes. */
const tsconfigSchema = z.looseObject({ compilerOptions: z.looseObject({ outDir: optionalString, rootDir: optionalString }).optional().catch(undefined) });

/** The JSON in a file, comments and trailing commas allowed (tsconfig.json is JSONC), read with the schema; null when the file is missing or isn't that JSON. */
async function readJson<T>(files: DetectorFiles, path: string, schema: z.ZodType<T>): Promise<T | null> {
  if (!(await files.isFile(path))) return null;

  return parsedJson(await files.readFile(path), schema);
}

/** A JSON file's text as `readJson` reads it (comments and trailing commas allowed); null when it isn't such JSON or `schema` rejects it. */
function parsedJson<T>(text: string, schema: z.ZodType<T>): T | null {
  try {
    return schema.parse(JSON.parse(withoutComments(text).replaceAll(/,(\s*[}\]])/g, "$1")));
  } catch {
    return null;
  }
}

/**
 * How TypeScript maps a source file to its build output: `outDir` (none
 * writes beside the source) and `rootDir`, which TypeScript otherwise
 * takes as the sources' common folder, `src` for an App whose entry is
 * there.
 */
type Layout = { outDir: string | null; rootDir: string | null };

function outputOf(source: string, layout: Layout): string {
  const rootDir = layout.rootDir ?? (source.startsWith("src/") ? "src" : "");
  const inside = rootDir !== "" && source.startsWith(`${rootDir}/`) ? source.slice(rootDir.length + 1) : source;
  const placed = layout.outDir === null ? source : layout.outDir === "" ? inside : `${layout.outDir}/${inside}`;

  return placed.replace(typeScriptExtension, (extension) => (extension.startsWith(".m") ? ".mjs" : extension.startsWith(".c") ? ".cjs" : ".js"));
}

/** The TypeScript sources that build to `output` (a `main` naming `dist/index.js` before its build), most likely first. */
function sourcesOf(output: string, layout: Layout): string[] {
  const outDir = layout.outDir ?? "dist";
  const rootDir = layout.rootDir ?? "src";

  if (!output.startsWith(`${outDir}/`)) return [];

  const inside = output.slice(outDir.length + 1);
  const base = `${rootDir === "" ? "" : `${rootDir}/`}${inside}`;
  const stem = base.replace(scriptExtension, "");
  const flavour = /\.(m|c)js$/.exec(base)?.[1] ?? "";

  return flavour === "" ? [`${stem}.ts`, `${stem}.tsx`] : [`${stem}.${flavour}ts`];
}

/**
 * Where the App exports its Hono app: from `package.json`'s
 * `exports` or `main`, then the usual entry files, the first whose source
 * has a default export. A `.js` path is imported as it is; a TypeScript
 * source only through its build output, so only when `package.json` has a
 * build script; a `.js` path the folder doesn't hold yet (`dist/index.js`)
 * is the build output of the TypeScript source checked in its place. Null
 * when none is found: an App that only calls `serve()` (Hono's Node
 * template) exports nothing Functions can call.
 */
export async function findHonoEntry(files: DetectorFiles): Promise<HonoEntry | null> {
  const manifest = await readJson(files, "package.json", manifestSchema);
  const builds = manifest?.scripts?.build !== undefined;
  const options = (await readJson(files, "tsconfig.json", tsconfigSchema))?.compilerOptions;
  const layout: Layout = { outDir: options?.outDir === undefined ? null : plainPath(options.outDir), rootDir: options?.rootDir === undefined ? null : plainPath(options.rootDir) };

  // A path out of the folder (`/…`, `../…`) is no entry azine uploads.
  const named = [...(manifest?.exports ?? []), ...(manifest?.main === undefined ? [] : [manifest.main])].flatMap((written) => {
    const path = plainPath(written);

    return staysInFolder(path) ? [path] : [];
  });

  const exportsApp = async (source: string) => (await files.isFile(source)) && defaultExport.test(withoutComments(await files.readFile(source)));
  const found = async (module: string, source: string): Promise<HonoEntry> => ({ module, serves: await servesItself(files, source) });

  for (const path of [...named, ...usualEntries]) {
    if (scriptExtension.test(path)) {
      if (await files.isFile(path)) {
        if (await exportsApp(path)) return found(path, path);

        continue;
      }

      if (!builds) continue;

      for (const source of sourcesOf(path, layout)) {
        if (await exportsApp(source)) return found(path, source);
      }
    } else if (typeScriptExtension.test(path) && builds && (await exportsApp(path))) {
      return found(outputOf(path, layout), path);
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

/** The `@azure/functions` version azine adds when the project lacks it: v4, the version observed running on Flex (OSV.dev checked, 2026-11-19). */
const azureFunctionsVersion = "4.17.1";

/** The entry file azine adds, at the root of what it uploads. */
const honoEntryFile = "azine-entry.mjs";

/**
 * The entry file: `@azure/functions` by its default
 * import (it is CommonJS: a named ESM import of `HttpResponse` fails),
 * streaming on, one anonymous HTTP function on `{*path}` for every method,
 * each request handed to the app's `fetch`, and every `Set-Cookie` passed
 * as `cookies` (in `headers` only the last survived). The app is the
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

/** A Set-Cookie header as @azure/functions takes it. */
function toCookie(header) {
  const [pair, ...attributes] = header.split(";");
  const equals = pair.indexOf("=");
  const cookie = { name: pair.slice(0, equals).trim(), value: pair.slice(equals + 1).trim() };

  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const key = (at === -1 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const value = at === -1 ? "" : attribute.slice(at + 1).trim();

    if (key === "domain") cookie.domain = value;
    else if (key === "path") cookie.path = value;
    else if (key === "expires") cookie.expires = new Date(value);
    else if (key === "max-age") cookie.maxAge = Number(value);
    else if (key === "secure") cookie.secure = true;
    else if (key === "httponly") cookie.httpOnly = true;
    else if (key === "samesite") cookie.sameSite = value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
  }

  return cookie;
}

app.setup({ enableHttpStream: true });

app.http("all", {
  route: "{*path}",
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
  authLevel: "anonymous",
  handler: async (request) => {
    const bodyless = request.method === "GET" || request.method === "HEAD";
    const response = await hono.fetch(new Request(request.url, { method: request.method, headers: request.headers, body: bodyless ? undefined : request.body, duplex: "half" }));
    const headers = new Headers(response.headers);

    headers.delete("set-cookie");

    return new HttpResponse({ status: response.status, headers, cookies: response.headers.getSetCookie().map(toCookie), body: response.body });
  },
});
`;
}

/** `host.json` with no `/api` prefix, so the App answers on its own paths. */
const hostJson = `${JSON.stringify({ version: "2.0", extensions: { http: { routePrefix: "" } } }, null, 2)}\n`;

/** A package's dependency lists, by package name; every other field of its `package.json` kept as it is. */
const dependenciesSchema = z.looseObject({ dependencies: z.record(z.string(), z.string()).optional().catch(undefined), devDependencies: z.record(z.string(), z.string()).optional().catch(undefined) });

/** The App's `package.json` as azine rewrites it; one that isn't JSON is read as empty. */
function packageOf(text: string): z.infer<typeof dependenciesSchema> {
  try {
    return dependenciesSchema.parse(JSON.parse(text));
  } catch {
    return {};
  }
}

/** A file azine adds to what it uploads: its path from the App's folder and its text. */
export type AddedFile = { path: string; text: string };

/**
 * The files azine adds to a Hono App's upload for Functions: the entry
 * file, `host.json`, and `package.json` with `main` naming the entry (the
 * Functions host loads what `main` names) and `@azure/functions` among the
 * dependencies when neither its dependencies nor its devDependencies list
 * it. The App's `package.json` text in, never written back to its folder.
 */
export function honoFunctionFiles(packageJson: string, entry: HonoEntry): AddedFile[] {
  const manifest = packageOf(packageJson);
  const lacks = manifest.dependencies?.["@azure/functions"] === undefined && manifest.devDependencies?.["@azure/functions"] === undefined;
  const written = { ...manifest, main: honoEntryFile, ...(lacks && { dependencies: { ...manifest.dependencies, "@azure/functions": azureFunctionsVersion } }) };

  return [
    { path: honoEntryFile, text: entrySource(entry.module) },
    { path: "host.json", text: hostJson },
    { path: "package.json", text: `${JSON.stringify(written, null, 2)}\n` },
  ];
}

/** The `@hono/node-server` version the server entry runs on (checked 2026-11-21: published 2026-11-12 by Hono's author, no dependencies or install scripts, peer `hono` ^4 || ^5, Node >= 20; OSV.dev clean that day). */
export const honoNodeServerVersion = "2.1.8";

/** The server entry azine adds to a Hono App on Container Apps, by path from the App's folder in the image (`/app`), its package in `.azine/node_modules` beside it. */
export const honoServerFile = ".azine/server.mjs";

/** The name of the Railpack asset the entry is written from. */
const serverAsset = "azine-hono-server";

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
 * null for none) with two commands after Railpack's build step (`...`, or
 * the App's own build commands, or the build command set, since a config's
 * commands win over `--build-cmd`): one writes the entry, the other
 * installs its package; and the entry as the start command. Nothing is
 * written to the App's folder. Null when `own` can't be read as detection
 * reads it (`railpackConfigSchema`): the App then serves itself through
 * its own config, as detection says of such a folder, rather than its
 * config being dropped (only a file changed between detection and the
 * build gets here).
 */
export function honoServerConfig(entry: HonoEntry, own: string | null, buildCommand: string | undefined): string | null {
  const parsed = own === null ? {} : parsedJson(own, railpackConfigSchema);

  if (parsed === null) return null;

  const build = parsed.steps?.build ?? {};
  const commands = build.commands ?? (buildCommand === undefined ? ["..."] : [buildCommand]);

  const config = {
    ...parsed,
    steps: { ...parsed.steps, build: { ...build, assets: { ...build.assets, [serverAsset]: serverSource(entry.module) }, commands: [...commands, { path: honoServerFile, name: serverAsset }, serverInstall] } },
    deploy: { ...parsed.deploy, startCommand: `node ${honoServerFile}` },
  };

  return `${JSON.stringify(config, null, 2)}\n`;
}
