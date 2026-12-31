import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { AzineError } from "./errors.ts";
import { tagValueProblem } from "./project-tags.ts";

import type { ArmClient } from "./arm/client.ts";

// The tag values a subscription uses, from Azure's list of its tags: what a
// question on a tag offers, so a person enters what their colleagues did.

/** A value and how many resources have it. */
export type ValueInUse = { value: string; resources: number };

/** The values in use by tag name, in lowercase, the most used first. */
export type ValuesInUse = ReadonlyMap<string, readonly ValueInUse[]>;

const tagRead = z.object({
  tagName: z.string(),
  values: z.array(z.object({ tagValue: z.string(), count: z.object({ value: z.number().nullish() }).nullish() })).nullish(),
});

type TagRead = z.infer<typeof tagRead>;

/**
 * The listed tags merged by name without regard to case, values with it, as
 * one tag may come on several pages and in several spellings. A value no
 * resource has (one predefined, or left behind) isn't in use.
 */
export function valuesIn(listed: readonly TagRead[]): ValuesInUse {
  const counted = new Map<string, Map<string, number>>();

  for (const { tagName, values } of listed) {
    const known = counted.get(tagName.toLowerCase()) ?? new Map<string, number>();

    for (const { tagValue, count } of values ?? []) {
      if ((count?.value ?? 0) > 0 && tagValueProblem(tagValue) === null) known.set(tagValue, (known.get(tagValue) ?? 0) + (count?.value ?? 0));
    }

    counted.set(tagName.toLowerCase(), known);
  }

  return new Map([...counted].map(([name, values]) => [name, [...values].map(([value, resources]) => ({ value, resources })).toSorted((one, other) => other.resources - one.resources || one.value.localeCompare(other.value))]));
}

/** The tag values in use in the subscription (Learn, "Tags - List"); none where they can't be read, as they are suggestions alone. */
export async function tagValuesInUse(arm: ArmClient, subscription: string): Promise<ValuesInUse> {
  try {
    return valuesIn(await arm.list(`/subscriptions/${subscription}/tagNames`, apiVersions.tagNames, tagRead));
  } catch (error) {
    if (error instanceof AzineError) return new Map();

    throw error;
  }
}
