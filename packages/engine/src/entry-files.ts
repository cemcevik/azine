// What azine's Functions entries for Hono and Express share: the files it
// adds to an App's upload (the entry, a `host.json` with no `/api` prefix,
// and the App's `package.json` with `main` naming the entry and
// `@azure/functions` v4 when the project lacks it), the Set-Cookie
// conversion both entries carry, and how a TypeScript App's build output
// is found from its sources. Files are read as text and never run; nothing
// is written to the developer's folder: the CLI puts the files in the zip.

import { z } from "zod";

import { withoutComments } from "./next-config.ts";

import type { DetectorFiles } from "./vercel/matcher.ts";

/** A file azine adds to what it uploads: its path from the App's folder and its text. */
export type AddedFile = { path: string; text: string };

/** The `@azure/functions` version azine adds when the project lacks it: v4, the version observed running on Flex (OSV.dev checked, 2026-11-19). */
const azureFunctionsVersion = "4.17.1";

/** The entry file azine adds, at the root of what it uploads. */
const entryFile = "azine-entry.mjs";

/** `host.json` with no `/api` prefix, so the App answers on its own paths. */
const hostJson = `${JSON.stringify({ version: "2.0", extensions: { http: { routePrefix: "" } } }, null, 2)}\n`;

/** A package's dependency lists, by package name; every other field of its `package.json` kept as it is. */
const dependenciesSchema = z.looseObject({
  dependencies: z.record(z.string(), z.string()).optional().catch(undefined),
  devDependencies: z.record(z.string(), z.string()).optional().catch(undefined),
  scripts: z.looseObject({ build: z.string().optional().catch(undefined) }).optional().catch(undefined),
});

/** The App's `package.json` as azine rewrites it; one that isn't JSON is read as empty. */
function packageOf(text: string): z.infer<typeof dependenciesSchema> {
  try {
    return dependenciesSchema.parse(JSON.parse(text));
  } catch {
    return {};
  }
}

/**
 * The files azine adds to an App's upload for Functions: the entry file,
 * `host.json`, and `package.json` with `main` naming the entry (the
 * Functions host loads what `main` names) and `@azure/functions` among the
 * dependencies when neither its dependencies nor its devDependencies list
 * it. For an App azine bundles (`bundled`), `package.json` leaves out a
 * `build` script that starts the App (`startsTheApp`), which Azure's build
 * would otherwise run and never finish. The App's `package.json` text in,
 * never written back to its folder.
 */
export function functionFiles(packageJson: string, entrySource: string, bundled: boolean): AddedFile[] {
  const manifest = packageOf(packageJson);
  const lacks = manifest.dependencies?.["@azure/functions"] === undefined && manifest.devDependencies?.["@azure/functions"] === undefined;
  const drops = bundled && startsTheApp(manifest.scripts?.build);
  const scripts = drops && manifest.scripts !== undefined ? Object.fromEntries(Object.entries(manifest.scripts).filter(([name]) => name !== "build")) : manifest.scripts;
  const written = { ...manifest, ...(scripts !== undefined && { scripts }), main: entryFile, ...(lacks && { dependencies: { ...manifest.dependencies, "@azure/functions": azureFunctionsVersion } }) };

  return [
    { path: entryFile, text: entrySource },
    { path: "host.json", text: hostJson },
    { path: "package.json", text: `${JSON.stringify(written, null, 2)}\n` },
  ];
}

/**
 * The entries' Set-Cookie conversion, as JavaScript source: each header
 * becomes an `@azure/functions` cookie object, since in `headers` the host
 * keeps only the last Set-Cookie (observed 2026-11-18).
 */
export const toCookieSource = `/** A Set-Cookie header as @azure/functions takes it. */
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
}`;

/**
 * The entries' one HTTP function, as JavaScript source: streaming on, and
 * one anonymous function on `{*path}` for every method, so the App answers
 * on all its own paths, whose handler runs `handler` (its body, indented
 * as it sits) for each request.
 */
export function httpFunctionSource(handler: string): string {
  return `app.setup({ enableHttpStream: true });

app.http("all", {
  route: "{*path}",
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"],
  authLevel: "anonymous",
  handler: async (request) => {
${handler}
  },
});
`;
}

export const scriptExtension = /\.(m|c)?js$/;
export const typeScriptExtension = /\.(m|c)?tsx?$/;

/**
 * A `build` script that calls a compiler (`tsc`, `tsup`, `esbuild`, `vite
 * build`, `rollup`, `unbuild`), so it writes the build output the entry
 * imports. One that runs the code (`tsx`, `ts-node`, `nodemon`) or does
 * anything else reads as no build script: azine bundles the App instead.
 */
export function compilesWith(build: string | undefined): boolean {
  return build !== undefined && /(?:^|[\s;&|(/])(?:tsc|tsup|esbuild|rollup|unbuild)(?=$|[\s;&|)])|(?:^|[\s;&|(/])vite\s+build\b/.test(build);
}

/**
 * A `build` script that starts the App instead of building it (`tsx`,
 * `ts-node`, `ts-node-dev`, `nodemon`): Azure's build would run the
 * server and never finish, so an App azine bundles is uploaded without it.
 * Any other script, one that generates code (`prisma generate`) among
 * them, stays for Azure's build to run.
 */
export function startsTheApp(build: string | undefined): boolean {
  return build !== undefined && /(?:^|[\s;&|(/])(?:tsx|ts-node|ts-node-dev|nodemon)(?=$|[\s;&|)])/.test(build);
}

/**
 * The files tried, in order, when `package.json` names no entry: `app`,
 * `index`, `server`, then the same under `src/`, each as JavaScript and
 * then TypeScript, as Vercel's Express and Hono builders try them
 * (https://github.com/vercel/vercel/blob/1171826449869b98c484b5932583f70cace3f924/packages/express/src/build.ts).
 */
export const conventionalEntries = withExtensions(["app", "index", "server", "src/app", "src/index", "src/server"]);

/** Each name as `.js`, `.cjs`, `.mjs`, `.ts`, `.cts` and `.mts`, in that order. */
export function withExtensions(names: string[]): string[] {
  return names.flatMap((name) => [".js", ".cjs", ".mjs", ".ts", ".cts", ".mts"].map((extension) => `${name}${extension}`));
}

/**
 * The file azine bundles a TypeScript source into, which the entry
 * imports: beside the source, so paths the App reads from its own folder
 * stay where they were, and `.mjs`, so Node loads it as an ES module
 * whatever `package.json`'s `type` says. `src/index.ts` → `src/index.azine.mjs`.
 */
export function bundleOf(source: string): string {
  return source.replace(typeScriptExtension, ".azine.mjs");
}

/** A path as `package.json` and `tsconfig.json` write it, without a leading `./` or a trailing `/`. */
export function plainPath(path: string): string {
  return path.replace(/^\.\//, "").replace(/\/+$/, "");
}

/** The JSON in a file, comments and trailing commas allowed (tsconfig.json is JSONC), read with the schema; null when the file is missing or isn't that JSON. */
export async function readJson<T>(files: DetectorFiles, path: string, schema: z.ZodType<T>): Promise<T | null> {
  if (!(await files.isFile(path))) return null;

  return parsedJson(await files.readFile(path), schema);
}

/** A JSON file's text as `readJson` reads it (comments and trailing commas allowed); null when it isn't such JSON or `schema` rejects it. */
export function parsedJson<T>(text: string, schema: z.ZodType<T>): T | null {
  try {
    return schema.parse(JSON.parse(withoutComments(text).replaceAll(/,(\s*[}\]])/g, "$1")));
  } catch {
    return null;
  }
}

/** A string field of a JSON file azine reads; anything else reads as unsaid. */
export const optionalString = z.string().optional().catch(undefined);

/** What `tsconfig.json` says of where its build writes. */
const tsconfigSchema = z.looseObject({ compilerOptions: z.looseObject({ outDir: optionalString, rootDir: optionalString }).optional().catch(undefined) });

/**
 * How TypeScript maps a source file to its build output: `outDir` (none
 * writes beside the source) and `rootDir`, which TypeScript otherwise
 * takes as the sources' common folder, `src` for an App whose entry is
 * there.
 */
export type Layout = { outDir: string | null; rootDir: string | null };

/** The folder's TypeScript layout, from its `tsconfig.json`. */
export async function layoutOf(files: DetectorFiles): Promise<Layout> {
  const options = (await readJson(files, "tsconfig.json", tsconfigSchema))?.compilerOptions;

  return { outDir: options?.outDir === undefined ? null : plainPath(options.outDir), rootDir: options?.rootDir === undefined ? null : plainPath(options.rootDir) };
}

/** The build output of a TypeScript source. */
export function outputOf(source: string, layout: Layout): string {
  const rootDir = layout.rootDir ?? (source.startsWith("src/") ? "src" : "");
  const inside = rootDir !== "" && source.startsWith(`${rootDir}/`) ? source.slice(rootDir.length + 1) : source;
  const placed = layout.outDir === null ? source : layout.outDir === "" ? inside : `${layout.outDir}/${inside}`;

  return placed.replace(typeScriptExtension, (extension) => (extension.startsWith(".m") ? ".mjs" : extension.startsWith(".c") ? ".cjs" : ".js"));
}

/** The TypeScript sources that build to `output` (a `main` naming `dist/index.js` before its build), most likely first. */
export function sourcesOf(output: string, layout: Layout): string[] {
  const outDir = layout.outDir ?? "dist";
  const rootDir = layout.rootDir ?? "src";

  if (!output.startsWith(`${outDir}/`)) return [];

  const inside = output.slice(outDir.length + 1);
  const base = `${rootDir === "" ? "" : `${rootDir}/`}${inside}`;
  const stem = base.replace(scriptExtension, "");
  const flavour = /\.(m|c)js$/.exec(base)?.[1] ?? "";

  return flavour === "" ? [`${stem}.ts`, `${stem}.tsx`] : [`${stem}.${flavour}ts`];
}
