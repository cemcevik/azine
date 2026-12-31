import { failedReason } from "./plan.ts";
import { ownTagsReason, withoutRetag } from "./project-tags.ts";
import { mergeTags } from "./shared-tags.ts";

import type { ArmClient } from "./arm/client.ts";
import type { PlanItem, Tags } from "./plan.ts";

// Writing the tags a Plan has for resources that are there. Apart from the
// planning in tag-plan.ts, which reads every Target: a Target's own module
// applies its Plan with this.

/** A write of a resource's tags alone: `step` is its place in the deploy's progress. */
type TagWrite = { step: string; id: string; tags: Tags };

/** A Plan, or a part of one, with its tags writes taken out. */
type Split<T> = { plan: T & { items: PlanItem[] }; writes: TagWrite[] };

/**
 * The Plan's tags writes, apart from the rest of its work: `plan` is what
 * the apply does after them, an item with nothing else to change kept as it
 * is. One left Failed is sent whole again, its tags with it.
 */
function splitTagWrites<T extends { items: readonly PlanItem[] }>(plan: T): Split<T> {
  const writes = plan.items.flatMap((item): TagWrite[] =>
    item.retag === undefined || item.reason === failedReason ? [] : [{ step: item.reason === ownTagsReason ? item.id : `${item.id}#tags`, id: item.id, tags: item.retag }],
  );

  return { plan: { ...plan, items: plan.items.map(withoutRetag) }, writes };
}

/** Writes the tags of the Plan's existing resources, before anything else, so a later write of one meets the organisation's rules; returns the Plan without them. */
export async function writeTags<T extends { items: readonly PlanItem[] }>(arm: ArmClient, whole: T, tracked: (step: string, change: () => Promise<void>) => Promise<void>): Promise<T & { items: PlanItem[] }> {
  const { plan, writes } = splitTagWrites(whole);

  for (const { step, id, tags } of writes) await tracked(step, () => mergeTags(arm, id, tags));

  return plan;
}
