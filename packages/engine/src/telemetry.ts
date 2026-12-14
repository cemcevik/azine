import { z } from "zod";

import type { DestroyKind } from "./destroy.ts";
import type { Plan, ResourceKind } from "./plan.ts";

// The engine's telemetry sink: the typed facts the engine emits while it
// works, through a sink its host passes in `EngineDeps` (or none). The engine
// never sends anything itself: the CLI's sink folds the facts into its
// command's event, a dashboard passes its own or none. Each fact holds
// numbers and fixed values only, never a name, an ID or a path.

/** A deploy's phases: building the App's code (an image, or a Function App's package), pushing it where Azure runs it from, and the rest of the deploy. */
export const phases = ["build", "push", "deploy"] as const;

export type Phase = (typeof phases)[number];

/** The kinds of resource whose made and removed counts are sent. */
export const countedKinds = ["resourceGroups", "environments", "containerApps", "functionApps", "jobs", "registries", "previews"] as const;

export type CountedKind = (typeof countedKinds)[number];

/** How many of each kind a run made or removed; a kind it touched none of is absent. */
export type ResourceCounts = Partial<Record<CountedKind, number>>;

/** The stores whose format a run read, by their mark: azine.json's `version`, the tags' shape generation (`g=`). */
export const readStores = ["azine.json", "tag"] as const;

export type ReadStore = (typeof readStores)[number];

/** One fact the engine emits. */
export const telemetryFactSchema = z.discriminatedUnion("kind", [
  /** A phase of one App's deploy took `ms`. */
  z.object({ kind: z.literal("phase"), phase: z.enum(phases), ms: z.number().min(0) }),
  /** A store was read at format `mark`. */
  z.object({ kind: z.literal("format-read"), store: z.enum(readStores), mark: z.int().min(1) }),
  /** A Plan a run applies makes or removes these. */
  z.object({ kind: z.literal("resources"), change: z.enum(["created", "removed"]), counts: z.partialRecord(z.enum(countedKinds), z.int().min(0)) }),
]);

export type TelemetryFact = z.infer<typeof telemetryFactSchema>;

/** Where the engine emits its facts; a host without one passes none. It must not throw. */
export type TelemetrySink = (fact: TelemetryFact) => void;

/** The counted kind each Plan or destroy kind is; a kind not counted is absent. */
const countedAs: Partial<Record<ResourceKind | DestroyKind, CountedKind>> = {
  "resource-group": "resourceGroups",
  "preview-group": "resourceGroups",
  environment: "environments",
  "holder-environment": "environments",
  "container-app": "containerApps",
  "function-app": "functionApps",
  job: "jobs",
  registry: "registries",
  "staging-registry": "registries",
};

/** What counting reads of a deploy's or a destroy's Plan: its Stage's kind, and each item's kind and action. */
export type CountedPlan = { stage: { kind: Plan["stage"]["kind"] }; items: readonly { kind: ResourceKind | DestroyKind; action: string }[] };

/** The App kinds a Preview is made of. */
const appKinds: readonly (ResourceKind | DestroyKind)[] = ["container-app", "function-app", "job"];

/** The Plan's items with `action`, by counted kind. */
function countedWith(plan: CountedPlan, action: "create" | "delete"): ResourceCounts {
  const counts: ResourceCounts = {};

  for (const item of plan.items) {
    const as = item.action === action ? countedAs[item.kind] : undefined;

    if (as !== undefined) counts[as] = (counts[as] ?? 0) + 1;
  }

  return counts;
}

/**
 * What a deploy's Plan makes, by counted kind, as the Plan shows it: each
 * item it creates, and a Preview when it is a Preview's Plan that creates
 * every App it holds (the Preview's first deploy).
 */
export function createdCounts(plan: CountedPlan): ResourceCounts {
  const counts = countedWith(plan, "create");
  const apps = plan.items.filter((item) => appKinds.includes(item.kind));

  if (plan.stage.kind === "preview" && apps.length > 0 && apps.every((item) => item.action === "create")) counts.previews = 1;

  return counts;
}

/** What a destroy's Plan (or a Preview's removal) deletes, by counted kind, as the Plan shows it; a Preview's Plan removes that Preview. */
export function removedCounts(plan: CountedPlan): ResourceCounts {
  const counts = countedWith(plan, "delete");

  if (plan.stage.kind === "preview" && plan.items.some((item) => item.action === "delete")) counts.previews = 1;

  return counts;
}

/** What a deploy's Plan deletes, by counted kind, as the Plan shows it (an App's old resource on another Target, say). */
export function deletedCounts(plan: CountedPlan): ResourceCounts {
  return countedWith(plan, "delete");
}
