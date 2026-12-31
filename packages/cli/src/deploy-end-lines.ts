// How a deploy ended, as lines of text: `azine deploy` without a terminal
// (CI's job log) and `azine status <deployId>` print the same ones. One App
// has its address on the first line; several have a row each under it.

import { plain, plural } from "@azine/engine";

import { addressWords } from "./app-address.ts";

import type { AppResult } from "./deploy-state.ts";
import type { Stage } from "@azine/engine";

/** `production`, or `the Preview of <branch>`; a deploy recorded by an older azine may name no Stage, and deployed production. */
function stageWords(stage: Stage | undefined): string {
  return stage?.kind === "preview" ? `the Preview of ${plain(stage.branch)}` : "production";
}

/** `Deployed <how many> to <Stage>`. */
function deployed(what: string, stage: Stage | undefined): string {
  return `Deployed ${what} to ${stageWords(stage)}`;
}

/** The Apps a deploy worked on: one that a Target change left beside its new App wasn't among them. */
export function workedOn(apps: readonly AppResult[]): AppResult[] {
  return apps.filter((app) => app.outcome !== "moved");
}

/** A row per App, its name first, in one column. */
function appRows(apps: readonly AppResult[], said: (app: AppResult) => string): string[] {
  const width = Math.max(...apps.map((app) => plain(app.name).length)) + 3;

  return apps.map((app) => `  ${plain(app.name).padEnd(width)}${said(app)}`);
}

/** Where a deployed App answers, and that this deploy left it as it was. */
function whereWords(app: AppResult): string {
  return `${plain(addressWords(app, "a job, no address"))}${app.outcome === "unchanged" ? " · unchanged" : ""}`;
}

/** The end of a deploy of one App: its address, or its name where it has none. */
export function oneAppEnd(stage: Stage | undefined, app: { name: string; url: string | null; internalUrl: string | null }): string {
  return `✓ Deployed ${stage?.kind === "preview" ? "" : "to "}${stageWords(stage)} · ${plain(addressWords(app, app.name))}`;
}

/** The end of a deploy of several Apps: how many were deployed and how many were left as they were, then each with its address. */
export function severalAppsEnd(stage: Stage | undefined, apps: readonly AppResult[]): string[] {
  const unchanged = apps.filter((app) => app.outcome === "unchanged").length;
  const changed = apps.length - unchanged;
  const head = changed === 0 ? `No App changed in ${stageWords(stage)}` : `${deployed(plural(changed, "App"), stage)}${unchanged === 0 ? "" : ` · ${String(unchanged)} unchanged`}`;

  return [`✓ ${head}`, ...appRows(apps, whereWords)];
}

/** The end of a deploy of several Apps that didn't deploy them all: each deployed with its address, each other with why not. */
export function partialEnd(stage: Stage | undefined, apps: readonly AppResult[]): string[] {
  const done = apps.filter((app) => app.outcome === "deployed").length;
  const unchanged = apps.filter((app) => app.outcome === "unchanged").length;

  const said = (app: AppResult) => {
    // On the App's own row, whatever lines the message has.
    const why = plain(app.error?.message ?? "").replaceAll(/\s*\n\s*/g, " ");

    if (app.outcome === "failed") return `failed: ${why}${app.error === undefined ? "" : ` (${app.error.code})`}`;

    return app.outcome === "skipped" ? `not deployed: ${why}` : whereWords(app);
  };

  return [`✗ ${deployed(`${String(done)} of ${plural(apps.length, "App")}`, stage)}${unchanged === 0 ? "" : ` · ${String(unchanged)} unchanged`}`, ...appRows(apps, said)];
}
