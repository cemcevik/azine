import { z } from "zod";

import { tagsOnly } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Tags } from "./plan.ts";

// Changing a Shared resource's tags (a hand-over) when another destroy, or a
// person, may change them at the same moment, from this machine or another.
// Neither a registry nor an Environment honours If-Match on Azure (observed
// 2026-11-01), so a PATCH of the whole tag set would drop a tag someone wrote
// between the read and the write; ARM's tags endpoint merges only the tags
// azine changes, on the server.

/** ARM's tags endpoint (Microsoft.Resources), the same version for every resource. */
const tagsApiVersion = "2021-04-01";

/** How many times a change that didn't hold is read again and sent again. */
const attempts = 5;

/**
 * Applies `change` to the resource's current tags and merges the tags it
 * adds or changes into the resource through ARM's tags endpoint
 * (`operation: Merge`): every other tag stays as it is on the server, and a
 * tag `change` drops is not removed. Each write is read back, and sent
 * again if another write replaced it. `change` returns null once there is
 * nothing left to change, so it says when a retry is done. Returns `gone`
 * when the resource no longer exists.
 */
export async function changeTags(arm: ArmClient, id: string, apiVersion: string, change: (tags: Tags) => Tags | null): Promise<"changed" | "unchanged" | "gone"> {
  // One round more than writes: the last only reads back the last write.
  for (let attempt = 1; attempt <= attempts + 1; attempt += 1) {
    const read = await arm.get(id, apiVersion, tagsOnly);

    if (read === null) return "gone";

    const current = read.tags ?? {};
    const next = change(current);

    if (next === null) return attempt === 1 ? "unchanged" : "changed";

    if (attempt > attempts) break;

    const changed = Object.fromEntries(Object.entries(next).filter(([key, value]) => current[key] !== value));

    try {
      await mergeTags(arm, id, changed);
    } catch (error) {
      if (error instanceof AzineError && error.details?.status === 404) return "gone";

      throw error;
    }
  }

  throw new AzineError("AZURE_OPERATION_FAILED", `The tags of ${id} kept changing under azine's update (${attempts} tries); another Project is changing them too`, {
    retryable: true,
    details: { resource: id },
  });
}

/**
 * Merges `tags` into the resource's own through ARM's tags endpoint
 * (`operation: Merge`), every other tag left as it is: a tags-only write, as
 * the deploy gives an App resource's `h=` a value both sides already share.
 * Answered 200 at once on a Container App, a job and a Function App, the tag
 * read back as sent and no new revision (observed 2026-12-02).
 */
export async function mergeTags(arm: ArmClient, id: string, tags: Tags): Promise<void> {
  await arm.patch(`${id}/providers/Microsoft.Resources/tags/default`, tagsApiVersion, { operation: "Merge", properties: { tags } }, z.json());
}
