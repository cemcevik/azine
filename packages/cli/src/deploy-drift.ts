// What a deploy says and writes of the drift its Plan settled: `drift[]` in
// `--json`, the values taken from Azure written into `azine.json` once the
// Plan is confirmed and before the apply, the Plan's rows for them, the
// `drift-taken` notice and the closing summary's `Commit` line.

import { forcedResetReason, recreatedReason, sizeValue, withFields } from "@azine/engine";
import { filesNamed } from "./link-notices.ts";

import { fieldName, valueAlone, valueWords } from "./drift-words.ts";

import type { AppEntry, Drift, Link, Plan } from "@azine/engine";
import type { DeployDrift, DeployNotice, FieldDrift } from "./deploy-state.ts";

/** Each App resource's drift as `--json`'s `drift[]` has it, in the Plan's order: one gone from Azure as one `recreated` entry. */
export function driftOf(plan: Plan): DeployDrift[] {
  // A reset's `set` is for the Plan's row alone: drift[] carries the field, both sides and the action.
  return plan.items.flatMap((item): DeployDrift[] => {
    const at = { app: item.app ?? plan.app, stage: plan.stage, resource: item.id };

    if (item.reason === recreatedReason) return [{ ...at, field: null, file: null, azure: null, action: "recreated" }];

    return (item.drift ?? []).map(({ set: _set, ...entry }): DeployDrift => ({ ...at, ...entry }));
  });
}

/**
 * The entries of `driftOf(plan)` a deploy that failed got through: each
 * of a resource whose step finished (`finished`, the
 * step IDs logged done: Azure accepted its write) or that the Plan keeps,
 * sending none. A resource whose write was refused or never reached has
 * none, so no warning says a value was sent that wasn't.
 */
export function driftSent(plan: Plan, finished: ReadonlySet<string>): DeployDrift[] {
  const through = new Set(plan.items.flatMap((item) => (item.action === "keep" || finished.has(item.id) ? [item.id] : [])));

  return driftOf(plan).filter((entry) => through.has(entry.resource));
}

/** The entries whose Azure value the deploy took into `azine.json`. */
function takenOf(drift: readonly DeployDrift[]): FieldDrift[] {
  return drift.filter((entry): entry is FieldDrift => entry.action === "taken");
}

/** An entry's value as the fields of `azine.json` it is written to. */
function fieldsOf(entry: Drift): Partial<AppEntry> {
  const size = sizeValue.safeParse(entry.azure);

  if (size.success) return { ...(size.data.cpu !== null && { cpu: size.data.cpu }), ...(size.data.memory !== null && { memory: size.data.memory }) };

  return entry.azure === null ? {} : { [entry.field]: entry.azure };
}

/**
 * `link` with each value the Plan took from Azure written into its App's
 * entry: what Azure runs, so a failed apply leaves the file true. Only a
 * field `azine.json` holds is ever taken, so its key keeps
 * its place.
 */
export function withTakenValues(link: Link, plan: Plan): Link {
  const taken = takenOf(driftOf(plan));

  if (taken.length === 0) return link;

  return {
    ...link,
    apps: link.apps.map((app) => {
      const fields: Partial<AppEntry> = Object.assign({}, ...taken.filter((entry) => entry.app === app.name).map(fieldsOf));

      return Object.keys(fields).length === 0 ? app : withFields(app, fields);
    }),
  };
}

/** A forced setting's value as its reset row says it: a flag `on` or `off`, the rest as `drift[]` has it (transport already in lower case). */
function forcedWords(value: Drift["azure"]): string {
  if (value === true) return "on";

  return value === false ? "off" : String(value);
}

/** What the Plan's row says of a forced setting changed in Azure, after the resource's name: `transport http2 → auto · changed in Azure, azine sets it`; one with no single value, `azine's probes · …`. */
export function resetRow(entry: Drift): string {
  const change = entry.azure === null || entry.set === undefined || entry.set === null ? "" : ` ${forcedWords(entry.azure)} → ${forcedWords(entry.set)}`;

  return `${fieldName(entry.field)}${change} · ${forcedResetReason}`;
}

/** What the Plan's row says of a value taken from Azure, after the resource's name. */
export function takenRow(entry: Drift): string {
  return `${valueWords(entry.field, entry.azure)} · changed in Azure, kept and written to azine.json`;
}

/** What the Plan's row says of a conflict settled with azine.json's value: `CPU and memory 2 cores · 4Gi · changed in Azure too, replaces Azure's 1 core · 2Gi`. */
export function replacedRow(entry: Drift): string {
  return `${valueWords(entry.field, entry.file)} · changed in Azure too, replaces Azure's ${valueAlone(entry.field, entry.azure)}`;
}

/** The values taken, as the `Commit` line names them: `max replicas`, `max replicas, CPU and memory`; with several Apps each by its App, `web's max replicas, sync's schedule`. Null when none was taken. */
function takenWords(drift: readonly DeployDrift[]): string | null {
  const taken = takenOf(drift);

  if (taken.length === 0) return null;

  const several = new Set(taken.map((entry) => entry.app)).size > 1;

  return taken.map((entry) => (several ? `${entry.app}'s ${fieldName(entry.field)}` : fieldName(entry.field))).join(", ");
}

/** The closing summary's `Commit` line when values were taken from Azure: `azine.json: max replicas taken from Azure`. */
export function commitTaken(drift: readonly DeployDrift[] | undefined, files: readonly string[]): string | null {
  const words = takenWords(drift ?? []);

  return words === null ? null : `${filesNamed(files)}: ${words} taken from Azure`;
}

/** Notice `drift-taken`: azine.json changed, commit it; null when nothing was taken. */
export function driftTakenNotice(drift: readonly DeployDrift[]): DeployNotice | null {
  const words = takenWords(drift);

  if (words === null) return null;

  return { kind: "drift-taken", message: `azine.json now holds ${words} as changed in Azure; commit azine.json`, fields: takenOf(drift).map((entry) => ({ app: entry.app, field: entry.field })) };
}

/** What the Plan's row says of a value changed only in Azure and kept as it is, `h=` unchanged: on a Preview `kept on this Preview`, on production (CI's column) `kept`. */
export function keptRow(entry: Drift, stage: Plan["stage"]): string {
  return `${valueWords(entry.field, entry.azure)} · changed in Azure, ${stage.kind === "preview" ? "kept on this Preview" : "kept"}`;
}

/** The entries CI warns of: kept, and replaced by azine.json's value. */
function warnedOf(drift: readonly DeployDrift[]): FieldDrift[] {
  return drift.filter((entry): entry is FieldDrift => entry.action === "kept" || entry.action === "replaced");
}

/**
 * The text of each CI warning, one per field kept or replaced:
 * `crew-tty's max replicas changed in
 * Azure (10); kept. Run azine deploy on your machine to take it into
 * azine.json.`, on a Preview `…; kept on this Preview.`, and
 * `crew-tty's CPU and memory: azine.json's 2 cores · 4Gi replaced Azure's 1 core · 2Gi.`
 */
function driftWarnings(drift: readonly DeployDrift[]): string[] {
  return warnedOf(drift).map((entry) => {
    const name = `${entry.app}'s ${fieldName(entry.field)}`;

    if (entry.action === "replaced") return `${name}: azine.json's ${valueAlone(entry.field, entry.file)} replaced Azure's ${valueAlone(entry.field, entry.azure)}.`;

    return `${name} changed in Azure (${valueAlone(entry.field, entry.azure)}); ${entry.stage.kind === "preview" ? "kept on this Preview." : "kept. Run azine deploy on your machine to take it into azine.json."}`;
  });
}

/**
 * A workflow command's message escaped as GitHub's runner reads it back:
 * `%`, CR and LF as `%25`, `%0D`, `%0A` (actions/toolkit,
 * packages/core/src/command.ts, `escapeData`, read 2026-12-02; GitHub
 * Docs, "Workflow commands for GitHub Actions", says nothing on escaping).
 */
function escapedData(text: string): string {
  return text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}

/** CI's job-log lines for `drift`: one `::warning title=azine Drift::…` annotation per field kept or replaced. */
export function driftAnnotations(drift: readonly DeployDrift[]): string[] {
  return driftWarnings(drift).map((text) => `::warning title=azine Drift::${escapedData(text)}`);
}

/** Notice `drift-ci`, the `--json` twin of CI's warnings, one for kept and replaced values alike; null when CI warned of none. */
export function driftCiNotice(drift: readonly DeployDrift[]): DeployNotice | null {
  const warned = warnedOf(drift);

  if (warned.length === 0) return null;

  return { kind: "drift-ci", message: driftWarnings(drift).join(" "), fields: warned.map((entry) => ({ app: entry.app, field: entry.field })) };
}
