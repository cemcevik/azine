import { z } from "zod";

import { appSorts, isJob } from "./app-object.ts";
import { appSettingNames, appSettingsProblem, presentFields } from "./app-settings.ts";
import { envScopes, heldScopes } from "./env-holder.ts";
import { AzineError, issuesText } from "./errors.ts";
import { linkMarkOf, refuseNewerFormat, versionMark, withFormatKey } from "./format-newer.ts";
import { newestOf, releaseFormats, upgradedToNewest } from "./formats.ts";
import { parseJson } from "./http/send.ts";
import { notJson } from "./json-text.ts";
import { fromSourceProblem } from "./image-sources.ts";
import { jobSettingNames, jobSettingsProblem } from "./job-settings.ts";
import { checkSchedule, jobTriggers } from "./job-spec.ts";
import { accessValues, previewAccessValues, previewRegistrationModes, signInModes } from "./login-plan.ts";
import { idSources } from "./names.ts";
import { failedReason } from "./plan.ts";
import { isAzineTag } from "./project-tags.ts";
import { apiVersions } from "./api-versions.ts";
import { nameOf } from "./arm/resources.ts";
import { appIdentityChoice, ciIdentityChoice, envHolderChoice, functionAppChoices, previewGroupChoice, previewIdentityChoice, vnetChoice, workspaceChoice } from "./resource-names.ts";
import { namingConventionsSchema, withConventions } from "./naming-conventions.ts";
import { addressPath } from "./planned-addresses.ts";
import { perStage } from "./per-stage.ts";
import { settledId } from "./settled-names.ts";
import { previewGroupNamed, productionStage } from "./stage.ts";
import { defaultTarget, targetNames, targetOf } from "./target.ts";

import type { AppSettings } from "./app-settings.ts";
import type { Formats } from "./formats.ts";
import type { TelemetrySink } from "./telemetry.ts";
import type { JobSettings } from "./job-settings.ts";
import type { ArmClient } from "./arm/client.ts";
import type { PlanItem, ResourceKind } from "./plan.ts";
import type { NamingConventions } from "./naming-conventions.ts";
import type { NameChoice, Naming } from "./resource-names.ts";
import type { PreviewGroup, Stage } from "./stage.ts";
import type { Json } from "./http/send.ts";

// azine.json, the Link: `apps` is a list and `stages` a map.
//
// The engine reads and writes it as text; where the text is kept is the
// caller's (the engine reads no files). The Link keeps what this azine doesn't
// know: every object level is loose, so a key the schema doesn't name is read
// into the Link and written back from it, by a writer without the file's text
// too. The previous text, when the writer has it, gives the key order, so a
// write changes only the lines it means to.

// Each name the Link puts into an ARM path holds only the characters Azure
// allows for its kind, so a hand-edited value (`..`, `\`, `%2e`) can't reach
// another path: the URL parser reads `\` as `/` and resolves `..`.
const { uuid: uuidPattern, group: groupPattern, registryName: registryNamePattern, subnetId: subnetIdPattern } = idSources;
const environmentPattern = "[A-Za-z0-9-]{1,60}";

const named = (pattern: string, what: string) => z.string().regex(new RegExp(`^${pattern}$`, "iu"), what);

/** An App's name, and its Container App's: the characters Azure allows a Container App's name. */
const containerAppPattern = "[A-Za-z0-9-]{1,32}";
const containerAppName = named(containerAppPattern, "must be a Container App name: letters, digits and hyphens");

// The names of resources azine makes keep to Azure's rules for their kind (Learn, "Naming rules and restrictions for Azure resources", read 2026-12-27).

/** A managed identity's name. */
const identityName = named("[A-Za-z0-9][A-Za-z0-9_-]{2,127}", "must be a managed identity's name: 3–128 letters, digits, hyphens and underscores");

/** The tags a person sets on everything azine makes, by name. */
const tags = z.record(z.string(), perStage(z.string())).superRefine((given, context) => {
  for (const name of Object.keys(given)) {
    if (name.trim() === "") context.addIssue({ code: "custom", message: "holds a tag without a name" });

    if (isAzineTag(name)) context.addIssue({ code: "custom", path: [name], message: "is a tag azine sets itself; take it out" });
  }
});

/** The Link's names for the stage's choices that can be picked as existing. */
export const existingChoices = ["resourceGroup", "environment", "registry"] as const;

/**
 * The format mark: any well-formed one, as the reader refuses a newer one
 * and upgrades an older one first, and the
 * writer writes the newest; the JSON Schema names the newest alone.
 */

export const linkSchema = z.looseObject({
  formatVersion: versionMark,
  /** azine.json doesn't say where the Project is deployed: its Azure details are in the local file, or nowhere for a copy (link-files.ts). */
  template: z.literal(true).optional().describe("`true`: this repository doesn't say where it is deployed. `azine.local.json`, which git ignores, holds the Azure details. `azine template` writes this."),
  /** Any value is read, as it only words a hint (`recordedAzineIn`): one azine can't use stops no command. */
  azineVersion: z.unknown().optional().describe("The version of azine that made this file, for example `0.1.4`. azine writes this once, with a new file, and never changes it. You can change it. A deploy with a different version tells you that the two differ. If a build fails, the hint gives the command for this version. azine never changes to it by itself."),
  projectId: named(uuidPattern, "must be a UUID").describe("The Project's ID. The first deploy makes it. It connects this file to the Project's resources in Azure."),
  name: z.string().describe("The Project's name. azine names the Project's resources after it. Do not change it after the first deploy."),
  /** The Project was first deployed before format 2: its resources, a new App's too, are named as azine named them then. */
  namingScheme: z.literal(1).optional().describe("`1`: an azine before 0.1.4 made this Project, and azine goes on naming its resources as it did then. azine writes this. Do not change it."),
  tags: tags.optional().describe("Tags for the resources that azine makes for the Project. Each value holds for production and Previews, or is an object with a value for `production`, for `preview` or for both."),
  names: namingConventionsSchema.optional().describe("The naming convention of each kind of resource, for example `net-{name}`. Each holds for production and Previews, or is an object with a convention for `production`, for `preview` or for both. The first deploy writes all of them, those of `azine defaults` and azine's own. A kind that is not here has azine's own convention. Do not change them after the first deploy."),
  // Empty once `destroy --app` removed the last App: the Project and its stage stay for its next App.
  apps: z
    .array(
      z.looseObject({
        name: containerAppName.describe("The App's name in the Project, as `--app` takes it."),
        path: z.string().describe("The App's folder, relative to the Project's root."),
        // A job's fields, in the order they extend the App's key order (name, path, from, kind, schedule, trigger, command, target…).
        /**
         * The web App whose image a job runs (`--from`): in place of `path` in the file, which holds one of the two.
         * Read, the entry gets its App's `path` (`withSourcePaths`), so its folder and env files are its App's; written, the path goes again (`linkText`).
         */
        from: named(containerAppPattern, "must be the name of an App in azine.json").optional().describe("For a Job: the web App whose image it runs, instead of a folder of its own."),
        /** What the App is: `web` serves requests, `job` runs to completion; absent reads as `web`. Anything else is APP_KIND_UNKNOWN (`appKindProblem`). */
        kind: z.enum(appSorts).optional().describe("`web` serves requests. `job` runs to the end and stops. If absent, `web`."),
        /** A job's cron, in UTC: checked as Azure takes it (SCHEDULE_INVALID), and exactly one of it and `trigger`. */
        schedule: z.string().optional().describe("A Job's cron schedule, in UTC. A Job has `schedule` or `trigger`, never both."),
        /** A job started by a trigger someone sets in the Azure portal, or by `azine job run`. */
        trigger: z.enum(jobTriggers).optional().describe("A Job that runs only when started: by `azine job run`, or by a trigger set in the Azure portal."),
        /** A job's command, sent as its container's `args`; absent, the image's own start command runs. */
        command: z.string().min(1).optional().describe("The command a Job runs. If absent, the image's own start command runs."),
        /** The Target the App runs on; absent reads as `container-apps`. */
        target: z.enum(targetNames).optional().describe("Where the App runs: `container-apps` (Azure Container Apps) or `functions` (Azure Functions). If absent, `container-apps`."),
        /** The framework detection named when the App was first deployed (`nextjs`, `express`, `dockerfile`, `railpack`…): its saved Route. */
        framework: named("[a-z0-9][a-z0-9-]{0,63}", "must be a framework's slug: lowercase letters, digits and hyphens").optional().describe("What azine detected the App as on its first deploy (`nextjs`, `express`, `dockerfile`, `railpack`…). Later deploys build the App the same way."),
        /** The command Railpack builds the App with in place of the one it works out (`--build-command`); only when set. */
        buildCommand: z.string().min(1).optional().describe("The command that builds the App, instead of the one azine finds (`--build-command`)."),
        /** The command Railpack starts the App with in place of the one it works out (`--start-command`); only when set. */
        startCommand: z.string().min(1).optional().describe("The command that starts the App, instead of the one azine finds (`--start-command`)."),
        /** The env files the App's first deploy uploaded, from the Project's root (`web/.env`, `.env`), in the order they combine; only when it uploaded some. */
        envFiles: z.array(z.string().min(1)).min(1).optional().describe("The env files that the App's first deploy uploaded, relative to the Project's root. A later file wins over an earlier one."),
        /** Each env key's scopes, never values: written by every command that uploads or changes env; absent, for a key or for the whole App, reads as Production only. */
        env: z.record(z.string(), z.array(z.enum(envScopes)).min(1)).optional().describe("The scopes of each env key, never its value. azine writes this when it uploads or changes env. A key that is not listed applies to production only."),
        /** The keys that stand for another App's address: which App, never an address, as each deploy works out its Stage's. */
        addresses: z
          .record(
            z.string(),
            z.looseObject({
              app: containerAppName.describe("The App whose address the key holds, by its name in the Project."),
              path: z.string().regex(addressPath, "must be a path from its first /, with no query or fragment").optional().describe("The path after the address, for example `/v1`."),
            }),
          )
          .optional()
          .describe("The env keys that hold the address of another App of the Project. Each deploy works out the address: in production, production's App. In a Preview, that Preview's own App. `azine env set <KEY> --address-of <app>` writes this."),
        containerApp: containerAppName.optional().describe("The name of the App's resource in Azure. The first deploy writes it."),
        // The names of the App's other resources, each only when it isn't the one its convention gives, by Learn's naming rules (above).
        identity: identityName.optional().describe("The name of the App's managed identity, if it does not follow the Project's naming convention."),
        functionPlan: named("[A-Za-z0-9-]{1,60}", "must be an App Service plan's name: up to 60 letters, digits and hyphens").optional().describe("The name of a Function App's plan, if it does not follow the Project's naming convention."),
        storageAccount: z.string().regex(/^[a-z0-9]{3,24}$/, "must be a storage account's name: 3–24 lowercase letters and digits").optional().describe("The name of a Function App's storage account, if it does not follow the Project's naming convention."),
        /** Who may visit the App: absent reads as `public`. */
        access: z.enum(accessValues).optional().describe("Who can open the App: `public` (anyone with its URL), `tenant` (anyone in your Microsoft Entra tenant) `people` (only the people added with `azine access add`) or `internal` (no public address: only the Project's other Apps on Container Apps reach it). If absent, `public`."),
        /** The client ID of a registration a `people` App brought as its own; absent when azine made it (found by its tags). */
        appRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("For an App set to `people`: the client ID of the app registration that you gave for its sign-in. Absent if azine made the registration."),
        /** The client ID of the registration azine made for a `people` App, as the Project's `madeAppRegistration`. */
        madeAppRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("For an App set to `people`: the client ID of the app registration that azine made for its sign-in."),
        /** The registration the Previews of a `people` App sign in with, theirs alone: made by azine, or brought. As `ci`'s for the Previews of the `tenant` Apps. */
        madePreviewRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("For an App whose Previews are set to `people`: the client ID of the app registration that azine made for them."),
        previewAppRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("For an App whose Previews are set to `people`: the client ID of an app registration that you gave for them."),
        /** The App this one moved to when a deploy changed its Target: kept running and not deployed again, until `destroy --app` drops it. */
        movedTo: containerAppName.optional().describe("The App that this App moved to when a deploy changed its Target. This App continues to run, but azine does not deploy it again. `azine destroy --app` removes it."),
        // The App's sizing, last in the key order: absent, a deploy keeps Azure's value; present, it sets it.
        // Their ranges and the CPU and memory pairs are checked after (`appSettingsProblem`). A job's own share `cpu` and `memory`.
        /** A Container App's replicas, at least and at most. */
        minReplicas: z.int().optional().describe("The minimum number of replicas of the Container App. If absent, a deploy keeps Azure's value."),
        maxReplicas: z.int().optional().describe("The maximum number of replicas of the Container App. If absent, a deploy keeps Azure's value."),
        /** A job's most seconds a run takes, its retries of a failed run, and the replicas each run starts; checked after (`jobSettingsProblem`). */
        timeout: z.int().optional().describe("The longest time a Job's run can take, in seconds. If absent, a deploy keeps Azure's value."),
        retries: z.int().optional().describe("How many times a Job tries a failed run again. If absent, a deploy keeps Azure's value."),
        parallelism: z.int().optional().describe("How many replicas each run of a Job starts. If absent, a deploy keeps Azure's value."),
        /** A Container App's or a job's CPU in cores and memory as `<n>Gi`, always together, as one of the Consumption pairs. */
        cpu: z.number().optional().describe("The CPU of a Container App or a Job, in cores. Set it together with `memory`, as one of Azure's Consumption pairs. If absent, a deploy keeps Azure's value."),
        memory: z.string().optional().describe("The memory of a Container App or a Job, as `<n>Gi`. Set it together with `cpu`. If absent, a deploy keeps Azure's value."),
        /** A Function App's most instances and each instance's memory in MB. */
        maxInstances: z.int().optional().describe("The maximum number of instances of a Function App. If absent, a deploy keeps Azure's value."),
        instanceMemory: z.int().optional().describe("The memory of each instance of a Function App, in MB. If absent, a deploy keeps Azure's value."),
      }),
    )
    .describe("The Project's Apps, each a web App or a Job. Empty after you destroy the last App. The Project and its resources stay for its next App."),
  /** What a Project that was a Template knows of Apps in Azure that `apps` doesn't list, as its local file held them: each App's Azure details go to its entry in `apps` once that is there (link-files.ts). */
  otherApps: z
    .array(z.looseObject({ name: containerAppName.describe("The App's name in the Project.") }))
    .optional()
    .describe("Apps that run in Azure and are not in `apps`, because their code is on a branch that is not merged yet: where each App runs, and how it signs people in. `azine template --undo` writes this. When an App's entry comes into `apps`, azine moves these details to it."),
  /** The client ID of a registration the Project brought for its `tenant` Apps; absent when azine made it (found by its tag). */
  appRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("For the Project's Apps set to `tenant`: the client ID of the app registration that you gave for their sign-in. Absent if azine made the registration."),
  /** The client ID of the registration azine made for the Project's `tenant` Apps: written by each production deploy that makes or reads it, so a login Graph refuses (CI's identities, a platform team's service principal) still signs the Apps in with it. */
  madeAppRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("For the Project's Apps set to `tenant`: the client ID of the app registration that azine made for their sign-in."),
  stages: z.looseObject({
    production: z.looseObject({
      subscription: named(uuidPattern, "must be a subscription ID").describe("The ID of production's Azure subscription."),
      resourceGroup: named(groupPattern, "must be a resource group name: letters, digits and -_.()").describe("Production's resource group."),
      /** The Environment's full resource ID; absent, with `registry`, in a Project whose Apps all run on Functions. */
      environment: named(
        `/subscriptions/${uuidPattern}/resourceGroups/${groupPattern}/providers/Microsoft\\.App/managedEnvironments/${environmentPattern}`,
        "must be an Environment's resource ID",
      ).optional().describe("The resource ID of the Container Apps Environment that the Apps run in. Absent if every App runs on Azure Functions."),
      region: named("[A-Za-z0-9]{1,40}", "must be a region name: letters and digits").describe("Production's Azure region, for example `westeurope`."),
      /** The registry's name, or its full resource ID for one picked in another resource group or one the login can't list. */
      registry: named(
        `(?:${registryNamePattern}|/subscriptions/${uuidPattern}/resourceGroups/${groupPattern}/providers/Microsoft\\.ContainerRegistry/registries/${registryNamePattern})`,
        "must be a registry name (5–50 letters and digits) or a registry's resource ID",
      ).optional().describe("The container registry for the images: its name, or its resource ID if it is in a different resource group."),
      /** `vnet`: the Environment is in a VNet azine made; `default`: Azure's default network. Absent reads as `default`. */
      network: z.enum(["vnet", "default"]).optional().describe("`vnet`: the Environment is in a VNet that azine made. `default`: the Environment is on Azure's default network. If absent, `default`."),
      /** The VNet's range, when azine made the VNet: what a second clone or CI deploys into. */
      addressRange: named(String.raw`\d{1,3}(\.\d{1,3}){3}/\d{1,2}`, "must be an IPv4 range in CIDR form, like 10.27.0.0/24").optional().describe("The VNet's address range, if azine made the VNet."),
      // The names of production's other resources, each only when it isn't the one its convention gives, by Learn's naming rules (above).
      logAnalytics: named("[A-Za-z0-9][A-Za-z0-9-]{2,61}[A-Za-z0-9]", "must be a Log Analytics workspace's name: 4–63 letters, digits and hyphens").optional().describe("The name of the Log Analytics workspace that azine made, if it does not follow the Project's naming convention."),
      vnet: named("[A-Za-z0-9][A-Za-z0-9_.-]{0,62}[A-Za-z0-9_]", "must be a VNet's name: 2–64 letters, digits, hyphens, underscores and periods").optional().describe("The name of the VNet that azine made, if it does not follow the Project's naming convention."),
      ciIdentity: identityName.optional().describe("The name of the managed identity that CI deploys production with, if it does not follow the Project's naming convention."),
      // In the order a first deploy writes them: a Link read and written back is byte for byte the same, so the source tree's hash holds.
      /** The registry is private: public access off, fed by import from `stagingRegistry`. */
      registryPrivate: z.literal(true).optional().describe("`true`: the registry is private (public access off). azine imports images into it from `stagingRegistry`."),
      /** A private registry's staging registry, which images are pushed to and imported from. */
      stagingRegistry: named(registryNamePattern, "must be a registry name: 5–50 letters and digits").optional().describe("The staging registry of a private registry. azine pushes images to it, and imports them from it."),
      /** The subnet someone else made that the Environment is in (`--subnet`): its VNet is Borrowed. */
      subnet: named(subnetIdPattern, "must be a subnet's resource ID").optional().describe("The resource ID of the subnet that the Environment is in, made by someone else (`--subnet`)."),
      /** The subnet of that VNet the endpoints go in (`--endpoint-subnet`); absent when azine made one there. */
      endpointSubnet: named(subnetIdPattern, "must be a subnet's resource ID").optional().describe("The resource ID of the subnet in that VNet for the private endpoints (`--endpoint-subnet`). Absent if azine made the subnet."),
      /** The Function Apps' subnet someone else made (`--functions-subnet`); absent when azine made one there. */
      functionsSubnet: named(subnetIdPattern, "must be a subnet's resource ID").optional().describe("The resource ID of the Function Apps' subnet, made by someone else (`--functions-subnet`). Absent if azine made the subnet."),
      /** Private DNS zones someone else made, by zone name (`--dns-zone`), used as they are. */
      dnsZones: z.record(z.string(), named(`/subscriptions/${uuidPattern}/resourceGroups/${groupPattern}/providers/Microsoft\\.Network/privateDnsZones/[A-Za-z0-9][A-Za-z0-9.-]{0,252}`, "must be a private DNS zone's resource ID")).optional().describe("Private DNS zones made by someone else, by zone name, each as its resource ID (`--dns-zone`). azine uses them as they are."),
      /**
       * Which of the resource group, Environment, registry and subnet
       * already existed, made by someone else, when the Project was linked:
       * azine never recreates these once they are gone. Absent when azine
       * made them all.
       */
      existing: z.array(z.enum([...existingChoices, "subnet"])).min(1).optional().describe("Which of `resourceGroup`, `environment`, `registry` and `subnet` someone else made before the Project used them. If one is deleted, azine never makes it again. Absent if azine made all of them."),
    }).describe("Production's resources."),
    /**
     * The Preview group, once a deploy made or found it: every Preview of
     * the Project, the Preview identity and the env holder are in it.
     * `existing`: someone else made it.
     */
    preview: z
      .looseObject({
        resourceGroup: named(groupPattern, "must be a resource group name: letters, digits and -_.()").describe("The Preview group's name."),
        existing: z.array(z.literal("resourceGroup")).min(1).optional().describe("`resourceGroup`: someone else made the Preview group."),
        // The names of the Preview group's own resources, each only when it isn't the one its convention gives.
        identity: identityName.optional().describe("The name of the Previews' managed identity, if it does not follow the Project's naming convention."),
        ciIdentity: identityName.optional().describe("The name of the managed identity that CI deploys Previews with, if it does not follow the Project's naming convention."),
        envHolder: containerAppName.optional().describe("The name of the Job that holds the env values of Previews and Development, if it does not follow the Project's naming convention."),
      })
      .optional()
      .describe("The Preview group, after a deploy made or found it. Every Preview of the Project is in it."),
  }).describe("Where the resources of each Stage are in Azure."),
  /**
   * The Project's CI, once azine ci init found its repository: the GitHub
   * repository by name and numeric ID, the IDs the CI identities' OIDC
   * subjects are made of. `previews` and `runner` come with the rest of
   * ci init. `signIn`: how its Previews sign in, which `ci init` asks for
   * and saves; deploys follow it, absent reading as `wildcard`.
   */
  ci: z
    .looseObject({
      provider: z.literal("github").describe("The CI provider: `github`."),
      repository: z.looseObject({ owner: z.string().min(1).describe("The repository's owner."), ownerId: z.number().int().describe("The owner's numeric GitHub ID."), name: z.string().min(1).describe("The repository's name."), id: z.number().int().describe("The repository's numeric GitHub ID.") }).describe("The GitHub repository CI deploys from."),
      previews: z.enum(["pull-request", "off"]).optional().describe("`pull-request`: CI deploys a Preview for each pull request. `off`: CI deploys no Previews."),
      runner: z.string().min(1).optional().describe("The label of the GitHub Actions runners that the workflow runs on."),
      /** Push and delete on a whole registry for the Previews' CI identity, accepted by the Project's owner: absent, `ci init`, `ci update` and a deploy refuse it. */
      registryWidePush: z.literal("accepted").optional().describe("`accepted`: with `previews` `pull-request` and a registry that has no repository permissions, the CI identity of the Previews has AcrPush and AcrDelete on the whole registry, and `--accept-registry-wide-push` accepted that. If absent, azine fails with `REGISTRY_PUSH_UNSCOPED` for such a registry."),
      /** Which save of CI's copy of a Template's local file this file goes with (ci-copy.ts). Never in the copy itself. */
      savedCopy: z.looseObject({ at: z.string().describe("The time at which GitHub saved the secret."), sha256: z.string().describe("The SHA-256 of what azine saved.") }).optional().describe("The `AZINE_LOCAL_FILE` secret that azine last saved from this file. With it, azine knows if someone saved a different file since."),
      signIn: z.enum(signInModes).optional().describe("How Previews of Apps with sign-in sign in. `wildcard`: one callback for every Preview, added one time. `production`: Previews get no sign-in callback. `per-preview`: azine adds and removes the callback of each Preview. If absent, `wildcard`."),
      /** Who may open the Previews of an App public in production: absent reads as `public`. */
      previewAccess: z.enum(previewAccessValues).optional().describe("Who can open the Previews of an App that is public in production: `public`, `tenant` or `people`. If absent, `public`."),
      /** Whether Previews sign in with production's app registration or with ones of their own: absent reads as `separate`. */
      previewRegistration: z.enum(previewRegistrationModes).optional().describe("`shared`: Previews sign in with production's app registration. `separate`: Previews sign in with registrations of their own. If absent, `separate`."),
      /** The client ID of the Previews' own registration azine made (`separate`): a Preview deploy in CI, which Graph refuses the read, signs in with it. */
      madePreviewRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("With `separate`: the client ID of the app registration that azine made for the Previews set to `tenant`."),
      /** The client ID of a registration the Previews brought as their own: a login that may not create one gave it. */
      previewAppRegistration: named(uuidPattern, "must be an app registration's client ID").optional().describe("With `separate`: the client ID of an app registration that you gave for the Previews set to `tenant`."),
    })
    .optional()
    .describe("The Project's CI. `azine ci init` writes it."),
  /**
   * `false` turns telemetry off for everyone on the Project, CI included;
   * `true` or absent changes nothing. Only a first deploy on a machine
   * whose setting is off writes it.
   */
  telemetry: z.boolean().optional().describe("`false` turns telemetry off for everyone on the Project, also in CI. `true` or absent changes nothing. A first deploy on a machine with telemetry off writes `false`."),
});

export type Link = z.infer<typeof linkSchema>;

/** One App's entry. */
export const linkApp = linkSchema.shape.apps.element;

/** One entry of the Link's `apps`: an App's or a Job's. */
export type AppEntry = Link["apps"][number];

/**
 * An App's entry from `fields`, those given as undefined left out, its keys
 * in azine.json's order: a deploy's rewrite of the entry.
 */
export function entryInOrder(fields: { [Key in keyof AppEntry]?: AppEntry[Key] | undefined }): AppEntry {
  return linkApp.parse(Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)));
}

/** The Link's file name, in the Project's root folder. */
export const linkFileName = "azine.json";

export type JsonObject = Record<string, Json>;

export const jsonObject = z.record(z.string(), z.json());

/**
 * azine.json's JSON, its mark under `formatVersion`, upgraded to the newest format `formats` know by each
 * step after its own, so the reader and
 * the writer see the newest shape alone; as it is without a well-formed
 * mark or with a newer one, which the reader refuses.
 */
export function upgradedLink(json: Json, formats: Formats): Json {
  return upgradedToNewest(formats, "azine.json", linkMarkOf(json), withFormatKey(json));
}

/**
 * The Link azine.json's `text` holds: FORMAT_NEWER for a `formatVersion` above
 * the newest this azine reads, INVALID_ARGUMENTS for one azine can't read,
 * saying why, APP_KIND_UNKNOWN for an App's kind it doesn't
 * know. Keys it doesn't know stay in the Link, at every object level, for
 * its writer to write back. A Project whose Link is in two files is read
 * with `readLinkFiles` (link-files.ts), which reads one in azine.json alone
 * the same way.
 */
export function readLinkText(raw: string, formats: Formats = releaseFormats, sink?: TelemetrySink): Link {
  return checkedLink(linkJson(raw, formats, sink), linkSchema);
}

/** azine.json's `raw` text as JSON at the newest of `formats`: refused when it isn't JSON, or a newer azine's. */
export function linkJson(raw: string, formats: Formats, sink?: TelemetrySink): Json {
  const fault = notJson(raw);

  if (fault !== null) throw unreadable(fault);

  const found = parseJson(raw);
  const mark = linkMarkOf(found);

  // The format read, a newer one too (telemetry's `azineJsonVersion`).
  if (mark !== undefined) sink?.({ kind: "format-read", store: "azine.json", mark });

  // A newer azine's file is refused before anything else in it is read; a malformed mark stays INVALID_ARGUMENTS, below.
  refuseNewerFormat({ store: "azine.json", found: mark, supported: newestOf(formats, "azine.json") });

  return upgradedLink(found, formats);
}

/**
 * `json` read by `schema`, the Link's or a Template's without its local
 * file, with every check of its Apps that the schema doesn't make.
 * `fileOf`: the file a field at a path is in, for a refusal to name.
 */
export function checkedLink<Read extends { apps: AppEntry[] }>(json: Json, schema: z.ZodType<Read>, fileOf: (path: readonly PropertyKey[]) => string = () => linkFileName): Read {
  // A kind azine doesn't know is its own code, before anything else is read.
  refuseUnknownKinds(rawKinds.safeParse(json).data?.apps ?? []);

  const sources = rawSources.safeParse(json);
  const parsed = schema.safeParse(sources.success ? withSourcePaths(sources.data) : json);

  if (!parsed.success) {
    // One file at a time: the first fault's.
    const file = fileOf(parsed.error.issues[0]?.path ?? []);

    throw unreadable(issuesText(new z.ZodError(parsed.error.issues.filter((issue) => fileOf(issue.path) === file))), file);
  }

  for (const app of parsed.data.apps) checkJobEntry(app);

  for (const app of parsed.data.apps) checkSettings(app);

  return parsed.data;
}

/** INVALID_ARGUMENTS for an azine.json azine can't read, or the local file beside it, saying why. */
export function unreadable(why: string, file: string = linkFileName): AzineError {
  return new AzineError("INVALID_ARGUMENTS", `${file} in this folder isn't one azine can read: ${why}`, {
    hint: file === linkFileName ? "fix azine.json (git diff azine.json shows what changed), then run the same command again" : `fix ${file}, or ask a teammate for theirs, then run the same command again`,
  });
}

/** What makes a file an azine.json, or a Template's local file, which has no `name`, whatever else is in it. */
const linkMarks = linkSchema.pick({ formatVersion: true, projectId: true, name: true }).partial({ name: true });

/**
 * The naming conventions in another Project's azine.json, `text`, for
 * this machine to take: nothing else of that Project is read, so a part
 * this azine doesn't know doesn't matter. Each kind the file names is there,
 * azine's own conventions too; none where it has no `names`.
 * INVALID_ARGUMENTS, naming `file` and the rule, for a text that is no
 * azine.json or conventions azine can't use; FORMAT_NEWER for a newer
 * azine's.
 */
export function conventionsInLink(text: string, file: string, formats: Formats = releaseFormats): NamingConventions {
  const found = parseJson(text);

  refuseNewerFormat({ store: "azine.json", found: linkMarkOf(found), supported: newestOf(formats, "azine.json") });

  const upgraded = upgradedLink(found, formats);

  // A Template's conventions are in its local file, with everything else about its deployment.
  if (isTemplate(upgraded)) {
    throw new AzineError("INVALID_ARGUMENTS", `${file} doesn't have the naming conventions: its Project keeps its Azure details in azine.local.json`, { hint: "give the path of the azine.local.json beside it, if you have it" });
  }

  const marks = linkMarks.safeParse(upgraded);

  if (!marks.success) {
    throw new AzineError("INVALID_ARGUMENTS", `${file} isn't an azine.json: ${jsonObject.safeParse(found).success ? issuesText(marks.error) : (notJson(text) ?? "it holds no JSON object")}`, { hint: "give the path of the azine.json at the root of a Project that azine deployed" });
  }

  const read = linkSchema.pick({ names: true }).safeParse(upgraded);

  if (!read.success) throw new AzineError("INVALID_ARGUMENTS", `azine can't use the naming conventions in ${file}: ${issuesText(read.error)}`, { next: { kind: "conventions-unusable" } });

  return read.data.names ?? {};
}

/** Whether azine.json's JSON says that its Azure details are in the local file. */
export function isTemplate(json: Json): boolean {
  return linkSchema.pick({ template: true }).required().safeParse(json).success;
}

/** What azine.json's `apps[]` holds of each entry's folder and image, before its schema is read. */
const rawSources = z.looseObject({
  apps: z.array(z.looseObject({ name: z.string().catch(""), path: z.unknown().optional(), from: z.unknown().optional(), kind: z.unknown().optional(), target: z.unknown().optional() })),
});

type RawSources = z.infer<typeof rawSources>;

/**
 * azine.json's text with each `--from` job's entry given its App's `path`
 * (`path` or `from`, exactly one):
 * INVALID_ARGUMENTS for an entry with both, or whose `from` names no web
 * App on Container Apps, the one kind of App whose image a job can run.
 */
function withSourcePaths(raw: RawSources): RawSources {
  const { apps } = raw;
  // Each entry as `fromSourceProblem` reads it, before the schema: only `kind: "job"` makes a job (a stray `job` key doesn't), and a Target azine doesn't know reads as the default.
  const candidates = apps.map((entry) => ({ name: entry.name, kind: entry.kind === "job" ? ("job" as const) : undefined, from: entry.from, target: z.enum(targetNames).catch(defaultTarget).parse(entry.target ?? defaultTarget) }));

  return {
    ...raw,
    apps: apps.map((entry) => {
      const { name } = entry;
      const from = z.string().safeParse(entry.from).data;

      if (from === undefined) return entry;

      if (entry.path !== undefined) throw unreadable(`${name} has both a path and from; keep path for a job built from its own folder, or from for one that runs an App's image`);

      const problem = fromSourceProblem(candidates, from);

      if (problem === "missing") throw unreadable(`${name}'s from names ${from}, which azine.json doesn't list; from names the web App whose image ${name} runs`);

      if (problem === "job") throw unreadable(`${name}'s from names ${from}, a job; from names the web App whose image ${name} runs`);

      if (problem === "functionApp") throw unreadable(`${name}'s from names ${from}, a Function App, which runs no image; from names a web App on Container Apps`);

      // A job whose App moved stays readable (no `movedTo` is passed, so `moved` never comes back here); `job add --from` alone refuses one.
      return { ...entry, path: apps.find((other) => other.name === from)?.path };
    }),
  };
}

/** What azine.json's `apps[]` holds of each entry's kind, before its schema is read. */
const rawKinds = z.object({ apps: z.array(z.object({ name: z.string().catch(""), kind: z.json().optional() })) });

/**
 * APP_KIND_UNKNOWN for an `apps[]` entry whose `kind` is neither `web`
 * nor `job`, with `details.app` and `details.kind`; `worker`'s hint
 * says workers aren't supported.
 */
function refuseUnknownKinds(apps: z.infer<typeof rawKinds>["apps"]): void {
  for (const app of apps) {
    if (app.kind === undefined || appSorts.some((kind) => kind === app.kind)) continue;

    const { name } = app;
    const kind = z.string().catch(JSON.stringify(app.kind)).parse(app.kind);

    throw new AzineError("APP_KIND_UNKNOWN", `azine.json gives ${name === "" ? "an App" : name} the kind "${kind}"; an App's kind is web or job`, {
      hint:
        kind === "worker"
          ? `workers aren't supported: in azine.json, make ${name === "" ? "it" : name} a job ("kind": "job" with a "schedule"), or leave kind out for a web App`
          : `in azine.json, set ${name === "" ? "its" : `${name}'s`} kind to "job", or leave it out for a web App`,
      details: { app: name, kind },
    });
  }
}

/**
 * A job's entry: exactly one of `schedule` and `trigger`, its cron one Azure takes (SCHEDULE_INVALID);
 * a web App's has none of a job's fields.
 */
function checkJobEntry(app: AppEntry): void {
  if (!isJob(app)) {
    const field = (["schedule", "trigger", "command", "timeout", "retries", "parallelism", "from"] as const).find((name) => app[name] !== undefined);

    if (field !== undefined) throw unreadable(`${app.name} has a ${field}, which only a job has; add "kind": "job" to it, or take the ${field} out`);

    return;
  }

  if (app.schedule === undefined && app.trigger === undefined) throw unreadable(`the job ${app.name} has neither a schedule nor a trigger; give it one`);

  if (app.schedule !== undefined && app.trigger !== undefined) throw unreadable(`the job ${app.name} has both a schedule and a trigger; keep one`);

  if (app.schedule !== undefined) checkSchedule(app.schedule, `azine.json gives the job ${app.name} the schedule`);

  // Its App's own start command serves requests and never ends.
  if (app.from !== undefined && app.command === undefined) throw unreadable(`the job ${app.name} runs ${app.from}'s image and has no command; give it one, as ${app.from}'s own start command serves requests and never ends`);

  const foreign = appSettingNames.find((name) => app[name] !== undefined && !jobSettingNames.some((own) => own === name));

  if (foreign !== undefined) throw unreadable(`the job ${app.name} has ${foreign}, which sizes a web App; take it out, and change the job with azine job set`);

  const problem = jobSettingsProblem(app.name, app.trigger, jobSettingsOf(app), "azine.json");

  if (problem === null) return;

  throw new AzineError("INVALID_ARGUMENTS", `azine.json in this folder isn't one azine can read: the job ${app.name}'s ${problem.problem}`, {
    hint: `in azine.json, ${problem.hint}, then run the same command again`,
  });
}

/** The settings a job's entry holds, each field only when present. */
export function jobSettingsOf(app: AppEntry): JobSettings {
  return presentFields(app, jobSettingNames);
}

/** The sizing an App's entry holds, each field only when present. */
export function settingsOf(app: AppEntry): AppSettings {
  return presentFields(app, appSettingNames);
}

/**
 * The App's entry with `settings` written into it, after every other key
 * (the settings fields last, in their order).
 */
export function withSettings(app: AppEntry, settings: AppSettings): AppEntry {
  const merged = { ...settingsOf(app), ...settings };
  const rest = Object.fromEntries(Object.entries(app).filter(([key]) => !appSettingNames.some((name) => name === key)));

  return linkApp.parse({ ...rest, ...presentFields(merged, appSettingNames) });
}

/**
 * The entry with `fields` written into it, a field given as undefined
 * taken out, its keys in azine.json's order (the job's fields after
 * `kind`, the settings last): `job set`'s write.
 */
export function withFields(app: AppEntry, fields: Partial<AppEntry>): AppEntry {
  return linkApp.parse(Object.fromEntries(Object.entries({ ...app, ...fields }).filter(([, value]) => value !== undefined)));
}

/**
 * A web App's sizing as `app set` takes it: only its Target's fields, CPU
 * and memory together as one of the Consumption pairs (the same rule in
 * azine.json), each in its range. A job's are its own.
 */
function checkSettings(app: AppEntry): void {
  if (isJob(app)) return;

  const problem = appSettingsProblem(app.name, app.target ?? defaultTarget, settingsOf(app), "azine.json");

  if (problem === null) return;

  throw new AzineError("INVALID_ARGUMENTS", `azine.json in this folder isn't one azine can read: ${app.name}'s ${problem.problem}`, {
    hint: `in azine.json, ${problem.hint}, then run the same command again`,
  });
}

/**
 * The text azine.json holds once `value` is written over `previous`, the
 * text it held (null for a new file), in azine's own 2-space style (hand
 * formatting isn't kept). Every key is `value`'s, those this azine
 * doesn't know too, as the read keeps them in the Link; `previous` gives
 * only the order, at every object level: a key it holds changes in place, one `value` leaves
 * out goes, and a known one `value` adds goes after the key it follows in
 * the schema's order, an unknown one last. `apps[]`'s entries are matched
 * by name. A `--from` job's entry is written without the `path` its App
 * lends it when read.
 */
export function linkTextOf(value: Link, previous: string | null, formats: Formats = releaseFormats): string {
  const written = writtenLink(value, formats);

  return fileText(previous === null ? written : orderedLike(upgradedLink(parseJson(previous), formats), written, linkSchema), previous);
}

/** The Link as JSON at the newest of `formats`, as it is written: a `--from` job's entry without the `path` its App lends it. */
export function writtenLink(value: Link, formats: Formats): JsonObject {
  const apps = value.apps.map((entry) => {
    if (entry.from === undefined) return entry;

    const { path: _lent, ...written } = entry;

    return written;
  });

  // As JSON, which leaves out a key given as undefined.
  // Always the newest format, over the previous text upgraded to it, so a key a step renamed keeps its place.
  return jsonObject.parse(JSON.parse(JSON.stringify({ ...value, formatVersion: newestOf(formats, "azine.json"), apps })));
}

/** `json` as the text of a file that held `previous` (null for a new one). */
export function fileText(json: Json, previous: string | null): string {
  const text = `${JSON.stringify(json, null, 2)}\n`;

  // The line ending the file already uses, so a checkout git gave CRLF (core.autocrlf on Windows) isn't rewritten whole; LF for a new file.
  return previous?.includes("\r\n") === true ? text.replaceAll("\n", "\r\n") : text;
}

/** The schema under its `.optional()`s. */
export function unwrapped(schema: z.core.$ZodType): z.core.$ZodType {
  return schema instanceof z.ZodOptional ? unwrapped(schema.unwrap()) : schema;
}

/**
 * `next` in `previous`'s key order, both read by `schema` (`linkTextOf`).
 * Under a level the schema doesn't know (`schema` undefined), `next` as it is.
 */
export function orderedLike(previous: Json, next: Json, schema: z.core.$ZodType | undefined): Json {
  const read = schema === undefined ? undefined : unwrapped(schema);

  if (Array.isArray(previous) && Array.isArray(next) && read instanceof z.ZodArray) return entriesOrdered(previous, next, unwrapped(read.element));

  const before = jsonObject.safeParse(previous).data;
  const after = jsonObject.safeParse(next).data;

  if (before === undefined || after === undefined) return next;

  if (read instanceof z.ZodObject) {
    const fields = read.shape;

    return keysOrdered(before, after, (key) => (Object.hasOwn(fields, key) ? fields[key] : undefined), Object.keys(fields));
  }

  // One value or one for each Stage (`tags`, `names`): the object keeps its order.
  if (read instanceof z.ZodUnion) return orderedLike(previous, next, read.options.find((option) => option instanceof z.ZodObject));

  // A map (`stages.production.dnsZones`, an App's `env`): every key is one azine wrote.
  if (read instanceof z.ZodRecord) return keysOrdered(before, after, () => read.valueType);

  return next;
}

const entryName = z.object({ name: z.string() });

/** A list's entries: an object with a `name` (`apps[]`) written over the entry `previous` gave that name, any other as `next` has it. */
function entriesOrdered(previous: Json[], next: Json[], element: z.core.$ZodType): Json[] {
  if (!(element instanceof z.ZodObject) || !Object.hasOwn(element.shape, "name")) return next;

  const left = [...previous];

  return next.map((entry) => {
    const name = entryName.safeParse(entry).data?.name;
    const at = name === undefined ? -1 : left.findIndex((before) => entryName.safeParse(before).data?.name === name);

    if (at === -1) return entry;

    const [before = null] = left.splice(at, 1);

    return orderedLike(before, entry, element);
  });
}

/**
 * An object's keys, as `next` has them: first those `previous` holds too,
 * in its order, each read by its `schemaOf`; then `next`'s new keys, each
 * after the key it follows in `order` (the schema's for an object, `next`'s
 * for a map), one `order` doesn't name last.
 */
function keysOrdered(previous: JsonObject, next: JsonObject, schemaOf: (key: string) => z.core.$ZodType | undefined, order: readonly string[] = Object.keys(next)): JsonObject {
  const entries: [string, Json][] = [];

  for (const [key, value] of Object.entries(previous)) {
    const written = next[key];

    if (written !== undefined) entries.push([key, orderedLike(value, written, schemaOf(key))]);
  }

  for (const [key, written] of Object.entries(next)) {
    if (Object.hasOwn(previous, key)) continue;

    const place = order.indexOf(key);
    const follows = order.slice(0, place).findLast((earlier) => entries.some(([kept]) => kept === earlier));
    const at = place === -1 ? entries.length : follows === undefined ? 0 : entries.findIndex(([kept]) => kept === follows) + 1;

    entries.splice(at, 0, [key, written]);
  }

  return Object.fromEntries(entries);
}

/** Where a Stage's resources are, as azine.json links them. */
export type StagePlace = Link["stages"]["production"];

/**
 * Where a Preview's resources are: in the Preview group `previewGroup`
 * (`projectPreviewGroup`), with production's subscription, region, Environment,
 * registry and network, none of them picked as existing for it.
 */
export function previewPlace(link: Link, previewGroup: string): StagePlace {
  const { existing: _production, ...shared } = link.stages.production;

  return { ...shared, resourceGroup: previewGroup };
}

/** How the resources of the Project a Link describes are named, the names it saves among them. */
export function namingOf(link: Link): Naming {
  const { production, preview } = link.stages;

  return {
    projectId: link.projectId,
    project: link.name,
    older: link.namingScheme === 1,
    region: production.region,
    // Those that differ from azine's own: the file lists the others too.
    conventions: link.names === undefined ? undefined : withConventions(link.names),
    saved: {
      logAnalytics: production.logAnalytics,
      vnet: production.vnet,
      ciIdentity: production.ciIdentity,
      previewIdentity: preview?.identity,
      previewCiIdentity: preview?.ciIdentity,
      envHolder: preview?.envHolder,
    },
    settled: [
      // Written before the deploy that made them wrote to Azure, with any name that isn't the convention's.
      ...(production.environment === undefined ? [] : ["log-analytics" as const]),
      ...(production.network === "vnet" ? ["vnet" as const] : []),
      ...(link.ci === undefined ? [] : ["ci-identity" as const]),
      ...(link.ci?.previews === "pull-request" ? ["preview-ci-identity" as const] : []),
      // A key kept for Previews or Development is in the env holder.
      ...(link.apps.some((app) => Object.values(app.env ?? {}).some((scopes) => scopes.some((scope) => heldScopes.includes(scope)))) ? ["env-holder" as const] : []),
    ],
    apps: link.apps.map((app) => ({
      name: app.name,
      job: app.kind === "job",
      functionApp: targetOf(app).ownKinds.includes("storage-account"),
      saved: { resource: app.containerApp, identity: app.identity, functionPlan: app.functionPlan, storageAccount: app.storageAccount },
    })),
  };
}

/**
 * `link` with the names a deploy's Plan gives that their conventions don't:
 * one taken by something else, or cut to fit. Written before the deploy's
 * first write, so the next one, from here or a clone, finds what it made.
 */
export async function withPlannedNames(link: Link, plan: { stage: Pick<Stage, "kind">; items: readonly PlanItem[] }): Promise<Link> {
  const naming = namingOf(link);

  if (naming.older) return link;

  const production = plan.stage.kind === "production";
  // An App's by any owner: an identity a platform team made is the App's too. The Project's only when azine made it.
  const own = (kind: ResourceKind, app?: string) => plan.items.find((entry) => entry.kind === kind && entry.app === app && (app !== undefined || entry.ownership === "owned"))?.name;
  const differing = async (planned: string | undefined, choice: Promise<NameChoice>) => (planned === undefined || planned === (await choice).name ? undefined : planned);

  // One the Plan has for its tags alone isn't made here: an Environment handed over came with another Project's name on it, and is found by its tag.
  const environmentThere = plan.items.some((entry) => entry.kind === "environment" && entry.action !== "create" && entry.reason !== failedReason);

  const [logAnalytics, vnet, identity, envHolder] = await Promise.all([
    production && !environmentThere ? differing(own("log-analytics"), workspaceChoice(naming, "")) : undefined,
    production ? differing(own("virtual-network"), vnetChoice(naming, null)) : undefined,
    production ? undefined : differing(own("identity"), previewIdentityChoice(naming)),
    differing(own("env-holder"), envHolderChoice(naming)),
  ]);

  const apps = await Promise.all(
    link.apps.map(async (app) => {
      if (!production) return app;

      const project = { stage: productionStage, app: app.name };
      // As if it were the only App: a storage account's name that has the hash for another App's sake is saved, so it stays when that App goes.
      const alone = { ...naming, apps: naming.apps.filter((entry) => entry.name === app.name) };
      const functions = functionAppChoices(alone, project, link.stages.production.resourceGroup);

      const [appIdentity, functionPlan, storageAccount] = await Promise.all([
        differing(own("identity", app.name), appIdentityChoice(naming, project)),
        differing(own("functions-plan", app.name), functions.then((names) => names.plan)),
        differing(own("storage-account", app.name), functions.then((names) => names.storage)),
      ]);

      return { ...app, ...(appIdentity !== undefined && { identity: appIdentity }), ...(functionPlan !== undefined && { functionPlan }), ...(storageAccount !== undefined && { storageAccount }) };
    }),
  );

  const { preview } = link.stages;

  return {
    ...link,
    apps,
    stages: {
      ...link.stages,
      production: { ...link.stages.production, ...(logAnalytics !== undefined && { logAnalytics }), ...(vnet !== undefined && { vnet }) },
      ...(preview !== undefined && { preview: { ...preview, ...(identity !== undefined && { identity }), ...(envHolder !== undefined && { envHolder }) } }),
    },
  };
}

/** `link` with the names of what CI's setup made that their conventions don't give (`CiNames`); the Previews' only once a Preview group is linked. */
export async function withCiNames(link: Link, names: { production: string; preview: string; previewIdentity: string }): Promise<Link> {
  const naming = namingOf(link);

  if (naming.older) return link;

  const [production, preview, identity] = await Promise.all([ciIdentityChoice(naming, "production"), ciIdentityChoice(naming, "preview"), previewIdentityChoice(naming)]);
  const { stages } = link;

  return {
    ...link,
    stages: {
      ...stages,
      production: { ...stages.production, ...(names.production !== production.name && { ciIdentity: names.production }) },
      ...(stages.preview !== undefined && { preview: { ...stages.preview, ...(names.previewIdentity !== identity.name && { identity: names.previewIdentity }), ...(names.preview !== preview.name && { ciIdentity: names.preview }) } }),
    },
  };
}

/** How the resources of a Project not deployed yet are named: by `conventions`, this machine's, nothing saved. `region`: where it goes, once that is settled. */
export function newNaming(projectId: string, project: string, conventions: NamingConventions, region: string | undefined): Naming {
  return { projectId, project, older: false, region, conventions, saved: {}, apps: [] };
}

/** `naming` with the Apps a deploy adds to the Project, after those it has. */
export function withNewApps(naming: Naming, apps: readonly { name: string; job: boolean; functionApp: boolean }[]): Naming {
  const added = apps.filter((app) => !naming.apps.some((entry) => entry.name === app.name));

  return { ...naming, apps: [...naming.apps, ...added.map((app) => ({ ...app, saved: {} }))] };
}

/**
 * The Project's Preview group, in production's subscription: the one
 * azine.json links, else `named` (`--preview-group`), else the one named by
 * its convention, or with the hash when another Project has that one.
 */
export async function projectPreviewGroup(arm: ArmClient, naming: Naming, production: { subscription: string; resourceGroup: string }, named?: string): Promise<PreviewGroup> {
  if (named !== undefined) return previewGroupNamed(production.subscription, named);

  const id = await settledId(arm, await previewGroupChoice(naming, production.resourceGroup), {
    idOf: (name) => previewGroupNamed(production.subscription, name).id,
    apiVersion: apiVersions.resourceGroup,
    projectId: naming.projectId,
    // One with no azine tag is the platform team's, made for the Previews.
    usable: () => Promise.resolve(true),
  });

  return previewGroupNamed(production.subscription, nameOf(id));
}

/** The Preview group's name before Azure is read, for a question or a refusal ahead of the login: the one azine.json links, else `asked`, else its convention's. */
export async function previewGroupToRead(link: Link, asked?: string): Promise<string> {
  return link.stages.preview?.resourceGroup ?? asked ?? (await previewGroupChoice(namingOf(link), link.stages.production.resourceGroup)).name;
}

/** The Preview group of a Link's Project (`projectPreviewGroup`): the one it links, else `asked` (`--preview-group`), else by its name. */
export function linkedPreviewGroup(arm: ArmClient, link: Link, asked?: string): Promise<PreviewGroup> {
  return projectPreviewGroup(arm, namingOf(link), link.stages.production, link.stages.preview?.resourceGroup ?? asked);
}

/** The Project a Link names, as the login it deployed with is remembered by; null for a folder not linked yet. */
export function projectOf(link: Link | null): { projectId: string; app: string } | null {
  return link === null ? null : { projectId: link.projectId, app: link.apps[0]?.name ?? "" };
}
