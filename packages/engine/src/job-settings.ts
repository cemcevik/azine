// A job's settings: its `timeout` (Azure's `replicaTimeout`, seconds),
// `retries` (`replicaRetryLimit`), `parallelism` (the schedule's
// `parallelism` and `replicaCompletionCount`), and its container's `cpu`
// and `memory`. Each is absent from azine.json
// unless someone wrote it (`azine job set`, the planned dashboard): absent,
// azine's default when it creates the Job and afterwards whatever Azure has;
// present, set on every write. A scheduled job's trigger is azine's, so a
// schedule changed in the portal is put back by the next deploy; a
// `trigger: azure` job's trigger and scaling are the portal's, so it takes
// no scaling field. Pure: the Container Apps Job Target
// (container-apps-job.ts) reads and writes the Job around these, and the
// CLI checks what it writes to azine.json with `jobSettingsProblem`.

import { z } from "zod";

import { cpuMemoryProblem, presentFields, settingLabel } from "./app-settings.ts";
import { containerAppDefinition } from "./arm/resources.ts";
import { containerAt, jsonFields, sameMemory, sizedTemplate } from "./container-apps-settings.ts";
import { defaultJobParallelism, defaultJobRetries, defaultJobTimeout } from "./job-spec.ts";

import type { SettingsProblem, SettingsSource } from "./app-settings.ts";
import type { ContainerAppDefinition } from "./arm/resources.ts";
import type { JobPlan } from "./job-spec.ts";
import type { Json } from "./http/send.ts";

/** A job's settings, in `azine.json`'s key order. */
export const jobSettingNames = ["timeout", "retries", "parallelism", "cpu", "memory"] as const;

export type JobSettingName = (typeof jobSettingNames)[number];

/** A job's settings, each absent unless someone wrote it. */
export type JobSettings = { timeout?: number; retries?: number; parallelism?: number; cpu?: number; memory?: string };

/**
 * The settings a `trigger: azure` job doesn't take: its scaling is set in
 * the Azure portal with its trigger, and azine never writes either.
 * `parallelism` lives in the trigger's own config, so it is the one;
 * `timeout`, `retries`, `cpu` and `memory` are the Job's and its
 * container's, not its trigger's.
 */
export const jobScalingFields: readonly JobSettingName[] = ["parallelism"];

/**
 * The whole-number fields with the least each takes: a run of at least a
 * second; no retries at all; one replica at least (Azure refused
 * `parallelism: 0` with InvalidTriggerAttribute, "must be greater than
 * 0"). No most is checked here: Azure's own refusal says it.
 */
const wholeNumbers = [
  { name: "timeout", least: 1, hint: "the most seconds a run may take, like 1800" },
  { name: "retries", least: 0, hint: "how many times a failed run is tried again, like 1" },
  { name: "parallelism", least: 1, hint: "how many replicas each run starts, like 1" },
] as const;

/**
 * Why `settings` aren't a job's settings azine writes, for the job `job`
 * running on `trigger` (`azure`, or undefined for a schedule), as `source`
 * names the fields: a scaling field on a `trigger: azure` job; a whole
 * number out of its range; CPU or memory alone, or a pair off the
 * Consumption list (the same rule as a Container App's). Null when they
 * are.
 */
export function jobSettingsProblem(job: string, trigger: string | undefined, settings: JobSettings, source: SettingsSource): SettingsProblem | null {
  const label = (name: JobSettingName) => settingLabel(name, source);
  const scaling = trigger === "azure" ? jobScalingFields.find((name) => settings[name] !== undefined) : undefined;

  if (scaling !== undefined) {
    return {
      problem: `${label(scaling)} scales a job, and ${job} runs on a trigger set in Azure, whose scaling is set in the Azure portal`,
      hint: `leave ${label(scaling)} out, and set ${job}'s scaling in the Azure portal with its trigger`,
    };
  }

  for (const { name, least, hint } of wholeNumbers) {
    const value = settings[name];

    if (value !== undefined && !(Number.isInteger(value) && value >= least)) {
      return { problem: `${label(name)} takes a whole number, ${least} or more, not ${value}`, hint: `give ${label(name)} ${hint}` };
    }
  }

  return cpuMemoryProblem(settings, label, "Container Apps job");
}

/** What a Job's configuration holds of its trigger. */
const triggerFields = ["triggerType", "scheduleTriggerConfig", "manualTriggerConfig", "eventTriggerConfig"] as const;


/** A number azine reads from a Job's configuration, else the default it creates the Job with. */
function numberOr(value: Json | undefined, fallback: number): number {
  return z.number().catch(fallback).parse(value);
}

/**
 * The job's trigger as the deploy sends it. A scheduled job's is azine's,
 * reset to its cron by each deploy whatever the portal changed, its
 * parallelism and completion count azine.json's `parallelism` when it
 * holds one, else Azure's (absent means keep). A `trigger: azure` job is
 * created Manual (an Event Job can't be made without a rule), and
 * afterwards sent as read, never written, but for a job azine ran on a
 * schedule that was moved to a trigger set in Azure (`job set --trigger
 * azure`): its cron stops, and it is Manual until someone sets its trigger
 * in the portal, with the parallelism it had. A Schedule set in the
 * portal is the portal's: only one azine wrote (`written.scheduledByAzine`,
 * from the Job's packed tag) is stopped.
 */
function triggerOf(current: Record<string, Json>, job: JobPlan, written: JobWritten | null) {
  const read = presentFields(current, triggerFields);
  const schedule = jsonFields.parse(current.scheduleTriggerConfig ?? {});
  const parallelism = numberOr(schedule.parallelism, defaultJobParallelism);
  const completions = numberOr(schedule.replicaCompletionCount, defaultJobParallelism);

  if (job.trigger === "azure") {
    if (written === null) return { triggerType: "Manual", manualTriggerConfig: { parallelism: defaultJobParallelism, replicaCompletionCount: defaultJobParallelism } };

    return written.scheduledByAzine && isSchedule(current) ? { triggerType: "Manual", manualTriggerConfig: { parallelism, replicaCompletionCount: completions } } : read;
  }

  return {
    triggerType: "Schedule",
    // Azure fills in parallelism and the completion count as 1 when left out; azine sends its own on a create. The completion count follows parallelism (Learn, "Jobs": it can't be more than parallelism).
    scheduleTriggerConfig: { ...schedule, cronExpression: job.schedule ?? "", parallelism: job.parallelism ?? parallelism, replicaCompletionCount: job.parallelism ?? completions },
  };
}

/** Whether a Job's configuration runs it on a schedule. */
function isSchedule(configuration: Record<string, Json>): boolean {
  return z.string().catch("").parse(configuration.triggerType).toLowerCase() === "schedule";
}

type JobProperties = NonNullable<ContainerAppDefinition["properties"]>;

/** What azine knows of the Job in Azure it writes over: whether azine wrote its Schedule trigger (`scheduledByAzine` of its tags, plan.ts). */
type JobWritten = { scheduledByAzine: boolean };

/** A Job's template as ARM gives it, every field kept. */
const templateSchema = containerAppDefinition.shape.properties.unwrap().shape.template.unwrap().unwrap();

/**
 * The Job's properties with what azine owns of it set (`job`, from
 * azine.json through the Plan) and everything else as `properties` hold it
 * (`runningState`, so a job paused in the portal stays paused; the
 * trigger of a `trigger: azure` job; secrets, registries, other
 * containers): the trigger (`triggerOf`), `replicaTimeout` and
 * `replicaRetryLimit` from `timeout` and `retries` (else Azure's, else
 * azine's defaults on a create: Azure requires the timeout), the command
 * as the container's `args` alone (without one, the image's own start
 * command: `args` the portal set are dropped), and the container's CPU
 * and memory when azine.json holds them. `written`: the
 * Job in Azure as azine knows it, null when there is none yet.
 */
export function jobPropertiesWith(properties: JobProperties, job: JobPlan, container: string, written: JobWritten | null) {
  const configuration = jsonFields.parse(properties.configuration ?? {});
  const others = Object.fromEntries(Object.entries(configuration).filter(([field]) => !new Set<string>(triggerFields).has(field)));
  const template = properties.template ?? {};
  const containers = template.containers ?? [];
  const at = containerAt(containers, container);

  const commanded = containers.map((entry, index) => {
    if (index !== at) return entry;

    const { args: _portal, ...kept } = jsonFields.parse(entry);

    return job.args === undefined ? kept : { ...kept, args: job.args };
  });

  const sized = sizedTemplate(templateSchema.parse({ ...template, containers: commanded }), container, { ...(job.cpu !== undefined && { cpu: job.cpu }), ...(job.memory !== undefined && { memory: job.memory }) });

  return {
    ...jsonFields.parse(properties),
    configuration: {
      ...others,
      ...triggerOf(configuration, job, written),
      replicaTimeout: job.timeout ?? numberOr(configuration.replicaTimeout, defaultJobTimeout),
      replicaRetryLimit: job.retries ?? numberOr(configuration.replicaRetryLimit, defaultJobRetries),
    },
    template: sized,
  };
}

/** What a Job write changes, as the Plan's reason names it (`new schedule, timeout`). */
export type JobChange = "schedule" | "trigger" | "command" | "timeout" | "retries" | "parallelism" | "size";

/** The same value read twice: JSON alike, `args` absent, null and empty alike. */
function same(one: Json | undefined, other: Json | undefined): boolean {
  const plain = (value: Json | undefined) => JSON.stringify(Array.isArray(value) && value.length === 0 ? null : (value ?? null));

  return plain(one) === plain(other);
}

/**
 * What writing the job as `job` would change of the Job Azure has
 * (`current`, as azine knows it: `written`): a schedule the portal changed
 * (put back), a job azine scheduled moved to a trigger set in
 * Azure, the command, and each
 * setting azine.json holds that Azure has another value of. Nothing for a
 * setting azine.json doesn't hold (absent means keep), nor for
 * the trigger of a `trigger: azure` job. The Plan updates the Job for any
 * of these without a new image (`job set`'s change reaches Azure on the
 * next deploy).
 */
export function jobChanges(current: JobProperties, job: JobPlan, container: string, written: JobWritten): JobChange[] {
  const wanted = jobPropertiesWith(current, job, container, written);
  const had = jsonFields.parse(current.configuration ?? {});
  const has = jsonFields.parse(wanted.configuration ?? {});
  const hadSchedule = jsonFields.parse(had.scheduleTriggerConfig ?? {});
  const hasSchedule = jsonFields.parse(has.scheduleTriggerConfig ?? {});
  const containers = current.template?.containers ?? [];
  const ours = containers[containerAt(containers, container)];
  const sent = z.object({ containers: z.array(jsonFields).catch([]) }).catch({ containers: [] }).parse(wanted.template).containers[containerAt(containers, container)];
  const resources = z.object({ cpu: z.number().nullish(), memory: z.string().nullish() }).catch({}).parse(ours?.resources ?? {});
  const changes: JobChange[] = [];

  if (!same(had.triggerType, has.triggerType)) changes.push(job.trigger === "azure" ? "trigger" : "schedule");
  else if (job.trigger !== "azure" && !same(hadSchedule.cronExpression, hasSchedule.cronExpression)) changes.push("schedule");

  if (!same(ours?.args, sent?.args)) changes.push("command");

  if (job.timeout !== undefined && !same(had.replicaTimeout, job.timeout)) changes.push("timeout");

  if (job.retries !== undefined && !same(had.replicaRetryLimit, job.retries)) changes.push("retries");

  if (job.parallelism !== undefined && job.trigger !== "azure" && (!same(hadSchedule.parallelism, job.parallelism) || !same(hadSchedule.replicaCompletionCount, job.parallelism))) changes.push("parallelism");

  if (job.cpu !== undefined && job.memory !== undefined && (resources.cpu !== job.cpu || !sameMemory(resources.memory, job.memory))) changes.push("size");

  return changes;
}
