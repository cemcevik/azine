import { choiceKeys, countedKinds, frameworkSlugs, maxCount, maxFormatMark, maxPhaseSeconds, regionOf } from "@azine/telemetry-event";
import { z } from "zod";

import { telemetryFactSchema } from "@azine/engine";

import type { LoginSourceName } from "./login/logins.ts";
import type { BuildLocation } from "./machine-state.ts";
import type { AzineError, CountedPlan, Phase, ReadStore, ResourceCounts, TargetName, TelemetryFact } from "@azine/engine";
import type { CommandEvent, LoginKind } from "@azine/telemetry-event";

// The CLI's telemetry sink: the facts a
// command's run emits, the engine's and the CLI's own, folded into the
// fields its event adds. Nothing here sends anything or decides whether
// telemetry is on; a command with it off folds facts nobody reads.

/** What a deploy tells about itself once its Plan is accepted; its phases come from the engine. */
export type DeployFact = {
  kind: "deploy";
  firstDeploy: boolean;
  stage: "production" | "preview";
  appCount: number;
  frameworks: string[];
  targets: TargetName[];
  build: BuildLocation;
  privateNetwork: boolean;
  /** The region as azine has it; sent as the event's list has it. */
  region: string;
  login: LoginSourceName;
};

/** One fact a command's run emits: the engine's, or the CLI's own deploy fact. */
export type CommandFact = TelemetryFact | DeployFact;

/** Where a command's facts go: `Io.telemetry`. It never throws. */
export type CommandSink = (fact: CommandFact) => void;

/** The log entry a background driver passes an engine fact up in, to the command watching its log. */
export const factEvent = "telemetry.fact";

/** A `telemetry.fact` log entry, its fact checked as it is read back. */
export const factEntrySchema = z.object({ event: z.literal(factEvent), fact: telemetryFactSchema });

/** A deploy's login kind as the event names it: a saved person's login is `browser` (azine keeps no record of a device-code sign-in), GitHub Actions' is its OIDC token. */
const loginKindOf: Record<LoginSourceName, LoginKind> = {
  az: "az",
  azd: "azd",
  browser: "browser",
  "service-principal": "service-principal",
  "managed-identity": "managed-identity",
  "github-actions": "github-oidc",
};

/** The fields a command's facts add to its event. */
export type FactFields = Partial<Omit<CommandEvent, "command" | "flags" | "errorCode" | "durationMs" | "version" | "os" | "cpu" | "caller" | "launchedBy">>;

/** The deploy fact of a Plan a deploy applies: what it deploys, where, and as which login. */
export function deployFactOf(deploy: { firstDeploy: boolean; plan: CountedPlan & { region: { value: string } }; routes: { framework: string; target: TargetName }[]; build: BuildLocation; login: LoginSourceName }): DeployFact {
  const { plan, routes } = deploy;

  return {
    kind: "deploy",
    firstDeploy: deploy.firstDeploy,
    stage: plan.stage.kind,
    appCount: routes.length,
    frameworks: routes.map((route) => route.framework),
    targets: routes.map((route) => route.target),
    build: deploy.build,
    privateNetwork: plan.items.some((item) => item.kind === "virtual-network" || item.kind === "private-endpoint"),
    region: plan.region.value,
    login: deploy.login,
  };
}

/** Each value once, in the order first seen. */
function distinct<T>(values: T[]): T[] {
  return [...new Set(values)];
}

/** Sums `more` into `into`, each kind at most `maxCount`. */
function added(into: ResourceCounts, more: ResourceCounts): ResourceCounts {
  const sum: ResourceCounts = { ...into };

  for (const kind of countedKinds) {
    const value = more[kind];

    if (value !== undefined) sum[kind] = Math.min((sum[kind] ?? 0) + value, maxCount);
  }

  return sum;
}

const missingSchema = z.object({ missing: z.array(z.object({ choice: z.string() })) });

/** The choices a `CHOICE_REQUIRED` names in `details.missing`, those on the event's list, each once; none for one that names none (`access`'s several matches). */
export function missedChoiceOf(error: AzineError | null): (typeof choiceKeys)[number][] {
  if (error?.code !== "CHOICE_REQUIRED") return [];

  const parsed = missingSchema.safeParse(error.details);

  if (!parsed.success) return [];

  return distinct(parsed.data.missing.flatMap(({ choice }) => choiceKeys.filter((key) => key === choice)));
}

/**
 * A command's facts as its event's fields: the deploy fact's, the phases
 * summed in whole seconds (only once the deploy phase ended: a run the
 * CLI stopped watching sends none), the highest format of each store
 * read, the counts made and removed, and the choices a `CHOICE_REQUIRED`
 * missed. Each is bounded as the schema bounds it.
 */
export function factFields(facts: readonly CommandFact[], error: AzineError | null): FactFields {
  const fields: FactFields = {};
  const ms: Record<Phase, number> = { build: 0, push: 0, deploy: 0 };
  let ended = false;
  let created: ResourceCounts | null = null;
  let removed: ResourceCounts | null = null;
  const marks: Partial<Record<ReadStore, number>> = {};

  for (const fact of facts) {
    switch (fact.kind) {
      case "deploy": {
        Object.assign(fields, {
          firstDeploy: fact.firstDeploy,
          stage: fact.stage,
          appCount: Math.min(Math.max(fact.appCount, 1), maxCount),
          frameworks: distinct(fact.frameworks.flatMap((slug) => frameworkSlugs.filter((known) => known === slug))),
          targets: distinct(fact.targets),
          build: fact.build === "remote" ? "azure" : "local",
          privateNetwork: fact.privateNetwork,
          region: regionOf(fact.region),
          loginKind: loginKindOf[fact.login],
        });

        break;
      }

      case "phase": {
        ms[fact.phase] += fact.ms;

        if (fact.phase === "deploy") ended = true;

        break;
      }

      case "format-read": {
        marks[fact.store] = Math.max(marks[fact.store] ?? 1, Math.min(fact.mark, maxFormatMark));

        break;
      }

      case "resources": {
        // A Plan that makes or removes nothing counted sends no counts.
        if (Object.keys(fact.counts).length === 0) break;

        if (fact.change === "created") created = added(created ?? {}, fact.counts);
        else removed = added(removed ?? {}, fact.counts);

        break;
      }
    }
  }

  const seconds = (phase: Phase) => Math.min(Math.round(ms[phase] / 1000), maxPhaseSeconds);

  if (ended) fields.phaseSeconds = { build: seconds("build"), push: seconds("push"), deploy: seconds("deploy") };

  if (marks["azine.json"] !== undefined) fields.azineJsonVersion = marks["azine.json"];

  if (marks.tag !== undefined) fields.tagGeneration = marks.tag;

  if (created !== null) fields.created = created;

  if (removed !== null) fields.removed = removed;

  const missed = missedChoiceOf(error);

  if (missed.length > 0) fields.missedChoice = missed;

  return fields;
}
