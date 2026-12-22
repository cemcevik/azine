// The Framework interface: what a detected App is as azine builds and runs
// it. Its build args (builder, install and build commands, output folder,
// build-time env keys), its run args (start command, port, health check),
// how the Route line names it, and the Targets it can run on, the first
// recommended.
// Adapters of azine's own (Next.js, Static) and a Dockerfile are
// Frameworks; any other framework the copied data names, and Railpack's
// generic path, are built by Railpack as it works them out. Hono and
// `host.json` projects are here too, with Functions among their Targets.

import { azureFunctions as azureFunctionsNamed } from "./detect.ts";
import { defaultPort, targetNamed } from "./target.ts";
import { frameworks } from "./vercel/data.ts";

import type { Detection, NamedFramework } from "./detect.ts";
import type { ExpressDetection } from "./express-entry.ts";
import type { FunctionsEntry } from "./functions-entry.ts";
import type { HonoEntry } from "./hono-entry.ts";
import type { TargetName } from "./target.ts";

/**
 * How an App is built: by its own Dockerfile, by Railpack, or on Azure by
 * the Functions Target (`azure`: `npm install`, then `npm run build` when
 * `package.json` has that script); and the folder its build writes the
 * files it serves, null where the builder works it out. Every App key goes
 * to the build (a value baked into a bundle, `NEXT_PUBLIC_*`, needs it).
 */
export type BuildArgs = { builder: "dockerfile" | "railpack" | "azure"; outputFolder: string | null };

/** How an App runs: the port it listens on, `exposed` for the one its Dockerfile exposes. The builder works out its start command. */
export type RunArgs = { port: number | "exposed" };

/**
 * A Framework: its slug as `azine.json` saves it (the copied data's,
 * `dockerfile`, or `railpack` for Railpack's generic path), its name as
 * people know it (null for the generic path), whether it is an adapter of
 * azine's (a Dockerfile, Next.js, Static), the Route line's reason, the
 * Targets it can run on (the first recommended), and its build and run
 * args. A Hono or Express App that can go to Functions carries what the
 * entry file azine adds there imports (`functionsEntry`): where a Hono App
 * exports its app, the file that starts an Express App.
 * `functionsRefusal` says why an App that could go to Functions as its
 * framework goes can't: azine found no exported Hono app, the Express App
 * uses websockets, or azine can't tell which file starts it.
 */
export type Framework = {
  slug: string;
  name: string | null;
  adapter: boolean;
  reason: string;
  targets: readonly [TargetName, ...TargetName[]];
  build: BuildArgs;
  run: RunArgs;
  functionsEntry?: FunctionsEntry;
  functionsRefusal?: "hono-entry-not-found" | "websockets" | "express-entry-not-found";
};

/** Where an App goes: the Target recommended, the others it could go to, and why, as the Route line says it. */
export type Route = { recommended: TargetName; alternatives: TargetName[]; reason: string };

/** The Route line's reason for an App Caddy serves as files. */
const staticFiles = "static files (Caddy)";

/**
 * The folder a Next.js static export writes, which Railpack's static
 * build serves when told it (`RAILPACK_SPA_OUTPUT_DIR`): `next build`
 * with `output: 'export'` writes `out` (Next.js docs, "Static Exports",
 * from memory; tests build it).
 */
const nextExportFolder = "out";

const containerAppsOnly = ["container-apps"] as const;

/** Railpack's build as it works it out: no folder named. */
const railpackBuild: BuildArgs = { builder: "railpack", outputFolder: null };

/** Railpack's start as it works it out, on azine's port. */
const railpackRun: RunArgs = { port: defaultPort };

const dockerfile: Framework = {
  slug: "dockerfile",
  name: "Dockerfile",
  adapter: true,
  reason: "Dockerfile",
  targets: containerAppsOnly,
  build: { ...railpackBuild, builder: "dockerfile" },
  run: { ...railpackRun, port: "exposed" },
};

/**
 * A folder with its own `host.json` and a `package.json`: a native Azure
 * Functions project, deployed as it is, to Functions alone, built on Azure.
 */
const azureFunctions: Framework = {
  ...azureFunctionsNamed,
  adapter: true,
  reason: "its own host.json",
  targets: ["functions"],
  build: { builder: "azure", outputFolder: null },
  run: { port: defaultPort },
};

/**
 * Hono: to Functions, with
 * Container Apps the alternative, when azine finds where it exports its
 * app; built there on Azure, with the entry file azine adds. With no such
 * export (Hono's `serve()` template), only Container Apps, built by
 * Railpack, and the Route line says why. On Container Apps it is built and
 * run as Railpack works it out, whichever way it got there.
 */
function honoFramework(named: NamedFramework, entry: HonoEntry | null): Framework {
  if (entry === null) return { ...railpackFramework(named, false, `${named.name}, built by Railpack · ${noHonoExport}`), functionsRefusal: "hono-entry-not-found" };

  return { slug: named.slug, name: named.name, adapter: true, reason: named.name, targets: ["functions", "container-apps"], build: railpackBuild, run: railpackRun, functionsEntry: { kind: "hono", ...entry } };
}

/**
 * Express: on Container Apps, built by Railpack, recommended; to Functions
 * too when azine can tell which file starts it and it uses
 * no websockets (the Functions HTTP trigger documents none: https://learn.microsoft.com/azure/azure-functions/functions-bindings-http-webhook-trigger, read 2026-12-17), with the
 * entry file azine adds there. Otherwise Container Apps alone, and the
 * Route line says why.
 */
function expressFramework(named: NamedFramework, express: ExpressDetection | null): Framework {
  const railpack = `${named.name}, built by Railpack`;

  if (express?.websockets !== undefined && express.websockets !== null) return { ...railpackFramework(named, false, `${railpack} · websockets (${express.websockets}), not on Azure Functions`), functionsRefusal: "websockets" };

  if (express?.entry === undefined || express.entry === null) return { ...railpackFramework(named, false, `${railpack} · ${noExpressStart}`), functionsRefusal: "express-entry-not-found" };

  return { ...railpackFramework(named, false, railpack), targets: ["container-apps", "functions"], functionsEntry: { kind: "express", ...express.entry } };
}

/** Why an Express App goes to Container Apps alone, as its Route line ends: its start isn't a plain `node <file>` azine's entry can import. */
const noExpressStart = "no node <file> start for Azure Functions";

/**
 * The Framework as it runs on `target`: a Hono App put on Container Apps
 * (a person's answer, a saved Route) is built by Railpack, and its Route
 * line says so (`Azure Container Apps · Hono, built by Railpack`); every
 * other Framework is the same on each of its Targets.
 */
export function frameworkOn(framework: Framework, target: TargetName): Framework {
  const [recommended] = framework.targets;

  // An Express App on Functions isn't built by Railpack: Azure builds it, with azine's entry file.
  if (framework.slug === "express" && !targetNamed(target).runsImage) return { ...framework, adapter: true, reason: framework.name ?? framework.slug };

  // Not built by Railpack where it runs, or built so where it is recommended already.
  if (framework.slug !== "hono" || !targetNamed(target).runsImage || (recommended !== undefined && targetNamed(recommended).runsImage)) return framework;

  return { ...framework, adapter: false, reason: `${framework.name ?? framework.slug}, built by Railpack` };
}

/**
 * Where the server entry azine adds on `target` imports the app from: a
 * Hono App on Container Apps that exports its app and doesn't serve it
 * itself: importing its build output, or, for a TypeScript App azine
 * bundles with no build script of its own, the bundle (`compile` kept, so
 * the build adds it to the image); null for every other App. A start
 * command set
 * for the App wins over it (`buildMethodOf`).
 */
export function serverEntryOf(framework: Framework, target: TargetName): HonoEntry | null {
  const entry = framework.functionsEntry;

  if (entry?.kind !== "hono" || !targetNamed(target).runsImage || entry.serves) return null;

  if (entry.compile !== undefined) return entry.built === undefined ? { module: entry.module, serves: entry.serves, compile: entry.compile } : { module: entry.built, serves: entry.serves };

  return { module: entry.module, serves: entry.serves };
}

/** Why a Hono App goes to Container Apps alone, as its Route line ends: azine found no export of its app for Functions to call. */
const noHonoExport = "no exported app for Azure Functions";

/** A framework built by Railpack, as azine names it. */
function railpackFramework(named: NamedFramework, adapter: boolean, reason: string, build: Partial<BuildArgs> = {}): Framework {
  return { slug: named.slug, name: named.name, adapter, reason, targets: containerAppsOnly, build: { ...railpackBuild, ...build }, run: railpackRun };
}

/** An adapter: the Framework of an App the copied data names as its framework, from what detection found. */
type Adapter = (named: NamedFramework, detection: Detection & { build: "railpack" }) => Framework;

/**
 * azine's adapters, by the copied data's slug. Next.js is a server, or
 * static files from `out/` with a literal `output: 'export'`. Vite is the
 * Static adapter: Railpack 0.42 builds a Vite App with a `vite build`
 * script into files its own Caddyfile serves, answering an unknown path
 * with `/index.html` (`try_files {path} {path}.html {path}/index.html
 * /index.html`, `railpack prepare` observed 2026-11-16 and 2026-11-17).
 */
const adapters = new Map<string, Adapter>([
  [
    "nextjs",
    (named, { next }) => {
      if (next?.output === "export") return railpackFramework(named, true, `${staticFiles}, output: 'export'`, { outputFolder: nextExportFolder });

      if (next?.output === "unread") return railpackFramework(named, true, `Next.js server, couldn't read output in ${next.file}`);

      return railpackFramework(named, true, "Next.js server");
    },
  ],
  ["vite", (named) => railpackFramework(named, true, staticFiles)],
  ["hono", (named, { hono }) => honoFramework(named, hono ?? null)],
  ["express", (named, { express }) => expressFramework(named, express ?? null)],
  [azureFunctions.slug, () => azureFunctions],
]);

/** The Framework of what detection found. */
export function frameworkOf(detection: Detection): Framework {
  if (detection.build === "dockerfile") return dockerfile;

  const named = detection.framework;

  if (named === null) return { slug: "railpack", name: null, adapter: false, reason: "built by Railpack", targets: containerAppsOnly, build: railpackBuild, run: railpackRun };

  return adapters.get(named.slug)?.(named, detection) ?? railpackFramework(named, false, `${named.name}, built by Railpack`);
}

/** The framework `azine.json` saves for a detection: the copied data's slug, or `dockerfile`, or `railpack` for Railpack's generic path. */
export function frameworkSlug(detection: Detection): string {
  return frameworkOf(detection).slug;
}

/** Every slug `frameworkSlug` can give: a Dockerfile, Railpack's generic path, Azure Functions' `host.json`, and each framework the copied data names. Telemetry's fixed list of frameworks is generated from it. */
export const frameworkSlugs: readonly string[] = [...new Set([dockerfile.slug, "railpack", azureFunctions.slug, ...frameworks.map((entry) => entry.slug)])];

/** Where the detected App goes, and why: its Framework's first Target, the others as alternatives. */
export function route(detection: Detection): Route {
  const { targets, reason } = frameworkOf(detection);
  const [recommended, ...alternatives] = targets;

  return { recommended, alternatives, reason };
}
