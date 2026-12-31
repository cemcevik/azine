// What a deploy knows before it asks: the answers flags and azine.json give, and the choices still missing.

import { ArmClient, AzineError, choiceNames, fallbackRegion, nameRules, sharesKind, suggestedName, targetOf, nameOf, plain } from "@azine/engine";
import { listChoices } from "./choices.ts";
import { stringValue } from "./flag-values.ts";
import { environmentIdOf, environmentIdParts } from "@azine/engine";

import type { Invocation } from "./cli.ts";
import type { ChoiceList } from "./choices.ts";
import type { ChoiceName, InfrastructureChoices, Link, NameRules, Naming, RegionChoice, Stage, StagePlace } from "@azine/engine";

export type Answers = Partial<Record<ChoiceName, string>>;

/** One missing choice in CHOICE_REQUIRED's `details.missing`. */
type MissingChoice = {
  choice: ChoiceName;
  flag: string;
  /** At most 20; empty until every choice in `dependsOn` is made. */
  options: ChoiceList["options"];
  /** How many there are; null until every choice in `dependsOn` is made. */
  total: number | null;
  /** Whether a name that doesn't exist yet makes a new one. */
  newNeedsName: boolean;
  nameRules?: NameRules;
  /** The name azine proposes for a new one, its hash added when the plain name is taken; checked once every choice in `dependsOn` is made. None in a Project from before 0.1.4. */
  suggested?: string;
  dependsOn: ChoiceName[];
  /** The command that searches the whole list, when `options` doesn't hold all of it. */
  searchCommand?: string;
};

/** The env choice in CHOICE_REQUIRED's `details.missing`, on a first deploy of a folder with env files: `details.env.files` lists them. */
export const missingEnv = { choice: "env", flags: ["--env-file <path>", "--no-env"], dependsOn: [] };

/** What a required tag is called in CHOICE_REQUIRED's `details.missing`, whatever its name. */
export const tagChoice = "tag";

const dependsOn: Record<ChoiceName, ChoiceName[]> = {
  subscription: [],
  "resource-group": ["subscription"],
  environment: ["subscription", "resource-group"],
  registry: ["subscription"],
};

/** The region nearest a time zone, by its area; none for a zone that names no area (UTC). */
export function regionNearTimeZone(timeZone: string): string | undefined {
  const byArea = new Map([
    ["Europe", "westeurope"],
    ["Africa", "southafricanorth"],
    ["America", "eastus"],
    ["Asia", "southeastasia"],
    ["Australia", "australiaeast"],
    ["Pacific", "australiaeast"],
  ]);

  return byArea.get(timeZone.split("/")[0] ?? "");
}

/** The answers from flags and the Link; a flag that contradicts the Link is refused. `deployed`: the Stage `stage` is the place of, whose group, for a Preview, isn't the one azine.json has for production. */
export function answersOf(invocation: Invocation, stage: StagePlace | null, deployed: Stage): Answers {
  // A Functions-only Project's Link names no Environment or registry.
  const linked: Answers =
    stage === null
      ? {}
      : {
          subscription: stage.subscription,
          "resource-group": stage.resourceGroup,
          ...(stage.environment !== undefined && { environment: environmentAnswer(stage.environment, stage.resourceGroup) }),
          ...(stage.registry !== undefined && { registry: stage.registry }),
        };

  const answers: Answers = { ...linked };

  for (const choice of choiceNames) {
    const value = stringValue(invocation.values, choice);

    if (value === undefined) continue;

    const known = linked[choice];

    if (known !== undefined && !sameAnswer(choice, known, value, stage)) {
      if (deployed.kind === "preview" && choice === "resource-group") {
        throw new AzineError("INVALID_ARGUMENTS", `This deploys ${plain(deployed.branch)}'s Preview, whose resource group is ${known}; --resource-group ${value} names production's`, {
          hint: "run azine deploy again with --prod to deploy production, or without --resource-group to deploy the Preview (--preview-group names the Previews' group)",
        });
      }

      throw new AzineError("INVALID_ARGUMENTS", `This folder is linked to ${choice} ${known} in azine.json; --${choice} ${value} would move the Project`, {
        hint: `run azine deploy again without --${choice}; moving a Project is azine destroy, then azine deploy`,
      });
    }

    answers[choice] = value;
  }

  return answers;
}

/** The Link's Environment as `--environment` names it: its name in the Project's own group, its full ID in another. */
function environmentAnswer(id: string, resourceGroup: string): string {
  const parts = environmentIdParts(id);

  return parts !== null && parts.resourceGroup.toLowerCase() !== resourceGroup.toLowerCase() ? id : nameOf(id);
}

/** Whether a flag names what the Link does: an Environment by its name or its ID alike. */
function sameAnswer(choice: ChoiceName, known: string, value: string, stage: StagePlace | null): boolean {
  if (choice !== "environment" || stage === null) return known.toLowerCase() === value.toLowerCase();

  return environmentIdOf(stage.subscription, stage.resourceGroup, known).toLowerCase() === environmentIdOf(stage.subscription, stage.resourceGroup, value).toLowerCase();
}

/** The choices a deploy needs: a Project of Function Apps alone has no Environment or registry. */
export function neededChoices(functionsOnly: boolean): ChoiceName[] {
  return functionsOnly ? choiceNames.filter((choice) => choice !== "environment" && choice !== "registry") : [...choiceNames];
}

/** The Apps whose Target makes no Environment (Function Apps): what a notice names when a first Container App's existing Environment is outside the Project's VNet. */
export function outsideEnvironment(apps: Link["apps"]): string[] {
  return apps.flatMap((entry) => (sharesKind(targetOf(entry), "environment") ? [] : [entry.name]));
}

/** The Link's Environment as `--environment` names it (its full ID in another group): null for a Project of Function Apps alone, which has none. */
export function linkedEnvironment(place: StagePlace | null): string | null {
  return place?.environment === undefined ? null : environmentAnswer(place.environment, place.resourceGroup);
}

/** What a missing choice offers; lists that need an earlier choice stay empty until it is made. */
export async function describeMissing(arm: ArmClient, choice: ChoiceName, answers: Answers, known: { naming: Naming; lastSubscription: string | undefined }): Promise<MissingChoice> {
  const needs = dependsOn[choice];
  const ready = needs.every((earlier) => answers[earlier] !== undefined);
  const entry: MissingChoice = { choice, flag: `--${choice}`, options: [], total: null, newNeedsName: choice !== "subscription", dependsOn: needs };

  if (choice !== "subscription") {
    entry.nameRules = nameRules[choice];

    const suggested = await suggestedName(arm, known.naming, choice, { subscription: answers.subscription, resourceGroup: answers["resource-group"] });

    if (suggested !== null) entry.suggested = suggested;
  }

  if (!ready) return entry;

  const list = await listChoices(arm, choice, { subscription: answers.subscription, resourceGroup: answers["resource-group"], lastUsed: known.lastSubscription }).catch(
    (error: Error) => {
      // A resource group that doesn't exist yet holds no Environments.
      if (error instanceof AzineError && error.code === "RESOURCE_GROUP_NOT_FOUND") return { options: [], total: 0 };

      throw error;
    },
  );

  entry.options = list.options;
  entry.total = list.total;

  if (list.total > list.options.length) {
    const scope = [
      ...(choice === "subscription" ? [] : [`--subscription ${answers.subscription ?? ""}`]),
      ...(choice === "environment" ? [`--resource-group ${answers["resource-group"] ?? ""}`] : []),
    ];

    entry.searchCommand = ["azine choices", choice, ...scope, "--search <text> --json"].join(" ");
  }

  return entry;
}

/** The region default before even the subscription is known: an existing group or Environment may still decide it. */
export function regionWithoutAzure(region: InfrastructureChoices["region"]): RegionChoice {
  if (region.given !== undefined) return { value: region.given.value, source: region.given.source };

  if (region.lastUsed !== undefined) return { value: region.lastUsed, source: "last-used" };

  if (region.timeZone !== undefined) return { value: region.timeZone, source: "time-zone" };

  return { value: fallbackRegion, source: "default" };
}
