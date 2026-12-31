import { z } from "zod";

import type { Stage } from "./stage.ts";

// A setting with one value for production and Previews, or one for each: a
// tag's value, a naming convention.

const eachStageOrBoth = "must be a text for production and Previews, or an object with `production`, `preview` or both";

/** The setting as azine.json holds it: one of `value`, or an object with a value for a Stage at least. */
export const perStage = (value: z.ZodString) =>
  z.union([value, z.looseObject({ production: value.optional(), preview: value.optional() }).refine((each) => each.production !== undefined || each.preview !== undefined, eachStageOrBoth)], eachStageOrBoth);

/** A value for each Stage. */
export const eachStage = z.looseObject({ production: z.string().optional(), preview: z.string().optional() });

type PerStage = string | z.infer<typeof eachStage>;

/** The setting's one value for both Stages; undefined where it has one for each. */
export function valueForBoth(setting: PerStage): string | undefined {
  return z.string().safeParse(setting).data;
}

/** The setting's value for the Stage alone, where it has one for each; undefined for none. */
export function valueForEach(setting: PerStage, stage: Stage["kind"]): string | undefined {
  return eachStage.safeParse(setting).data?.[stage];
}
