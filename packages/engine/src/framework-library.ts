// A JS package that builds against a framework without being an App of it: a
// helper for Next.js, a middleware for Express. Its package.json names the
// framework for those who install the package (`peerDependencies`) or for its
// own types and tests (`devDependencies`). Many sites keep their framework
// among the devDependencies too, so any sign of a site makes it an App.

import { z } from "zod";

import { frameworks } from "./vercel/data.ts";

import type { Detection, FolderFiles } from "./detect.ts";
import type { Detectors } from "./vercel/matcher.ts";

const names = z.record(z.string(), z.unknown()).catch({}).default({});

const packageJson = z.object({ scripts: names, dependencies: names, devDependencies: names, peerDependencies: names });

/** Server frameworks, which have no folder or settings file of their own to tell an App by: only `peerDependencies` says that a package is made for them. */
const servers = new Set(["express", "hono", "h3", "koa", "nestjs", "elysia", "fastify"]);

/** SvelteKit's package, which the copied data looks for by a pattern rather than by name. */
const svelteKit = "@sveltejs/kit";

/** Folders and pages a framework builds a site from. */
const siteSources = ["app", "pages", "routes", "public", "index.html", "src/app", "src/pages", "src/routes", "src/index.html"];

/** Parts of a framework's package name that don't name the framework. */
const genericParts = new Set(["", "cli", "core", "dev", "service", "source", "start", "kit", "scripts", "init", "plugin"]);

/** The packages the copied data knows a framework by. */
function packagesOf(framework: { slug: string; detectors: Detectors }): string[] {
  const named = [...(framework.detectors.every ?? []), ...(framework.detectors.some ?? [])].flatMap(({ matchPackage }) => (matchPackage === undefined ? [] : [matchPackage]));

  return framework.slug.startsWith("sveltekit") ? [...named, svelteKit] : named;
}

/** The framework's name in its packages' names, as its command and its settings files carry it: `next`, `eleventy`, `svelte`. */
function wordsOf(packages: string[]): string[] {
  return packages.flatMap((name) => name.split(/[@/-]/)).flatMap((part) => {
    const word = part.replace(/js$/, "");

    return genericParts.has(word) ? [] : [word];
  });
}

/** What package.json says, or null when there is none azine can read. */
async function manifestOf(files: FolderFiles) {
  if (!(await files.isFile("package.json"))) return null;

  try {
    return packageJson.parse(JSON.parse(await files.readFile("package.json")));
  } catch {
    return null;
  }
}

/**
 * Whether the folder is a JS package that only builds against a framework:
 * the framework is in its `peerDependencies` or `devDependencies` alone, it
 * has no `start` script, none of its scripts runs the framework, and it
 * holds none of the framework's settings files or a site's folders.
 */
export async function onlyBuildsAgainstFramework(files: FolderFiles, detection: Detection): Promise<boolean> {
  if (detection.build !== "railpack") return false;

  const manifest = await manifestOf(files);

  if (manifest === null || String(manifest.scripts["start"] ?? "").trim() !== "") return false;

  // Detection doesn't read peerDependencies: a framework named there alone is looked for among all of them.
  const { framework } = detection;
  const candidates = framework === null || framework.slug === "node" ? frameworks : frameworks.filter(({ slug }) => slug === framework.slug);

  const against = candidates.filter((candidate) => {
    const packages = packagesOf(candidate);
    const onlyPeer = framework?.slug !== candidate.slug || servers.has(candidate.slug);

    return packages.some((name) => name in manifest.peerDependencies || (!onlyPeer && name in manifest.devDependencies)) && !packages.some((name) => name in manifest.dependencies);
  });

  if (against.length === 0) return false;

  for (const path of siteSources) {
    if (await files.hasPath(path)) return false;
  }

  const words = wordsOf(against.flatMap(packagesOf));
  const entries = (await files.list("")).map((name) => name.replace(/^\./, ""));
  const scripts = Object.values(manifest.scripts).map(String);

  return !words.some((word) => entries.some((entry) => entry === word || entry.startsWith(`${word}.`) || entry.startsWith(`${word}-`)) || scripts.some((script) => script.split(/[^\w]+/).includes(word)));
}
