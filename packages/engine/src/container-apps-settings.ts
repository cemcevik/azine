// A Container App's sizing as its template holds it:
// `template.scale.minReplicas` and `maxReplicas`, and azine's container's
// `resources.cpu` and `memory` (Learn, "Containers in Azure Container Apps",
// Configuration). A field absent from `azine.json` is left as Azure has it; a
// field present is set. Pure: the Container Apps Target reads and writes the
// App around these.

import { z } from "zod";

import type { AppSettings } from "./app-settings.ts";
import type { ContainerAppDefinition } from "./arm/resources.ts";
import type { Json } from "./http/send.ts";

type Template = NonNullable<NonNullable<ContainerAppDefinition["properties"]>["template"]>;

/** A memory size as azine writes it: `0.5Gi`, `1Gi`, `1.5Gi`. */
export function memoryText(gibibytes: number): string {
  return `${gibibytes}Gi`;
}

/** A memory size's Gi, from `1Gi`, `1.0Gi` or `0.5Gi`; null for any other text. */
export function memoryGi(text: string): number | null {
  const match = /^(\d+(?:\.\d+)?)Gi$/.exec(text.trim());

  return match === null ? null : Number(match[1]);
}

/** Whether two memory sizes are the same in Gi, so `1.0Gi` is `1Gi`; a size absent or not in Gi is the same as none, not even another such. */
export function sameMemory(one: string | null | undefined, other: string | null | undefined): boolean {
  const gi = one === null || one === undefined ? null : memoryGi(one);

  return gi !== null && other !== null && other !== undefined && gi === memoryGi(other);
}

/** A JSON object, its fields as they are. */
const jsonObject = z.record(z.string(), z.json());

/** An object ARM gave, its fields as they are; empty for anything else. */
export const jsonFields = z.record(z.string(), z.json()).catch({});

/** What azine reads of the template's scale and a container's resources. */
const scaleRead = z.object({ minReplicas: z.number().nullish(), maxReplicas: z.number().nullish() }).catch({});
const resourcesRead = z.object({ cpu: z.number().nullish(), memory: z.string().nullish() }).catch({});

/** azine's container: the one named after the App or job, else the first. */
export function containerAt(containers: readonly { name?: string | null | undefined }[], container: string): number {
  return Math.max(0, containers.findIndex((entry) => entry.name === container));
}

/**
 * The template with the settings `azine.json` holds set on it, and every
 * other field kept as Azure has it: replicas on `scale` (its rules kept;
 * scale rules stay in Azure), CPU and memory on azine's container, always
 * together. A container's `ephemeralStorage` is left out when CPU changes:
 * on the Consumption plan Azure sizes it from the CPU itself (a guess, not
 * observed).
 */
export function sizedTemplate(template: Template, container: string, settings: AppSettings): Record<string, Json> {
  const { minReplicas, maxReplicas, cpu, memory } = settings;
  // Every field as it is: a template ARM gave, or the one a deploy makes, holds JSON alone.
  const sized = jsonObject.parse(template);

  if (minReplicas !== undefined || maxReplicas !== undefined) {
    sized.scale = { ...jsonFields.parse(template.scale ?? {}), ...(minReplicas !== undefined && { minReplicas }), ...(maxReplicas !== undefined && { maxReplicas }) };
  }

  if (cpu === undefined || memory === undefined || (template.containers ?? []).length === 0) return sized;

  const at = containerAt(template.containers ?? [], container);

  sized.containers = (template.containers ?? []).map((entry, index) => {
    const fields = jsonObject.parse(entry);

    if (index !== at) return fields;

    const { ephemeralStorage: _sizedByAzure, ...resources } = jsonFields.parse(entry.resources ?? {});

    return { ...fields, resources: { ...resources, cpu, memory } };
  });

  return sized;
}

/** The sizing of the App's `container` as its template holds it: each field Azure gives, none it leaves out. */
export function templateSizing(template: Template | null | undefined, container: string): AppSettings {
  if (template === null || template === undefined) return {};

  const scale = scaleRead.parse(template.scale ?? {});
  const resources = resourcesRead.parse(template.containers?.[containerAt(template.containers ?? [], container)]?.resources ?? {});
  const gi = resources.memory === null || resources.memory === undefined ? null : memoryGi(resources.memory);
  const sizing: AppSettings = {};

  if (scale.minReplicas !== null && scale.minReplicas !== undefined) sizing.minReplicas = scale.minReplicas;

  if (scale.maxReplicas !== null && scale.maxReplicas !== undefined) sizing.maxReplicas = scale.maxReplicas;

  if (resources.cpu !== null && resources.cpu !== undefined) sizing.cpu = resources.cpu;

  if (gi !== null) sizing.memory = memoryText(gi);

  return sizing;
}

/** Whether the template already holds every setting given, so writing them would change nothing. */
export function holdsSettings(template: Template | null | undefined, container: string, settings: AppSettings): boolean {
  const has = templateSizing(template, container);
  const same = (name: "minReplicas" | "maxReplicas" | "cpu") => settings[name] === undefined || has[name] === settings[name];
  const memory = settings.memory === undefined || sameMemory(has.memory, settings.memory);

  return same("minReplicas") && same("maxReplicas") && same("cpu") && memory;
}
