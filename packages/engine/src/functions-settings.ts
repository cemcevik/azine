// A Function App's sizing as its site holds it: Flex Consumption's
// `functionAppConfig.scaleAndConcurrency`, whose `maximumInstanceCount` is
// `maxInstances` and `instanceMemoryMB` is `instanceMemory`. A site's GET
// gives it back with `alwaysReady` and `triggers` beside them (real Azure,
// 2026-11-21:
// `{"alwaysReady":null,"maximumInstanceCount":40,"instanceMemoryMB":2048,"triggers":null}`),
// which azine never writes and always keeps.

import { z } from "zod";

import type { AppSettings } from "./app-settings.ts";
import type { Json } from "./http/send.ts";

/** What a new Function App is created with when `azine.json` holds no sizing: 40 instances of 2048 MB. */
const functionAppScaleDefaults = { maximumInstanceCount: 40, instanceMemoryMB: 2048 } as const;

/** A site's `scaleAndConcurrency`: the two fields azine writes, every other key carried as it is. */
const scaleSchema = z.looseObject({ maximumInstanceCount: z.number().nullish(), instanceMemoryMB: z.number().nullish() });

/** The site's `scaleAndConcurrency` as a read gives it: any JSON object, or none. */
type Scale = Record<string, Json> | null | undefined;

/**
 * The `scaleAndConcurrency` a site is written with: Azure's (`scale`) with
 * each field `settings` holds set and every other key kept as it is; a new
 * site's (`scale` null) the defaults with the fields set.
 */
export function sizedScale(scale: Scale, settings: AppSettings) {
  return {
    ...(scale ?? functionAppScaleDefaults),
    ...(settings.maxInstances !== undefined && { maximumInstanceCount: settings.maxInstances }),
    ...(settings.instanceMemory !== undefined && { instanceMemoryMB: settings.instanceMemory }),
  };
}

/** The sizing a site's `scaleAndConcurrency` holds: each field Azure gives as a number, none it leaves out. */
export function scaleSizing(scale: Scale): AppSettings {
  const parsed = scaleSchema.safeParse(scale ?? {});
  const instances = parsed.data?.maximumInstanceCount ?? null;
  const memory = parsed.data?.instanceMemoryMB ?? null;

  return { ...(instances !== null && { maxInstances: instances }), ...(memory !== null && { instanceMemory: memory }) };
}

/** Whether the site already holds every field `settings` sets: then nothing is sent. */
export function holdsScale(scale: Scale, settings: AppSettings): boolean {
  const held = scaleSizing(scale);

  return (settings.maxInstances === undefined || held.maxInstances === settings.maxInstances) && (settings.instanceMemory === undefined || held.instanceMemory === settings.instanceMemory);
}
