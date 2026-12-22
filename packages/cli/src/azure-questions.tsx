import {
  ArmClient,
  AzineError,
  apiVersions,
  appAmong,
  canCreateResourceGroups,
  cantMakeGroups,
  checkAddressRange,
  containerApp,
  expressReason,
  groupDeleteTime,
  groupNameOf,
  isDeletingGroup,
  isExpressEnvironment,
  isPrivateRegistry,
  madeByAzine,
  managedEnvironment,
  nameRules,
  proposedAddressRange,
  readRegistryById,
  regionOptions,
  registry,
  registryIdParts,
  registryName,
  registryZoneName,
  resourceGroup,
  stagedFor,
  stagingRegistryId,
  networkApiVersion,
  projectVnetId,
  sameId,
  virtualNetwork,
  vnetIdFor,
  vnetOfSubnet,
  zoneClash,
} from "@azine/engine";
import { z } from "zod";

import { listAllChoices } from "./choices.ts";
import { armDeps } from "./deps.ts";
import { lastUsed } from "./machine-state.ts";
import { visibleSubscriptions } from "./login/project.ts";
import { Dim } from "./tui/look.tsx";
import { environmentIdOf, environmentIdParts, plural, previewGroup, nameOf } from "@azine/engine";
import { AnswerLine } from "./tui/questions.tsx";
import { sources, someContainerApp, someFunctionApp, regionNames } from "./deploy-screens.tsx";

import type { Invocation } from "./cli.ts";
import type { NameCheck, NamePrompt, PickRow, Prompt, Question, Settled } from "./tui/questions.tsx";
import type { Tags, ZoneClash } from "@azine/engine";
import type { ReactNode } from "react";
import type { FirstDeployAnswers, NetworkAsked, FirstDeployStart } from "./deploy-screens.tsx";

// The first deploy's Azure questions: the account,
// subscription, resource group, Environment, region, registry, private
// registry, VNet and its range. Each is a Question; askFirstDeploy
// (deploy-screens.tsx) holds their order among the App and build questions.

/**
 * Who made a resource, from the tags azine writes: null when azine didn't
 * make it. A shared resource carries its Project alone, so the App named is one of that Project's App resources
 * in sight (`apps`, its Container Apps), else "another Project".
 */
function madeFor(tags: Tags | null | undefined, apps: { id: string; tags?: Tags | null | undefined }[] = []): string | null {
  const project = madeByAzine(tags ?? {});

  return project === null ? null : (appAmong(project, apps) ?? "another Project");
}

const ownerTag = (app: string | null) => (app === null ? "not made by azine" : `azine, for ${app}`);
const keptAs = (app: string | null) => (app === null ? "borrowed" : `shared with ${app}`);

/** `xxxx…xxxx`: enough of a subscription ID to tell two apart. */
const shortId = (id: string) => `${id.slice(0, 4)}…${id.slice(-4)}`;

export const fromFlag = (flag: string) => `from --${flag}`;

/** A name's problem against Azure's rules for this kind, or null; messages as the prompt shows them. */
function ruleProblem(choice: "resource-group" | "environment" | "registry", name: string): string | null {
  const rules = nameRules[choice];

  if (choice === "registry" && !/^[a-z0-9]+$/.test(name)) return "lowercase letters and digits only";

  if (name.length < rules.minLength) return `at least ${rules.minLength} characters`;

  if (name.length > rules.maxLength) return `up to ${rules.maxLength} characters`;

  if (choice === "resource-group" && !/^[-\w.()]+$/.test(name)) return "letters, digits and - _ . ( ) only";

  if (choice === "resource-group" && name.endsWith(".")) return "can't end with a period";

  if (!new RegExp(rules.pattern).test(name)) return rules.description;

  return null;
}

const exists = "already exists here: pick it from the list instead";

/** `existing groups: a, b, c, d, e, and 5 more`, the names to match the house style to. */
function existingHint(label: string, names: string[]): string | undefined {
  if (names.length === 0) return undefined;

  const shown = names.slice(0, 5).join(", ");

  return `${label}: ${shown}${names.length > 5 ? `, and ${names.length - 5} more` : ""}`;
}

/** The new registry's name prompt, with no registries in the subscription to list: a registry in another subscription is pasted there by its ID. */
const pasteIdHint = "a registry in another subscription: paste its resource ID";

const availability = z.object({ nameAvailable: z.boolean(), message: z.string().nullish() });

/** How long the registry name check waits for Azure before letting the name through; the call goes on, and a later answer still counts. */
const nameCheckDeadlineMs = 5_000;

const cantCheck: NameCheck = { ok: true, message: "can't check from here whether the name is free; Azure will say", unanswered: true };

/** Whether a registry name is free across all of Azure, by the registry name-availability check. */
async function registryNameFree(arm: ArmClient, subscription: string, name: string): Promise<NameCheck> {
  const checked = arm
    .post(`/subscriptions/${subscription}/providers/Microsoft.ContainerRegistry/checkNameAvailability`, apiVersions.registry, { name, type: "Microsoft.ContainerRegistry/registries" }, availability)
    .then((answer): NameCheck => (answer.nameAvailable ? { ok: true, message: `✓ available · ${name}.azurecr.io` } : { ok: false, message: "✗ taken: registry names are unique across all of Azure" }))
    .catch(() => cantCheck);

  const { promise: deadline, resolve } = Promise.withResolvers<NameCheck>();
  const timer = setTimeout(() => resolve({ ...cantCheck, later: checked }), nameCheckDeadlineMs);
  const result = await Promise.race([checked, deadline]);

  clearTimeout(timer);

  return result;
}

export function accountQuestion(invocation: Invocation, start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "account",
    reading: "Asking each login which subscriptions it sees…",
    async ask(answers) {
      if (start.logins.length < 2) return { auto: { answers, line: null } };

      const seen = await Promise.all(start.logins.map((login) => visibleSubscriptions(invocation, login).then((ids) => ids.length, () => null)));
      const ordered = start.logins.map((login, index) => ({ login, seen: seen[index] ?? null })).toSorted((a, b) => Number(b.login.id === start.inUse) - Number(a.login.id === start.inUse));

      const rows = ordered.map(({ login, seen: count }): PickRow<FirstDeployAnswers> => ({
        key: login.id,
        label: login.account,
        detail: `${sources[login.source]} · ${count === null ? "can't list its subscriptions" : `sees ${plural(count, "subscription")}`}`,
        tag: login.id === start.inUse ? "in use" : undefined,
        tagHue: "green",
        choose: () => ({
          answers: { ...answers, login, arm: new ArmClient(armDeps(invocation, login.credential), invocation.cloud) },
          line: <AnswerLine label="Account" value={login.account} note={`${sources[login.source]} · remembered for this Project`} />,
        }),
      }));

      return { pick: { title: "Which login should this Project use?", subtitle: `${start.logins.length} logins on this machine · what you see next depends on it`, rows } };
    },
  };
}

export function subscriptionQuestion(invocation: Invocation, start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "subscription",
    reading: "Reading the subscriptions this login sees…",
    async ask(answers) {
      const given = start.choices.subscription;
      const listed = await listAllChoices(answers.arm, "subscription", { lastUsed: (await lastUsed(invocation.io.configFolder, answers.login.account)).subscription });

      const settle = (id: string, name: string, note: string): Settled<FirstDeployAnswers> => ({
        answers: { ...answers, choices: { ...answers.choices, subscription: id }, subscriptionName: name },
        line: <AnswerLine label="Subscription" value={name} note={note} />,
      });

      if (given !== undefined) {
        const found = listed.find((entry) => entry.id.toLowerCase() === given.toLowerCase());

        return { auto: settle(given, found?.name ?? given, fromFlag("subscription")) };
      }

      const [only] = listed;

      if (only === undefined) {
        throw new AzineError("SUBSCRIPTION_NOT_ACCESSIBLE", `${answers.login.account} can't see any subscription`, {
          hint: "ask for a role on a subscription, or run azine login to pick another login, then azine deploy again; a role given in the last few minutes may not show yet",
        });
      }

      if (listed.length === 1) return { auto: settle(only.id, only.name, "the only one this login can see") };

      const last = (await lastUsed(invocation.io.configFolder, answers.login.account)).subscription;

      const rows = listed.map((entry): PickRow<FirstDeployAnswers> => ({
        key: entry.id,
        label: entry.name,
        detail: shortId(entry.id),
        tag: entry.id === last ? "last used" : undefined,
        tagHue: "green",
        choose: () => settle(entry.id, entry.name, shortId(entry.id)),
      }));

      return { pick: { title: "Subscription", subtitle: `${listed.length} visible to ${answers.login.account}`, rows } };
    },
  };
}

export function groupQuestion(start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "resource-group",
    reading: "Reading the resource groups…",
    async ask(answers) {
      const subscription = answers.choices.subscription ?? "";

      const [groups, names, canCreate] = await Promise.all([
        answers.arm.list(`/subscriptions/${subscription}/resourcegroups`, apiVersions.resourceGroup, resourceGroup),
        regionNames(answers.arm, subscription).catch(() => new Map<string, string>()),
        canCreateResourceGroups(answers.arm, subscription),
      ]);

      // `<group>-preview` beside `<group>` is the Previews' group (`previewGroup`), as a platform team hands the two out: never offered for production (left out, not greyed out).
      const previewGroups = new Set(groups.map((group) => previewGroup({ subscription, resourceGroup: group.name }).name.toLowerCase()));
      const sorted = groups.toSorted((a, b) => a.name.localeCompare(b.name, "en"));
      const offered = sorted.filter((group) => !previewGroups.has(group.name.toLowerCase()));

      const settle = (name: string, existing: boolean, note: string, maker: string | null = null): Settled<FirstDeployAnswers> => ({
        answers: {
          ...answers,
          choices: { ...answers.choices, "resource-group": name },
          groupExists: existing,
          regionNames: names,
          sharedWith: maker === null ? answers.sharedWith : { ...answers.sharedWith, "resource-group": maker },
        },
        line: <AnswerLine label="Resource group" value={name} note={note} />,
      });

      const given = start.choices["resource-group"];

      if (given !== undefined) {
        const existing = sorted.some((group) => group.name.toLowerCase() === given.toLowerCase());

        return { auto: settle(given, existing, `${existing ? "existing" : "new"} · ${fromFlag("resource-group")}`) };
      }

      const prompt: NamePrompt<FirstDeployAnswers> = {
        title: "Name for the new resource group",
        subtitle: `in ${answers.subscriptionName ?? subscription}`,
        hint: existingHint("existing groups", sorted.map((group) => group.name)),
        check: (name) => {
          const problem = ruleProblem("resource-group", name) ?? (sorted.some((group) => group.name.toLowerCase() === name.toLowerCase()) ? exists : null);

          return Promise.resolve(problem === null ? { ok: true, message: "✓ free in this subscription" } : { ok: false, message: problem });
        },
        answer: (name) => settle(name, false, "new"),
      };

      // A login with a role on some groups only (Owner on one, as a platform team hands it out) is offered those: a new one would be refused.
      if (!canCreate && offered.length === 0) throw cantMakeGroups(subscription, "has a role on no resource group");

      if (offered.length === 0) return { name: prompt };

      const [onlyGroup] = offered;

      // Nothing to choose: its one group, with no new one to make, is settled as the only subscription is.
      if (!canCreate && offered.length === 1 && onlyGroup !== undefined) {
        return { auto: settle(onlyGroup.name, true, `existing · ${keptAs(madeFor(onlyGroup.tags))} · the only one this login can use`, madeFor(onlyGroup.tags)) };
      }

      const rows: PickRow<FirstDeployAnswers>[] = [
        ...(canCreate ? [{ key: "+new", label: "+ New resource group", choose: () => ({ name: prompt }) }] : []),
        ...offered.map((group): PickRow<FirstDeployAnswers> => {
          const detail = names.get(group.location) ?? group.location;

          // Azure refuses every write into it until it is gone: the Plan would refuse it too (RESOURCE_GROUP_DELETING).
          if (isDeletingGroup(group)) {
            return {
              key: group.id,
              label: group.name,
              detail,
              refused: "being deleted",
              aside: (
                <Dim>
                  {[`${group.name} is being deleted: Azure takes nothing new`, `into it until it is gone (${groupDeleteTime}).`, `Pick another resource group${canCreate ? " or a new one" : ""}.`].join("\n      ")}
                </Dim>
              ),
            };
          }

          return { key: group.id, label: group.name, detail, choose: () => settle(group.name, true, `existing · ${keptAs(madeFor(group.tags))}`, madeFor(group.tags)) };
        }),
      ];

      const subtitle = canCreate ? `in ${answers.subscriptionName ?? subscription}` : `in ${answers.subscriptionName ?? subscription} · this login can't make new ones`;

      return { pick: { title: "Resource group", subtitle, rows } };
    },
  };
}

const access = { public: "reachable from the internet", private: "only inside its virtual network" } as const;

export function environmentQuestion(start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "environment",
    reading: "Reading the group's Container Apps Environments…",
    async ask(answers) {
      const subscription = answers.choices.subscription ?? "";
      const group = answers.choices["resource-group"] ?? "";
      const scope = `/subscriptions/${subscription}/resourceGroups/${group}`;

      const [environments, apps] =
        answers.groupExists === true
          ? await Promise.all([
              answers.arm.list(`${scope}/providers/Microsoft.App/managedEnvironments`, apiVersions.environment, managedEnvironment),
              answers.arm.list(`/subscriptions/${subscription}/providers/Microsoft.App/containerApps`, apiVersions.containerApp, containerApp),
            ])
          : [[], []];

      const sorted = environments.toSorted((a, b) => a.name.localeCompare(b.name, "en"));
      const regionOf = (name: string) => answers.regionNames.get(name) ?? name;
      // A Functions-only VNet Project's first Container App: a new Environment goes into its VNet, an existing one is picked as it is.
      const functionsVnet = await linkedFunctionsVnet(start, answers, scope);

      const outside = (entry: z.infer<typeof managedEnvironment>) => {
        const subnet = entry.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;

        if (functionsVnet === null || (subnet !== null && sameId(vnetOfSubnet(subnet), functionsVnet.id))) return "";

        return `  · not in ${functionsVnet.name}: ${(start.functionApps ?? []).join(", ")} can't reach it privately`;
      };

      const settle = (name: string, note: string, sharedWith: string | null, existing?: z.infer<typeof managedEnvironment>): Settled<FirstDeployAnswers> => {
        const next: FirstDeployAnswers = { ...answers, choices: { ...answers.choices, environment: name }, sharedWith: { ...answers.sharedWith }, apps };

        if (sharedWith !== null) next.sharedWith.environment = sharedWith;

        if (existing === undefined) delete next.environmentVnet;
        else next.environmentVnet = inVnet(existing);

        return { answers: next, line: <AnswerLine label="Environment" value={name} note={note} /> };
      };

      const given = start.choices.environment;
      const found = given === undefined ? undefined : sorted.find((entry) => entry.name.toLowerCase() === given.toLowerCase());

      if (given !== undefined) return { auto: settle(given, `${found === undefined ? "new" : "existing"} · ${fromFlag("environment")}`, madeFor(found?.tags, apps), found) };

      const prompt: NamePrompt<FirstDeployAnswers> = {
        title: "Name for the new Container Apps Environment",
        subtitle: `public · in ${group}`,
        rule: nameRules.environment.description,
        lowercase: true,
        hint: existingHint("existing Environments", sorted.map((entry) => entry.name)),
        check: (name) => {
          const problem = ruleProblem("environment", name) ?? (sorted.some((entry) => entry.name === name) ? exists : null);

          return Promise.resolve(problem === null ? { ok: true, message: `✓ free · Log Analytics will be ${name}-logs` } : { ok: false, message: problem });
        },
        answer: (name) => settle(name, `new · public · Log Analytics ${name}-logs`, null),
      };

      if (sorted.length === 0) return { name: prompt };

      const appCount = (id: string) => apps.filter((app) => (app.properties?.environmentId ?? app.properties?.managedEnvironmentId ?? "").toLowerCase() === id.toLowerCase()).length;

      const rows: PickRow<FirstDeployAnswers>[] = [
        { key: "+new", label: functionsVnet === null ? "+ New Environment" : `+ New Environment in ${functionsVnet.name}`, choose: () => ({ name: prompt }) },
        ...sorted.map((entry): PickRow<FirstDeployAnswers> => {
          const kind = entry.properties?.vnetConfiguration?.internal === true ? "private" : "public";
          const maker = madeFor(entry.tags, apps);

          if (isExpressEnvironment(entry)) {
            return {
              key: entry.id,
              label: entry.name,
              detail: `${regionOf(entry.location)} · Express`,
              refused: "not supported",
              aside: <Dim>{`${expressReason.charAt(0).toUpperCase()}${expressReason.slice(1)}`}</Dim>,
            };
          }

          return {
            key: entry.id,
            label: entry.name,
            detail: `${regionOf(entry.location)} · ${kind} · ${plural(appCount(entry.id), "app")}`,
            tag: ownerTag(maker),
            aside: (
              <>
                <Dim>{`${kind}: ${access[kind]}`}</Dim>
                {kind === "private" ? <Dim>{"  · azine can't check the URL from here"}</Dim> : ""}
                {outside(entry) === "" ? "" : <Dim>{outside(entry)}</Dim>}
              </>
            ),
            choose: () => settle(entry.name, `existing · ${kind} · ${keptAs(maker)}`, maker, entry),
          };
        }),
      ];

      return { pick: { title: "Container Apps Environment", subtitle: `in ${group}`, rows } };
    },
  };
}

/** The VNet a linked Functions-only Project got (`vnet-<hash8>`), or null when it has none. */
async function linkedFunctionsVnet(start: FirstDeployStart, answers: FirstDeployAnswers, scope: string): Promise<{ id: string; name: string } | null> {
  if (start.linkedNetwork !== "vnet" || start.projectId === undefined || answers.groupExists !== true) return null;

  const found = await answers.arm.get(await projectVnetId(scope, start.projectId), networkApiVersion, virtualNetwork);

  return found === null ? null : { id: found.id, name: found.name };
}

/** Whether an Environment is in a VNet: its infrastructure subnet. */
function inVnet(environment: z.infer<typeof managedEnvironment>): boolean {
  return (environment.properties?.vnetConfiguration?.infrastructureSubnetId ?? null) !== null;
}

/** The region of the existing Environment picked, or null for a new one. */
async function environmentRegion(answers: FirstDeployAnswers): Promise<string | null> {
  if (answers.choices.environment === undefined || (answers.groupExists !== true && environmentIdParts(answers.choices.environment) === null)) return null;

  const id = environmentIdOf(answers.choices.subscription ?? "", answers.choices["resource-group"] ?? "", answers.choices.environment);

  return (await answers.arm.get(id, apiVersions.environment, managedEnvironment))?.location.toLowerCase().replaceAll(" ", "") ?? null;
}

export function regionQuestion(invocation: Invocation, start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "region",
    // A Function App goes where Flex Consumption and Container Apps both run: its env holder's Environment, or a Container App added later, shares its region.
    readingFor: (answers) => (someFunctionApp(start, answers) ? "Reading where Azure Functions runs…" : "Reading where Container Apps runs…"),
    async ask(answers) {
      const subscription = answers.choices.subscription ?? "";
      const withFunctions = someFunctionApp(start, answers);
      const regionOf = (name: string) => answers.regionNames.get(name) ?? name;
      const line = (name: string, note?: string) => <AnswerLine label="Region" value={regionOf(name)} note={note} />;

      // An existing Environment, else an existing group, decides the region.
      const fixed = await environmentRegion(answers);

      if (fixed !== null) return { auto: { answers, line: line(fixed, `from ${answers.choices.environment ?? ""}`) } };

      if (answers.groupExists === true) {
        const group = await answers.arm.get(`/subscriptions/${subscription}/resourceGroups/${answers.choices["resource-group"] ?? ""}`, apiVersions.resourceGroup, resourceGroup);

        if (group !== null) return { auto: { answers, line: line(group.location.toLowerCase().replaceAll(" ", ""), `from ${group.name}`) } };
      }

      // --region stays the flag's answer: the Plan reports it as one.
      if (start.regionFlag !== undefined) return { auto: { answers, line: line(start.regionFlag, fromFlag("region")) } };

      const { regions, restricted } = await regionOptions(answers.arm, subscription, withFunctions);
      const last = (await lastUsed(invocation.io.configFolder, answers.login.account)).region;
      const near = start.timeZone.region;
      const top = [last, near].filter((name, index, all): name is string => name !== undefined && all.indexOf(name) === index && regions.some((region) => region.name === name));
      const ordered = [...top.flatMap((name) => regions.filter((region) => region.name === name)), ...regions.filter((region) => !top.includes(region.name))];
      const nearTag = `nearest to your time zone (${start.timeZone.name})`;
      const tagOf = (name: string) => [...(name === last ? ["last used"] : []), ...(name === near ? [nearTag] : [])].join(" · ");

      const rows = ordered.map((region): PickRow<FirstDeployAnswers> => {
        const tag = tagOf(region.name);

        return {
          key: region.name,
          label: region.displayName,
          detail: region.name,
          tag: tag === "" ? undefined : tag,
          tagHue: "green",
          choose: () => ({ answers: { ...answers, region: region.name }, line: <AnswerLine label="Region" value={region.displayName} /> }),
        };
      });

      const services = withFunctions ? "Azure Functions (Flex Consumption) and Container Apps" : "Container Apps";
      const count = restricted ? `${plural(regions.length, "region")} allowed by your subscription's policy that run ${services}` : `${plural(regions.length, "region")} where ${services} ${withFunctions ? "run" : "runs"}`;

      return { pick: { title: "Region", subtitle: count, rows } };
    },
  };
}

/** Whether a registry may refuse this machine: public access off, or a firewall whose default is Deny. */
function mayBeUnreachable(entry: z.infer<typeof registry>): boolean {
  return entry.properties?.publicNetworkAccess?.toLowerCase() === "disabled" || entry.properties?.networkRuleSet?.defaultAction?.toLowerCase() === "deny";
}

const unreachable = "may not be reachable from here";

/**
 * The private registries this deploy's VNet would clash on, by ID: the
 * chosen Environment's VNet (an existing one's, or the one azine makes for
 * a new one) and the zone in its resource group. Empty when the
 * Environment has no VNet.
 */
async function registryClashes(answers: FirstDeployAnswers, privates: z.infer<typeof registry>[]): Promise<Map<string, ZoneClash>> {
  const subscription = answers.choices.subscription ?? "";
  const group = answers.choices["resource-group"] ?? "";
  const environmentName = answers.choices.environment;

  if (privates.length === 0 || environmentName === undefined) return new Map();

  const environmentId = environmentIdOf(subscription, group, environmentName);
  const environment = answers.groupExists === true || environmentIdParts(environmentName) !== null ? await answers.arm.get(environmentId, apiVersions.environment, managedEnvironment) : null;
  const subnet = environment?.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;
  const vnetId = environment === null ? vnetIdFor(environmentId) : subnet === null ? null : vnetOfSubnet(subnet);

  if (vnetId === null) return new Map();

  const found = await Promise.all(privates.map(async (entry) => [entry.id.toLowerCase(), await zoneClash(answers.arm, { vnetId, registry: { id: entry.id, name: entry.name } })] as const));

  return new Map(found.flatMap(([id, clash]) => (clash === null ? [] : [[id, clash] as const])));
}

export function registryQuestion(start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "registry",
    reading: "Reading the container registries…",
    async ask(answers) {
      const subscription = answers.choices.subscription ?? "";
      const group = answers.choices["resource-group"] ?? "";
      const found = await answers.arm.list(`/subscriptions/${subscription}/providers/Microsoft.ContainerRegistry/registries`, apiVersions.registry, registry);
      // A private registry's staging registry only passes images through to it, so it isn't one to pick: picking the private registry brings it along.
      const registries = found.filter((entry) => stagedFor(found, entry) === null).toSorted((a, b) => a.name.localeCompare(b.name, "en"));
      // A private registry azine feeds through its staging registry is reachable the way azine uses it, so it gets no warning.
      const fedByImport = (entry: z.infer<typeof registry>) => found.some((other) => other.id.toLowerCase() === stagingRegistryId(entry)) && isPrivateRegistry(entry);

      // An existing registry's privacy decides the network questions: a private one brings the VNet, a public one stays public.
      const settle = (name: string, note: string, sharedWith: string | null, existing: z.infer<typeof registry> | null): Settled<FirstDeployAnswers> => {
        const next: FirstDeployAnswers = { ...answers, choices: { ...answers.choices, registry: name }, sharedWith: { ...answers.sharedWith }, registryPrivate: existing !== null && isPrivateRegistry(existing) };

        if (sharedWith !== null) next.sharedWith.registry = sharedWith;

        return { answers: next, line: <AnswerLine label="Registry" value={name} note={note} /> };
      };

      const settleNew = (name: string, line: ReactNode): Settled<FirstDeployAnswers> => {
        const next: FirstDeployAnswers = { ...answers, choices: { ...answers.choices, registry: name } };

        delete next.registryPrivate;

        return { answers: next, line };
      };

      const reachNote = (entry: z.infer<typeof registry>): string[] => (mayBeUnreachable(entry) && !fedByImport(entry) ? [unreachable] : []);

      const describe = (entry: z.infer<typeof registry>) => {
        const maker = madeFor(entry.tags, answers.apps);

        return { maker, note: ["existing", `in ${groupNameOf(entry.id)}`, keptAs(maker), ...reachNote(entry)].join(" · ") };
      };

      const given = start.choices.registry;

      if (given !== undefined) {
        // By name, or by its full ID (one in another group): an ID stays the answer, as azine.json keeps it.
        const byId = registryIdParts(given) !== null;
        const listed = registries.find((entry) => (byId ? entry.id : entry.name).toLowerCase() === given.toLowerCase());
        // One in a group the login can't list is read where its ID says.
        const found = listed ?? (byId ? await answers.arm.get(given, apiVersions.registry, registry).catch(() => null) : null);
        const name = byId ? given : (found?.name ?? given);

        if (found === null && !byId) return { auto: settleNew(name, <AnswerLine label="Registry" value={name} note={`new · ${fromFlag("registry")}`} />) };

        const described = found === null ? { maker: null, note: "existing" } : describe(found);

        return { auto: settle(name, `${described.note} · ${fromFlag("registry")}`, described.maker, found) };
      }

      // What a new registry is, when known now: the Plan's row says the same. Unknown while the private registry question is still to come, which says it.
      const sku = start.privateRegistry ? "Premium · private" : asksPrivateRegistry(start, answers) ? null : "Basic";

      // A registry in another subscription is picked by its ID, pasted: only the deploy's subscription is listed.
      const byId = new Map<string, z.infer<typeof registry>>();

      const checkId = async (id: string, signal: AbortSignal): Promise<NameCheck> => {
        // The engine decides what the read means (a dashboard reads the same); the picker shows it.
        const read = await readRegistryById(answers.arm.withSignal(signal), id);

        if (read.found === null) return { ok: false, message: `✗ ${read.why}` };

        byId.set(id, read.found);

        return { ok: true, message: `✓ ${describe(read.found).note}` };
      };

      const settleId = (id: string): Settled<FirstDeployAnswers> => {
        const found = byId.get(id) ?? null;
        const described = found === null ? { maker: null, note: "existing" } : describe(found);

        return settle(id, `${described.note} · by ID`, described.maker, found);
      };

      const idPrompt: NamePrompt<FirstDeployAnswers> = {
        title: "Registry's resource ID",
        subtitle: "a registry in another subscription",
        rule: "paste it: /subscriptions/…/providers/Microsoft.ContainerRegistry/registries/<name>",
        enter: "use",
        check: checkId,
        answer: settleId,
      };

      const prompt: NamePrompt<FirstDeployAnswers> = {
        title: "Name for the new container registry",
        subtitle: sku === null ? `in ${group}` : `${sku} · in ${group}`,
        rule: "lowercase letters and digits, 5–50, unique across Azure",
        lowercase: true,
        hint: existingHint("existing registries", registries.map((entry) => entry.name)) ?? pasteIdHint,
        check: (name, signal) => {
          if (name.startsWith("/")) return checkId(name, signal);

          const problem = ruleProblem("registry", name) ?? (registries.some((entry) => entry.name.toLowerCase() === name) ? exists : null);

          return problem === null ? registryNameFree(answers.arm.withSignal(signal), subscription, name) : Promise.resolve({ ok: false, message: problem });
        },
        answer: (name) => (name.startsWith("/") ? settleId(name) : settleNew(name, <AnswerLine label="Registry" value={sku === null ? name : `${name} (${sku})`} note="new" />)),
      };

      if (registries.length === 0) return { name: prompt };

      const clashes = await registryClashes(answers, registries.filter(isPrivateRegistry));

      const environment = answers.choices.environment ?? "";

      const rows: PickRow<FirstDeployAnswers>[] = [
        { key: "+new", label: "+ New registry", ...(sku !== null && { detail: sku }), choose: () => ({ name: prompt }) },
        { key: "+id", label: "+ Registry by ID", detail: "in another subscription", choose: () => ({ name: idPrompt }) },
        ...registries.map((entry): PickRow<FirstDeployAnswers> => {
          const { maker, note } = describe(entry);
          const clash = clashes.get(entry.id.toLowerCase());
          const detail = `${entry.sku?.name ?? "?"} · ${isPrivateRegistry(entry) ? "private · " : ""}${groupNameOf(entry.id)}`;

          // Only a VNet reaches a private registry, and an existing Environment on Azure's default network can't join one.
          if (isPrivateRegistry(entry) && answers.environmentVnet === false) {
            return {
              key: entry.id,
              label: entry.name,
              detail,
              refused: `${environment} has no VNet`,
              aside: (
                <Dim>
                  {[
                    `${entry.name} is private: only a VNet reaches it, and ${environment}`,
                    "is on Azure's default network, which it can't leave.",
                    "Pick a public registry or a new one, or go back to pick",
                    "another Environment or a new one.",
                  ].join("\n      ")}
                </Dim>
              ),
            };
          }

          // Its record in this group's zone is another VNet's: a second endpoint would cut that VNet off, so it can't be picked.
          if (clash !== undefined) {
            const other = clash.vnet === undefined || clash.vnet === null ? "another VNet" : nameOf(clash.vnet);

            return {
              key: entry.id,
              label: entry.name,
              detail,
              refused: `reached from ${other} already`,
              // Short lines under the list, indented as the picker indents its aside: one long line would be cut at the terminal's width.
              aside: (
                <Dim>
                  {[
                    `${entry.name} can't be used from this Environment:`,
                    `${other}'s private endpoint holds its DNS record`,
                    `in ${registryZoneName} (${groupNameOf(clash.zone)}), one record per registry,`,
                    `so a second endpoint would cut ${other} off.`,
                    "Pick another registry or a new one, or go back to pick",
                    `${other}'s Environment or another resource group.`,
                  ].join("\n      ")}
                </Dim>
              ),
            };
          }

          return {
            key: entry.id,
            label: entry.name,
            detail,
            tag: ownerTag(maker),
            note: reachNote(entry)[0],
            choose: () => settle(entry.name, note, maker, entry),
          };
        }),
      ];

      return { pick: { title: "Container registry", subtitle: `in ${answers.subscriptionName ?? subscription}`, rows } };
    },
  };
}

/**
 * Whether "Use a private registry?" is asked: no flag answers it, and
 * neither the Environment (an existing one on Azure's default network) nor
 * the registry (an existing one, private or public) decides it.
 */
function asksPrivateRegistry(start: FirstDeployStart, answers: FirstDeployAnswers): boolean {
  return !start.privateRegistry && start.network.flag !== "default" && answers.environmentVnet !== false && answers.registryPrivate === undefined;
}

/** What a new registry is called on the network questions' lines; an existing one by its name. */
const registryLabel = (answers: FirstDeployAnswers) => registryName(answers.choices.registry ?? "") || "the registry";

/**
 * "Use a private registry?":
 * a plain yes or no, each answer marked with what it costs (`$` to `$$$`,
 * no amounts); starts on No. A flag answers it; an existing default-network Environment
 * or an existing registry replaces it with a line saying why, and an
 * existing private registry says the VNet comes with it.
 */
export function privateRegistryQuestion(start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "private-registry",
    reading: "Reading the network…",
    ask(answers) {
      const named = registryLabel(answers);
      const line = (value: "yes" | "no", note: string) => <AnswerLine label="Private registry" value={value} note={note} />;
      const settled = (network: NetworkAsked, shown: ReactNode): Prompt<FirstDeployAnswers> => ({ auto: { answers: { ...answers, network }, line: shown } });

      if (start.privateRegistry) return Promise.resolve(settled({ privateRegistry: true }, line("yes", fromFlag("private-registry"))));

      // A linked Project on Azure's default network, getting its first Container App: it keeps its network.
      if (start.linkedNetwork === "default") return Promise.resolve(settled({}, line("no", "the Project has no VNet, and only a VNet reaches one")));

      // --network default: the VNet question's line says so.
      if (start.network.flag === "default") return Promise.resolve(settled({}, null));

      if (answers.environmentVnet === false) return Promise.resolve(settled({}, line("no", `${answers.choices.environment ?? ""} has no VNet, and only a VNet reaches one`)));

      // An existing private registry brings the VNet: shown once, when azine makes it for a new Environment.
      if (answers.registryPrivate === true) {
        return Promise.resolve(settled({}, answers.environmentVnet === true || start.network.subnet ? null : <AnswerLine label="VNet" value="yes" note={`${named} is private: only a VNet reaches it`} />));
      }

      if (answers.registryPrivate === false) return Promise.resolve(settled({}, line("no", `${named} is public, and stays so`)));

      return Promise.resolve({
        choose: {
          title: "Use a private registry?",
          options: [
            { key: "no", label: "No", cost: "$", detail: "a Basic registry, reachable from the internet", answer: () => ({ answers: { ...answers, network: { privateRegistry: false } }, line: line("no", `${named} is Basic, reachable from the internet`) }) },
            {
              key: "yes",
              label: "Yes",
              cost: "$$$",
              detail: "a Premium registry, reached only from the Environment's VNet",
              answer: () => ({ answers: { ...answers, network: { privateRegistry: true } }, line: line("yes", `${named} is Premium, reached only from the Environment's VNet`) }),
            },
          ],
        },
      });
    },
  };
}

/**
 * "Put the Environment in a VNet anyway?", after No to the private
 * registry only: a plain yes or no, Yes marked `$$`; starts on No. Skipped for
 * an existing Environment and when the registry brings the VNet; a flag
 * answers it.
 */
export function vnetQuestion(start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "vnet",
    reading: "Reading the network…",
    ask(answers) {
      const line = (value: "yes" | "no", note: string) => <AnswerLine label="VNet" value={value} note={note} />;
      const settled = (vnet: boolean | undefined, shown: ReactNode): Prompt<FirstDeployAnswers> => ({ auto: { answers: { ...answers, network: { ...answers.network, ...(vnet !== undefined && { vnet }) } }, line: shown } });

      if (answers.environmentVnet !== undefined || answers.network?.privateRegistry === true || answers.registryPrivate === true) return Promise.resolve(settled(undefined, null));

      if (start.network.subnet) return Promise.resolve(settled(true, line("yes", "the subnet from --subnet, in a VNet someone else made")));

      if (start.network.flag !== undefined) return Promise.resolve(settled(start.network.flag === "vnet", line(start.network.flag === "vnet" ? "yes" : "no", `${fromFlag("network")} ${start.network.flag}`)));

      // Function Apps alone: the Project's network question. No `$` on Yes: a VNet and its subnets are free, and the storage stays public.
      if (!someContainerApp(start, answers)) {
        return Promise.resolve({
          choose: {
            title: "Put the Project in a VNet?",
            subtitle: "can't be changed later",
            options: [
              { key: "no", label: "No", detail: "Azure's default network", answer: () => ({ answers: { ...answers, network: { ...answers.network, vnet: false } }, line: line("no", "Azure's default network") }) },
              { key: "yes", label: "Yes", detail: "a VNet of its own; Function Apps reach it through their own subnet", answer: () => ({ answers: { ...answers, network: { ...answers.network, vnet: true } }, line: line("yes", "a VNet of its own") }) },
            ],
          },
        });
      }

      return Promise.resolve({
        choose: {
          title: "Put the Environment in a VNet anyway?",
          options: [
            { key: "no", label: "No", detail: "Azure's default network", answer: () => ({ answers: { ...answers, network: { ...answers.network, vnet: false } }, line: line("no", "Azure's default network") }) },
            { key: "yes", label: "Yes", cost: "$$", detail: "a VNet of its own", answer: () => ({ answers: { ...answers, network: { ...answers.network, vnet: true } }, line: line("yes", "a VNet of its own") }) },
          ],
        },
      });
    },
  };
}

/** Whether azine makes a VNet for this deploy: a new Environment in a VNet, not in a subnet someone else made. */
function makesVnet(start: FirstDeployStart, answers: FirstDeployAnswers): boolean {
  if (answers.environmentVnet !== undefined || start.network.subnet) return false;

  return start.privateRegistry || start.network.flag === "vnet" || answers.registryPrivate === true || answers.network?.privateRegistry === true || answers.network?.vnet === true;
}

/**
 * "Address range", when azine makes the VNet: the
 * range azine picked, from the same allocation as the Plan, in the field;
 * Enter keeps it, a typed key replaces it, and a typed range goes through
 * `--address-range`'s checks (a refusal stays on the question; an overlap
 * is the Plan's warning). Says when the login couldn't see VNets outside
 * the group, and the Plan then doesn't. `--address-range` answers it.
 */
export function rangeQuestion(start: FirstDeployStart): Question<FirstDeployAnswers> {
  return {
    id: "address-range",
    reading: "Reading the VNets this login can see…",
    async ask(answers) {
      const line = (range: string, note: string) => <AnswerLine label="Address range" value={range} note={note} />;
      const settled = (range: string | undefined, shown: ReactNode): Settled<FirstDeployAnswers> => ({ answers: { ...answers, network: { ...answers.network, ...(range !== undefined && { addressRange: range, rangeAsked: true }) } }, line: shown });

      if (!makesVnet(start, answers)) return { auto: settled(undefined, null) };

      if (start.network.addressRange !== undefined) return { auto: settled(undefined, line(start.network.addressRange, fromFlag("address-range"))) };

      const subscription = answers.choices.subscription ?? "";
      const group = answers.choices["resource-group"] ?? "";
      const groupId = `/subscriptions/${subscription}/resourceGroups/${group}`;
      const environmentId = environmentIdOf(subscription, group, answers.choices.environment ?? "");
      // Function Apps alone: the Project's `vnet-<hash8>`, named once the Project has an ID.
      const functionsVnet = !someContainerApp(start, answers) ? (start.projectId === undefined ? null : await projectVnetId(groupId, start.projectId)) : undefined;
      const vnet = functionsVnet === undefined ? nameOf(vnetIdFor(environmentId)) : functionsVnet === null ? null : nameOf(functionsVnet);
      const proposed = await proposedAddressRange(answers.arm, { subscription, resourceGroup: { name: group, id: groupId, exists: answers.groupExists === true }, environmentId, takenRanges: start.network.takenRanges, ...(functionsVnet !== undefined && { vnetId: functionsVnet }) });

      // A VNet a deploy cut short left behind keeps its range.
      if (proposed.made) return { auto: settled(undefined, line(proposed.range, `${vnet ?? "the Project's VNet"}'s, made by an earlier deploy`)) };

      return {
        name: {
          title: "Address range",
          subtitle: functionsVnet === undefined ? `for ${vnet ?? ""}: the Environment's subnet and its private endpoints` : `for ${vnet ?? "the Project's VNet"}: the Function Apps' subnet`,
          initial: proposed.range,
          replaceOnType: true,
          enter: "use",
          ...(proposed.unseen && { hint: `couldn't see VNets outside ${group}: this range avoids only the VNets this login can read` }),
          check: (range) => {
            const checked = checkAddressRange(range, { networks: [], declared: [] });

            if (checked.kind === "invalid") return Promise.resolve({ ok: false, message: checked.problem });

            if (range === proposed.range) return Promise.resolve({ ok: true, message: "✓ picked by azine, clear of every VNet this login can see" });

            return Promise.resolve({ ok: true, message: checked.kind === "range" ? `✓ Environment subnet ${checked.subnets.environment} · endpoints ${checked.subnets.endpoint}` : "✓" });
          },
          answer: (range) => settled(range, line(range, range === proposed.range ? "picked by azine" : "typed")),
        },
      };
    },
  };
}
