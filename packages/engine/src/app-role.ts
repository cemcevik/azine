// What an App is to the other Apps of its Project, as far as its folder
// tells: a backend another App's server calls, or a site with a server of
// its own that can call one. It only places the cursor of a question, so a
// folder that doesn't tell is neither.

import { z } from "zod";

import { detect } from "./detect.ts";
import { dotnetProjects, usesWebSdk } from "./dotnet.ts";
import { withoutComments } from "./next-config.ts";

import type { Detection, FolderFiles } from "./detect.ts";
import type { NextOutput } from "./next-config.ts";

/** `backend`: a server that renders no pages; `site`: pages rendered by a server of its own, which reaches an App with no public address where a browser can't. */
export type AppRole = "backend" | "site";

/** Server frameworks that answer requests and render no pages of their own accord. */
const backendFrameworks = new Set(["express", "hono", "fastify", "nestjs", "koa", "h3", "elysia"]);

/** Frameworks of pages with a server of their own, unless their settings make them static files or browser code. */
const siteFrameworks = new Set(["nuxtjs", "sveltekit", "sveltekit-1", "remix", "react-router", "solidstart", "tanstack-start"]);

/** The settings files of those frameworks, which can turn their server off (`ssr: false`). */
const siteSettings = /^(?:nuxt|vite|react-router|app)\.config\.(?:js|mjs|cjs|ts|mts)$/;

/** Packages a server renders pages with: a server framework beside one of them is no plain backend. */
const pagePackages = ["ejs", "pug", "hbs", "handlebars", "express-handlebars", "nunjucks", "eta", "mustache", "mustache-express", "liquidjs", "@fastify/view", "@kitajs/html", "react-dom", "preact", "vue", "svelte", "solid-js", "@angular/core", "vite"];

/** Folders with no source of an App's own. */
const skippedFolders = new Set(["bin", "obj", "node_modules"]);

/** How deep a .NET project is looked through for pages. */
const pagesDepth = 6;

const packageJson = z.object({
  dependencies: z.record(z.string(), z.unknown()).catch({}).default({}),
  devDependencies: z.record(z.string(), z.unknown()).catch({}).default({}),
  scripts: z.record(z.string(), z.string()).catch({}).default({}),
});

/** The folder's `package.json`, empty when it has none azine can read. */
async function manifestOf(files: FolderFiles) {
  const text = (await files.isFile("package.json")) ? await files.readFile("package.json") : "{}";

  try {
    return packageJson.parse(JSON.parse(text));
  } catch {
    return packageJson.parse({});
  }
}

/** Whether a server of the App's own renders its pages: not one exported to files, nor one whose pages run in the browser alone. */
async function rendersOnServer(slug: string, files: FolderFiles): Promise<boolean> {
  const { dependencies, devDependencies, scripts } = await manifestOf(files);
  const listed = new Set([...Object.keys(dependencies), ...Object.keys(devDependencies)]);

  // Astro writes files unless an adapter gives it a server (https://docs.astro.build/en/guides/on-demand-rendering/).
  if (slug === "astro") return listed.has("@astrojs/node");

  if (listed.has("@sveltejs/adapter-static") || /\bgenerate\b/.test(scripts["build"] ?? "")) return false;

  const settings = (await files.list("")).filter((name) => siteSettings.test(name));
  const texts = await Promise.all(settings.map((name) => files.readFile(name)));

  return !texts.some((text) => /\bssr\s*:\s*false\b/.test(text));
}

/** Whether a server framework's App renders pages all the same: through a template engine, from a `views` folder, with Hono's JSX, or as the files of a page beside it. */
async function rendersPages(files: FolderFiles): Promise<boolean> {
  const { dependencies, devDependencies } = await manifestOf(files);

  if (pagePackages.some((name) => name in dependencies || name in devDependencies)) return true;

  if ((await files.hasPath("views")) || (await files.isFile("public/index.html"))) return true;

  return (await files.isFile("tsconfig.json")) && (await files.readFile("tsconfig.json")).includes("hono/jsx");
}

/** Whether the folder at `path` or one below it holds a Razor page or component. */
async function holdsRazor(files: FolderFiles, path: string, depth: number): Promise<boolean> {
  const names = await files.list(path);

  if (names.some((name) => /\.(?:cshtml|razor)$/i.test(name))) return true;

  if (depth === 0) return false;

  for (const name of names) {
    // A name with a dot is a file, or a folder no source is in.
    if (name.includes(".") || skippedFolders.has(name)) continue;

    if (await holdsRazor(files, path === "" ? name : `${path}/${name}`, depth - 1)) return true;
  }

  return false;
}

/**
 * Whether the folder is an ASP.NET Core project with no pages: it holds no
 * Razor file and serves no site built beside it.
 */
async function dotnetBackend(files: FolderFiles): Promise<boolean> {
  const texts = await dotnetProjects(files);

  if (!texts.some(usesWebSdk) || texts.some((text) => text.includes("SpaProxy"))) return false;

  return !(await files.isFile("wwwroot/index.html")) && !(await holdsRazor(files, "", pagesDepth));
}

/** Whether a Next.js App keeps its server: an `output` azine can't read may be an export only when its config names one. */
async function nextServes(next: NextOutput, files: FolderFiles): Promise<boolean> {
  if (next.output !== "unread") return next.output === "server";

  return !/(["'`])export\1/.test(withoutComments(await files.readFile(next.file)));
}

/** The folder without its Dockerfile, as detection reads the project files beside it. */
function besideDockerfile(files: FolderFiles): FolderFiles {
  return { ...files, isFile: (path) => (path === "Dockerfile" ? Promise.resolve(false) : files.isFile(path)) };
}

/**
 * What the App in the folder is, from what detection found it to be and
 * the files it reads there, null when they don't tell. A Dockerfile says
 * nothing of what it runs: the project files beside it do.
 */
export async function appRole(detection: Detection | null, files: FolderFiles): Promise<AppRole | null> {
  const found = detection?.build === "dockerfile" ? await detect(besideDockerfile(files)) : detection;

  if (found?.build === "railpack") {
    const slug = found.framework?.slug;

    if (slug === "nextjs") return found.next !== undefined && (await nextServes(found.next, files)) ? "site" : null;

    if (slug === "astro" || (slug !== undefined && siteFrameworks.has(slug))) return (await rendersOnServer(slug, files)) ? "site" : null;

    if (slug !== undefined && backendFrameworks.has(slug)) return (await rendersPages(files)) ? null : "backend";
  }

  return (await dotnetBackend(files)) ? "backend" : null;
}
