// What a deploy changes of an App's sizing: the Plan
// compares the sizing `azine.json` holds with what Azure has on every deploy,
// as it does a Job's, and names what differs in its reason. A field
// `azine.json` doesn't hold is never compared ("absent means keep"). Pure, so
// each Target's Plan reads it.

import { sameMemory } from "./container-apps-settings.ts";

import type { AppSettingName, AppSettings } from "./app-settings.ts";

/**
 * How a Plan's reason names a field that differs, in `azine.json`'s key
 * order: a Container App's range as `replicas`, its CPU and memory as
 * `size` (a job's word), a Function App's `instances` and
 * `instance memory`.
 */
const changeWords: readonly (readonly [AppSettingName, string])[] = [
  ["minReplicas", "replicas"],
  ["maxReplicas", "replicas"],
  ["cpu", "size"],
  ["memory", "size"],
  ["maxInstances", "instances"],
  ["instanceMemory", "instance memory"],
];

/** Whether Azure (`azure`) holds the field `name` as `wanted` gives it: memory compared in Gi, so `1.0Gi` is `1Gi`. */
function holds(azure: AppSettings, wanted: AppSettings, name: AppSettingName): boolean {
  if (name !== "memory") return azure[name] === wanted[name];

  return sameMemory(azure.memory, wanted.memory);
}

/**
 * The sizing a deploy changes: each field `wanted` (`azine.json`) holds
 * that Azure (`azure`) has otherwise, named as the Plan's reason names it,
 * once each, in `azine.json`'s order.
 */
export function settingsChanges(azure: AppSettings, wanted: AppSettings): string[] {
  const changed = changeWords.filter(([name]) => wanted[name] !== undefined && !holds(azure, wanted, name));

  return [...new Set(changed.map(([, word]) => word))];
}

/** The Plan's reason for a settings change: `new replicas, size`, a Job's `new schedule, timeout`. */
export function settingsChangeReason(changes: readonly string[]): string {
  return `new ${changes.join(", ")}`;
}
