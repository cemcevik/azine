// A TypeScript App's source bundled for Azure Functions, whose Node worker
// runs JavaScript only, when the App has no build script that compiles it:
// Bun's bundler, which azine runs in, makes one ES module of the App's own
// sources (extensionless imports and tsconfig.json `paths` resolved),
// its packages left as imports for Azure's install. Types aren't checked:
// the App's own build or CI does that. The bundle goes in the upload
// beside its source, never into the developer's folder.
import { realpath } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import { AzineError } from "@azine/engine";

import type { AddedFile, FunctionsEntry } from "@azine/engine";

/**
 * `__dirname` and `__filename` as the bundle reads them where it runs:
 * Bun's bundler writes this machine's own paths in their place, so they
 * are named apart and set from the bundle's own URL instead. The bundle
 * sits beside its source, so they name the source's folder as before.
 */
const pathsWhereItRuns = [
  'import { dirname as __azine_dirname_of } from "node:path";',
  'import { fileURLToPath as __azine_path_of } from "node:url";',
  "const __azine_filename = __azine_path_of(import.meta.url);",
  "const __azine_dirname = __azine_dirname_of(__azine_filename);",
].join("\n");

/**
 * The `tsconfig.json` nearest the source, from its folder up, past the
 * App's (a workspace keeps `paths` in its root's), as the bundler looks
 * for one itself; undefined for none. Given to the bundler by path: inside a compiled azine
 * run from the App's folder, the bundler left `paths` aliases as package
 * imports unless told which file to read (Bun 1.4.3, observed 2026-12-19).
 */
async function tsconfigOf(folder: string, source: string): Promise<string | undefined> {
  for (let at = dirname(join(folder, source)); ; at = dirname(at)) {
    const candidate = join(at, "tsconfig.json");

    if (await Bun.file(candidate).exists()) return candidate;

    if (dirname(at) === at) return undefined;
  }
}

/**
 * The bundle with the comment that heads each source's part naming it from
 * the App's folder (`// src/index.ts`): the bundler names it from the
 * directory azine runs in, which would put this machine's folders in the upload.
 * It follows links, so a folder reached through one (macOS's /var is a link to /private/var) is named by its real path;
 * and one on another Windows drive by its whole path after the climb to the root (`../../C:/Users/…`, observed 2026-12-22).
 */
async function fromAppFolder(text: string, folder: string): Promise<string> {
  let named = text;

  for (const path of [folder, await realpath(folder)]) {
    for (const prefix of [relative(process.cwd(), path), path]) {
      if (prefix !== "") named = named.replaceAll(new RegExp(`\\n// (?:\\.\\./)*${RegExp.escape(prefix.replaceAll("\\", "/"))}/`, "g"), "\n// ");
    }
  }

  return named;
}

/**
 * The bundle of the App's TypeScript source the entry imports, as a file
 * azine adds to the upload; null for an App whose own files the entry
 * imports. BUILD_FAILED with the bundler's messages when the source can't
 * be bundled (a syntax error, an import of a file that isn't there).
 */
export async function bundledEntry(folder: string, entry: FunctionsEntry | null): Promise<AddedFile | null> {
  if (entry?.compile === undefined) return null;

  const source = entry.compile;
  const tsconfig = await tsconfigOf(folder, source);

  // Failures come back as the build's logs rather than thrown, so their messages can be shown.
  const built = await Bun.build({
    entrypoints: [join(folder, source)],
    target: "node",
    format: "esm",
    packages: "external",
    define: { __dirname: "__azine_dirname", __filename: "__azine_filename" },
    banner: pathsWhereItRuns,
    ...(tsconfig !== undefined && { tsconfig }),
    throw: false,
  });

  const [output] = built.outputs;

  if (built.success && output !== undefined) return { path: entry.module, text: await fromAppFolder(await output.text(), folder) };

  const messages = built.logs.filter((log) => log.level === "error").map((log) => log.message.trim());

  throw new AzineError("BUILD_FAILED", `azine couldn't bundle ${source} for Azure Functions: ${messages[0] ?? "the bundler gave no reason"}`, {
    hint: `fix ${source} so it builds, or add a build script that compiles it (tsc, tsup, esbuild)`,
    details: { source, messages },
  });
}
