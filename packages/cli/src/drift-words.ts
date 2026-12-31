// How the CLI says a drifted field and its value: the Plan's rows, the conflict question and its `✓` line,
// the `Commit` line. The engine names fields and values; the words are the
// CLI's.

import { ingressReason, isNotedReason, ownTagsReason, retagWords, signInKeysReason, sizeValue } from "@azine/engine";

import type { Drift, DriftField, PlanItem } from "@azine/engine";

/** How a row and the `Commit` line name a field. */
const fieldWords: Record<DriftField, string> = {
  minReplicas: "min replicas",
  maxReplicas: "max replicas",
  cpuMemory: "CPU and memory",
  maxInstances: "max instances",
  instanceMemory: "instance memory",
  timeout: "timeout",
  retries: "retries",
  parallelism: "parallelism",
  schedule: "schedule",
  command: "command",
  revisionMode: "revision mode",
  ingressExternal: "external ingress",
  targetPort: "target port",
  transport: "transport",
  probes: "azine's probes",
  identity: "azine's identity",
  registry: "azine's registry entry",
  easyAuth: "Easy Auth settings",
};

/** CPU as the Plan says it: `1 core`, `0.5 cores`. */
function cores(cpu: number): string {
  return cpu === 1 ? "1 core" : `${String(cpu)} cores`;
}

/** A field's value as a row says it: `max replicas 10`, `CPU and memory 1 core · 2Gi`, `timeout 900s`. */
export function valueWords(field: DriftField, value: Drift["azure"]): string {
  return value === null ? fieldWords[field] : `${fieldWords[field]} ${valueAlone(field, value)}`;
}

/** A field's value without its name, as the conflict question and its `✓` line say it: `2 cores · 4Gi`, `10`, `900s`; `none` when the side has none. */
export function valueAlone(field: DriftField, value: Drift["azure"]): string {
  const size = sizeValue.safeParse(value);

  if (size.success) return [size.data.cpu === null ? null : cores(size.data.cpu), size.data.memory].filter((part) => part !== null).join(" · ");

  if (value === null) return "none";

  if (field === "timeout") return `${String(value)}s`;

  if (field === "instanceMemory") return `${String(value)} MB`;

  return String(value);
}

/** How the conflict question names a field: `CPU and memory`, `max replicas`. */
export function fieldName(field: DriftField): string {
  return fieldWords[field];
}

/** What a deploy does to an App's public address, as its access changed. */
const ingressWords = { closes: "no public address any more, only your other apps", opens: "gets a public address" } as const;

/**
 * A Plan item's reason as a row and `--json` say it: a tags-only write's
 * names the values it notes first, `instance memory 2048 MB ·
 * already in Azure, noted in azine's tag`, several joined with commas;
 * a write of the Project's own tags names them, `tag costcenter=4711`,
 * after any other reason; a change of the App's public address as
 * `ingressWords` has it, after any other reason too, and sign-in keys Azure
 * keeps from now on after those; any other reason as the engine gives it.
 */
export function planReason(item: Pick<PlanItem, "reason" | "noted" | "has" | "retag" | "ingress" | "signInKeys">): string | undefined {
  const tags = retagWords(item);

  if (tags !== undefined) return item.reason === ownTagsReason ? tags : [otherReason(item), tags].filter((words) => words !== undefined).join(" · ");

  return otherReason(item);
}

function otherReason(item: Pick<PlanItem, "reason" | "noted" | "ingress" | "signInKeys">): string | undefined {
  const words = changeWords(item);

  return words === undefined || words === signInKeysReason || item.signInKeys !== "set" ? words : `${words} · ${signInKeysReason}`;
}

function changeWords(item: Pick<PlanItem, "reason" | "noted" | "ingress">): string | undefined {
  if (item.ingress !== undefined) return item.reason === undefined || item.reason === ingressReason ? ingressWords[item.ingress] : `${item.reason} · ${ingressWords[item.ingress]}`;

  if (item.reason === undefined || !isNotedReason(item.reason) || item.noted === undefined || item.noted.length === 0) return item.reason;

  return `${item.noted.map((unit) => valueWords(unit.field, unit.value)).join(", ")} · ${item.reason}`;
}
