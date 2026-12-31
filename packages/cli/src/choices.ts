import { printJson } from "./json-print.ts";
import { ArmClient, AzineError, apiVersions, choiceNames, expressReason, groupNameOf, isExpressEnvironment, isPrivateRegistry, managedEnvironment, projectOf, registry, resourceGroup, subscription } from "@azine/engine";

import { armDeps } from "./deps.ts";
import { stringValue } from "./flag-values.ts";
import { readLinkIfDeployed } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { lastSubscription } from "./machine-state.ts";

import type { Invocation } from "./cli.ts";
import type { ChoiceName } from "@azine/engine";

/** Entries a choice list shows; `total` says how many matched. */
const maxOptions = 20;

// Subscriptions nothing can be deployed into.
const unusableStates = new Set(["disabled", "deleted"]);

/** One option as `choices --json` lists it; a subscription's carries the ID of its Microsoft Entra tenant. */
export type ChoiceOption = { id: string; name: string; tenantId?: string; location?: string; resourceGroup?: string; private?: boolean; unsupported?: string };

/** Why an Express Environment is listed but can't be deployed to: ENVIRONMENT_EXPRESS's reason, for an agent choosing. */
const expressUnsupported = `Express Environment, which azine doesn't deploy to: ${expressReason}`;

/**
 * Registries are listed in the deploy's subscription only; one in another
 * (a platform team's shared-services subscription) is picked by its ID.
 */
const registryElsewhereNote = "A registry in another subscription is picked by its ID: --registry <its resource ID>";

/** A choice list: at most 20 options, and how many matched. */
export type ChoiceList = { options: ChoiceOption[]; total: number };

/** Where a list looks, and what it keeps. */
export type ChoiceQuery = {
  subscription?: string | undefined;
  resourceGroup?: string | undefined;
  search?: string | undefined;
  /** The subscription last used, listed first. */
  lastUsed?: string | undefined;
};

const byName = (a: ChoiceOption, b: ChoiceOption) => a.name.localeCompare(b.name, "en") || a.id.localeCompare(b.id, "en");

/** Every option of `kind` the login can see, before search and cap, the subscription last used first: what a terminal's picker filters as the person types; what each kind lists is read from Azure. */
export async function listAllChoices(arm: ArmClient, kind: ChoiceName, query: ChoiceQuery): Promise<ChoiceOption[]> {
  if (kind === "subscription") {
    const last = query.lastUsed;

    return (await arm.list("/subscriptions", apiVersions.subscription, subscription))
      .filter((entry) => !unusableStates.has(entry.state.toLowerCase()))
      .map((entry): ChoiceOption => ({ id: entry.subscriptionId, name: entry.displayName, tenantId: entry.tenantId }))
      .toSorted((a, b) => Number(b.id === last) - Number(a.id === last) || byName(a, b));
  }

  if (query.subscription === undefined) throw new AzineError("INTERNAL_ERROR", `A ${kind} list needs a subscription`);

  const scope = `/subscriptions/${query.subscription}`;

  if (kind === "resource-group") {
    return (await arm.list(`${scope}/resourcegroups`, apiVersions.resourceGroup, resourceGroup))
      .map((entry) => ({ id: entry.id, name: entry.name, location: entry.location }))
      .toSorted(byName);
  }

  if (kind === "registry") {
    return (await arm.list(`${scope}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registry))
      // Whether it is private (public access off, reached only through private endpoints): an existing one stays what it is.
      .map((entry) => ({ id: entry.id, name: entry.name, resourceGroup: groupNameOf(entry.id), location: entry.location, private: isPrivateRegistry(entry) }))
      .toSorted(byName);
  }

  if (query.resourceGroup === undefined) throw new AzineError("INTERNAL_ERROR", "An Environment list needs a resource group");

  const group = `${scope}/resourceGroups/${query.resourceGroup}`;

  if ((await arm.get(group, apiVersions.resourceGroup, resourceGroup)) === null) {
    throw new AzineError("RESOURCE_GROUP_NOT_FOUND", `Resource group ${query.resourceGroup} doesn't exist in subscription ${query.subscription}`);
  }

  return (await arm.list(`${group}/providers/Microsoft.App/managedEnvironments`, apiVersions.environment, managedEnvironment))
    .map((entry) => {
      const option: ChoiceOption = { id: entry.id, name: entry.name, location: entry.location };

      if (isExpressEnvironment(entry)) option.unsupported = expressUnsupported;

      return option;
    })
    .toSorted(byName);
}

/** The options of `kind` whose name (or a subscription's ID) contains the search text: at most 20, plus how many matched. */
export async function listChoices(arm: ArmClient, kind: ChoiceName, query: ChoiceQuery): Promise<ChoiceList> {
  const search = query.search?.toLowerCase() ?? "";

  const matches = (await listAllChoices(arm, kind, query)).filter(
    (option) => option.name.toLowerCase().includes(search) || (kind === "subscription" && option.id.toLowerCase().includes(search)),
  );

  return { options: matches.slice(0, maxOptions), total: matches.length };
}

const kindNames: Record<ChoiceName, string> = {
  subscription: "subscriptions",
  "resource-group": "resource groups",
  environment: "Environments",
  registry: "registries",
};

/** `azine choices <kind>`: the matching choices, at most 20 plus the total. */
export async function choices(invocation: Invocation): Promise<void> {
  const kind = choiceKind(invocation.positionals[0]);
  const link = await readLinkIfDeployed(invocation.io.cwd, invocation.io);
  // The login the following deploy would use: the Project's in its folder, else the one in use.
  const login = await loginForSubscription(invocation, projectOf(link), kind === "subscription" ? undefined : stringValue(invocation.values, "subscription"));
  const arm = new ArmClient(armDeps(invocation, login.credential), invocation.cloud);

  const query: ChoiceQuery = {
    subscription: stringValue(invocation.values, "subscription"),
    resourceGroup: stringValue(invocation.values, "resource-group"),
    search: stringValue(invocation.values, "search"),
    lastUsed: await lastSubscription(invocation.io.configFolder, login.account),
  };

  if (kind !== "subscription" && query.subscription === undefined) {
    const visible = await listChoices(arm, "subscription", query.lastUsed === undefined ? {} : { lastUsed: query.lastUsed });

    // The one subscription the login can see needs no flag.
    if (visible.total !== 1) {
      throw new AzineError("INVALID_ARGUMENTS", `azine choices ${kind} needs --subscription: this login can see ${visible.total} subscriptions`, {
        hint: "run azine choices subscription --json, then run the same command again with --subscription <id>",
      });
    }

    query.subscription = visible.options[0]?.id;
  }

  if (kind === "environment" && query.resourceGroup === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "azine choices environment needs --resource-group: Environments are listed per resource group", {
      hint: "run azine choices resource-group --json, then azine choices environment --resource-group <name> --json",
    });
  }

  const { options, total } = await listChoices(arm, kind, query);

  if (invocation.json) {
    printJson(invocation.io, "choices", { kind, options, total, ...(kind === "registry" && { note: registryElsewhereNote }) });

    return;
  }

  const width = Math.max(0, ...options.map((option) => option.name.length)) + 2;
  const lines = options.map((option) => `  ${option.name.padEnd(width)}${kind === "subscription" ? option.id : (option.location ?? "")}${option.private === true ? " · private" : ""}`);

  if (total > options.length) lines.push(`  … ${total - options.length} more; narrow the list with --search <text>`);

  // In the rows' margin, as the sign-in header above them.
  invocation.io.stdout(`${total === 0 ? `  No ${kindNames[kind]} match.` : lines.join("\n")}\n${kind === "registry" ? `  ${registryElsewhereNote}\n` : ""}`);
}

function choiceKind(value: string | undefined): ChoiceName {
  const kind = choiceNames.find((name) => name === value);

  if (kind !== undefined) return kind;

  throw new AzineError("INTERNAL_ERROR", `azine choices got an unchecked kind ${value ?? ""}`);
}
