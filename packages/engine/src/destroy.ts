import { z } from "zod";

import { ownershipSchema } from "./plan.ts";
import { keptUriSchema, registrationDestroySchema, signInGrantDestroySchema } from "./login-plan.ts";
import { previewRepositories, projectRepositories, stageSchema } from "./stage.ts";

import type { NextOwner, Tags } from "./plan.ts";
import type { ProjectTags } from "./project-tags.ts";
import type { PurgePlan } from "./purge.ts";
import type { TargetName } from "./target.ts";
import type { AppSort } from "./app-object.ts";
import type { Stage } from "./stage.ts";

// The destroy Plan: what `azine destroy` does with each of
// the Project's resources. Plain data, like the deploy's Plan, so it can be
// shown, confirmed, handed to the background driver and applied one
// resource at a time; the schemas parse it back from the handover.
//
// This module holds the Plan's shape alone. Making it and applying it are
// three modules of their own, each changing for one reason: the reads of
// Azure (destroy-reads.ts, `planDestroy`), the diff from what they found
// (destroy-diff.ts, `diffDestroy`), and the steps (destroy-apply.ts,
// `applyDestroy`).

/**
 * What destroy acts on: the Project's resources, and its images inside a registry that survives.
 *
 * - `ci-assignment`, `ci-identity`, `ci-role`: CI's shape, first, before the Apps' resources: the assignments, then the identities, then the role definition they name.
 * - `virtual-network` after the Environment: its subnet can't go while the Environment holds it.
 * - `staging-registry` right after its private registry, which it goes with.
 * - `private-endpoint`, `dns-zone-link` and `dns-zone` after the Environment and before the VNet.
 * - `subnet`: the endpoint subnet azine made in a VNet someone else made, after the endpoints in it.
 * - `holder-environment`: the env holder's own Environment in a Project whose Apps all run on Functions, right after the holder it runs.
 * - `function-app`, `functions-plan` and `storage-account`: a Function App's own, in that order (the plan refuses with 409 while the App exists); its identity's role on the storage account goes with the account.
 */
const destroyKinds = z.enum([
  "ci-assignment",
  "ci-identity",
  "ci-role",
  "container-app",
  "job",
  "env-holder",
  "holder-environment",
  "env-values",
  "function-app",
  "functions-plan",
  "storage-account",
  "pull-grant",
  "reader",
  "identity",
  "images",
  "build-tools",
  "registry",
  "staging-registry",
  "environment",
  "log-analytics",
  "private-endpoint",
  "dns-zone-link",
  "dns-zone",
  "subnet",
  "virtual-network",
  "resource-group",
]);

export type DestroyKind = z.infer<typeof destroyKinds>;

/** The kinds of CI's setup a destroy removes: its assignments, identities and role. */
type CiDestroyKind = Extract<DestroyKind, "ci-assignment" | "ci-identity" | "ci-role">;

/** CI's rows in a destroy, in the order they go: the assignments, the identities, then the role they name. */
export const ciDestroyOrder: readonly CiDestroyKind[] = ["ci-assignment", "ci-identity", "ci-role"];

/** Whether a kind is one of CI's setup: its assignment, identity or role. */
export function isCiKind(kind: string): kind is CiDestroyKind {
  return ciDestroyOrder.some((ci) => ci === kind);
}

/** Whether a destroy row is one of CI's setup. */
export function isCiRow(item: { kind: string }): boolean {
  return isCiKind(item.kind);
}

/**
 * `delete`; `hand-over`: a Shared resource the Project owns, handed to the
 * next Project using it; `keep`: left as it is.
 */
const destroyActions = z.enum(["delete", "hand-over", "keep"]);

export type DestroyAction = z.infer<typeof destroyActions>;

const destroyItemSchema = z.object({
  kind: destroyKinds,
  id: z.string(),
  name: z.string(),
  ownership: ownershipSchema,
  action: destroyActions,
  /** `-` deleted, `=` kept (handed over included: the resource stays). */
  symbol: z.enum(["-", "="]),
  /** Why it is kept, as the `kept` block says it. */
  reason: z.string().exactOptional(),
  /** For `hand-over`: the Project that owns it from now on. */
  handTo: z.object({ projectId: z.string(), app: z.string().nullable() }).exactOptional(),
  /** A resource group, Environment or zone: deleted only if nothing else is in it when its turn comes. */
  ifEmpty: z.literal(true).exactOptional(),
  /** Log Analytics or a VNet: deleted only along with its Environment. */
  withEnvironment: z.literal(true).exactOptional(),
  /** A staging registry: deleted only along with its private registry. */
  withRegistry: z.literal(true).exactOptional(),
  /** A private endpoint: the network interfaces Azure made for it, which go with it. */
  parts: z.array(z.string()).exactOptional(),
  /** For a private registry's `images`: the Job that deletes them from inside the Environment's network. */
  purge: z.object({ job: z.string(), environment: z.string(), location: z.string().exactOptional(), tags: z.record(z.string(), z.string()).exactOptional() }).exactOptional(),
  /** One App's own resource (its Container App, identity, AcrPull, Reader): the App it is of, so a Project with several Apps names each one's rows. */
  app: z.string().exactOptional(),
  /** A subnet's range, as its row shows it (the Function Apps' subnet). */
  addressRange: z.string().exactOptional(),
  /** A row of the Preview group's, which production's `destroy` lists above production's: a Preview's own names its branch and Preview name; the Preview identity, its AcrPull and the group name none. */
  preview: z.object({ branch: z.string().exactOptional(), name: z.string().exactOptional() }).exactOptional(),
});

export type DestroyItem = z.infer<typeof destroyItemSchema>;

/** One resource as the destroy diff sees it: what Azure has (null when it is gone), what is in it, and who uses it. */
export type DestroyInput = {
  kind: Exclude<DestroyKind, "images" | "env-values">;
  id: string;
  name: string;
  /** `borrowed`: a role assignment found under another name than azine's, or above the resource. */
  existing: { tags: Tags; borrowed?: true } | null;
  /** What a resource group holds, what runs in an Environment, which Container Apps pull from a registry, or what other endpoints' records and VNets' links a zone holds. */
  contents?: Contained[];
  /** For a registry or Environment: the Projects whose identity holds a role assignment on it, earliest first (`resourceUsers`). */
  users?: NextOwner[];
  /** For a registry or Environment: how many identities holding azine's role on it this login can't see (`resourceUsers`). */
  unseen?: number;
  /** For a registry or Environment: how many of the unseen identities are in another subscription (`resourceUsers`). */
  elsewhere?: number;
  /** For a registry: false once no tagged image is left under the Project's prefix (a destroy before wiped them), so there is nothing to wipe; for a private one, in its staging registry. */
  imagesLeft?: boolean;
  /** For a registry: the Project's own Container Apps and Jobs that run an image of its Apps, a Preview's aside. One this destroy leaves, as azine.json doesn't list it, keeps the images. */
  runsImages?: { id: string; name: string }[];
  /** For a registry, or the staging registry a private registry's builds in Azure run in: it holds azine's build tools (build-tools.ts), which go with it, or stay for whoever builds in it. */
  buildTools?: boolean;
  /** For a private registry: its staging registry's ID (null when it is gone), where an image of the Project's may be left (a delete that failed). */
  private?: { staging: string | null; purge?: PurgePlan };
  /** For a private endpoint: the network interfaces Azure made for it, which go with it (Learn, "What is a private endpoint?": a read-only network interface for the endpoint's lifecycle). */
  parts?: string[];
  /** For a subnet: its range. */
  addressRange?: string;
  /** For the Function Apps' subnet: the Function Apps outside this destroy still joined to it, which keep it. */
  usedBy?: string[];
  /** For the Function Apps' subnet `--functions-subnet` named, or the Preview group `stages.preview.existing` marks: someone else's, kept. */
  borrowed?: true;
  /** For a resource group: the registry's, outside the Project's own: named only when the destroy deletes the registry, or finds it gone, and the group is the Project's (handed on with the registry). */
  holdsRegistry?: true;
  /** For the registry's group: what the login may not do there, read what is in it or delete it; kept, saying so. For a CI piece: `read`, one azine.json says `ci init` made that the login can't read; `assignments`, a CI role with an assignment the login can't read; kept, saying so. */
  refused?: "read" | "delete" | "assignments";
  /** One App's own resource (its Container App, identity, AcrPull, Reader): the App it is of. */
  app?: string;
  /** A row of the Preview group's, as the item carries it. */
  preview?: { branch?: string; name?: string };
};

/** What a destroy removes: the whole Project, or with `only` one App of it (`destroy --app`), the shared resources and its other Apps kept. */
export type DestroyScope = { only?: string };

/** Something inside a resource group or Environment, with its tags when the list gives them. */
export type Contained = { id: string; name: string; tags?: Tags | null | undefined };

/** A resource the Link names that is gone already. */
const goneResourceSchema = z.object({ kind: destroyKinds, id: z.string(), name: z.string() });

export type GoneResource = z.infer<typeof goneResourceSchema>;

/** The gone entry for a resource found deleted: by the Plan, before it, or by the apply's step, since it. */
export const goneResource = ({ kind, id, name }: GoneResource): GoneResource => ({ kind, id, name });

export type DestroyDiff = { items: DestroyItem[]; gone: GoneResource[] };

/** One App's images: its repository, `azine/<projectId>/<app>`, which holds its image and build cache (build.ts). No trailing `/`: the wipe takes this repository alone, never `<app>-2`'s. */
export function appImagesPrefix(projectId: string, app: string): string {
  return `${projectRepositories(projectId)}${app}`;
}

/** A Stage's images: production's, every one under `azine/<projectId>/` (its Previews' among them); a Preview's, under `azine/<projectId>/preview/<name>/` (`imageRepository`), the `/` keeping out another Preview whose name starts the same. */
export function stageImagesPrefix(projectId: string, stage: Stage): string {
  return stage.kind === "production" ? projectRepositories(projectId) : `${previewRepositories(projectId)}${stage.name}/`;
}

/** The Project a destroy removes (or one App of): where its resources are, as `azine.json` names them. */
export type DestroyedProject = {
  subscription: string;
  resourceGroup: string;
  /** The Environment's full resource ID; absent, with the registry, for a Project of Function Apps alone. */
  environment?: string | undefined;
  registry?: string | undefined;
  /** A private registry's staging registry, as the Link names it; `<registry>stg` when it doesn't. */
  stagingRegistry?: string;
  /** Every App the Link lists, with the name of its own resource, a Container App or a Function App (`containerApp` in `azine.json`; the App's own name for a Link written by an older azine), the Target it runs on (the default when absent), and its kind (a job is a Container Apps Job): a whole destroy removes each. */
  apps: { name: string; resourceName: string; target?: TargetName | undefined; kind?: AppSort | undefined; sharesImages?: boolean | undefined }[];
  /** `destroy --app`: the one App removed, the others and the shared resources kept. */
  only?: string;
  /** The endpoints' subnet the Link names (`--endpoint-subnet`): someone else's, never deleted. */
  endpointSubnet?: string | undefined;
  /** The Function Apps' subnet the Link names (`--functions-subnet`): someone else's, never deleted. */
  functionsSubnet?: string | undefined;
  /** The Environment's subnet the Link names (`--subnet`): where azine looks for the Function Apps' subnet it made in that VNet once the Environment is gone. */
  subnet?: string | undefined;
  /** The `privatelink.azurecr.io` zone the Link names (`--dns-zone`), when the endpoint that would name it is gone. */
  dnsZone?: string | undefined;
  /** The Preview group `stages.preview` names: a whole destroy removes every Preview in it and the Preview identity, then the group when azine made it; `borrowed`: someone else made it, and it is kept. */
  preview?: { resourceGroup: string; borrowed: boolean } | undefined;
  /** azine.json's `ci`, once `ci init` ran: `previews` false with `ci.previews: "off"`. A whole destroy removes the CI setup with or without it; with it, a piece missing is "already gone". */
  ci?: { previews: boolean } | undefined;
  /** The Project's own tags, for the Job that purges a private registry. */
  tags?: ProjectTags | undefined;
};

const registryRef = z.object({
  id: z.string(),
  name: z.string(),
  loginServer: z.string().nullable(),
  /** In ABAC mode, as read for the Plan: a wipe there gives the login the repository rights it lacks. */
  abac: z.boolean().exactOptional(),
});

/** The destroy Plan: plain data, confirmed by the person or `--confirm`, then applied by the background driver. */
export const destroyPlanSchema = z.object({
  version: z.literal(1),
  operation: z.literal("destroy"),
  projectId: z.string(),
  /** The Stage the destroy removes. */
  stage: stageSchema,
  app: z.string(),
  subscription: z.string(),
  resourceGroup: z.string(),
  items: z.array(destroyItemSchema),
  gone: z.array(goneResourceSchema),
  /** The Project's registry, when it exists: the one its images are wiped from when it survives, unless it is private. */
  registry: registryRef.nullable(),
  /** A private registry's staging registry, which the Project's leftover images are wiped from instead (null when it is gone). */
  staging: registryRef.nullable().exactOptional(),
  /** The resource group, when Azure is still deleting it (an earlier destroy's one delete): the Plan is empty, and nothing is sent. */
  deleting: z.object({ id: z.string(), name: z.string() }).exactOptional(),
  /** The Apps whose resources and images the destroy removes: every App of the Project, or the one `destroy --app` names. */
  apps: z.array(z.string()).exactOptional(),
  /** The IDs of the Project's own Container Apps and Function Apps that a whole destroy leaves, as this checkout's azine.json doesn't list them: a registration one of them signs in with stays. */
  staying: z.array(z.string()).exactOptional(),
  /** `destroy --app`: the one App removed; the rest of the Project is kept. */
  only: z.string().exactOptional(),
  /** The Entra registrations the Apps' logins sign in with: deleted, or their redirect URIs for the Apps removed. */
  registrations: z.array(registrationDestroySchema).exactOptional(),
  /** The Previews' CI identity's `per-preview` sign-in grant: removed before the CI identities go. */
  signInGrants: z.array(signInGrantDestroySchema).exactOptional(),
  /** A Preview's removal: the redirect URIs it can't take off, known while planning (Graph refused the read, or a brought registration the login doesn't own); notice `redirect-uri-kept` names each. */
  redirectUrisKept: z.array(keptUriSchema).exactOptional(),
});

export type DestroyPlan = z.infer<typeof destroyPlanSchema>;

/** Whether the destroy changes anything in Azure: deletes or hands over something. */
export function destroyChangesAzure(plan: DestroyPlan): boolean {
  return plan.items.some((entry) => entry.action !== "keep") || (plan.registrations ?? []).some((row) => row.unproven === undefined) || (plan.signInGrants ?? []).length > 0;
}
