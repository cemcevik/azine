import { stableGuid } from "./names.ts";
import { projectRepositories } from "./stage.ts";

import { apiVersions } from "./api-versions.ts";
import { nameOf, roleAssignment, within } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";
import { isLoginGrant } from "./plan.ts";
import { assignmentScope, grantRefused } from "./role-refusal.ts";
import { builtInRole, builtInRoleById, repositoryAction, repositoryReadActions, repositoryWriteAndDeleteActions, shortRoleName } from "./roles.ts";

import type { ArmClient, LoginPrincipal } from "./arm/client.ts";
import type { RoleAssignmentBody } from "./arm/resources.ts";
import type { Plan, PlanItem } from "./plan.ts";
import type { BuiltInRole } from "./roles.ts";
import type { Stage } from "./stage.ts";
import type { Operation } from "./next-step.ts";

// Who may do what in a registry. A registry azine
// makes starts in ABAC mode, where only repository roles give pulls, pushes
// and deletes, each narrowed by a condition to the repositories under one
// prefix; a registry someone else made keeps whichever mode it is in, and
// in the classic one today's registry-wide roles still apply. Which roles a
// principal needs is decided here by the registry's mode as Azure answers
// it, never by who made it. Every answer was observed on Azure on
// 2026-11-29. Data and functions, and the writes giving those roles.

/** A registry's mode as ARM names it (`properties.roleAssignmentMode`, api-version 2025-11-01). */
export const abacMode = "AbacRepositoryPermissions";

/** Whether a registry as ARM answers it is in ABAC mode: absent (an older api-version, or a registry made before the field) is the classic mode. */
export function isAbacRegistry(registry: { properties?: { roleAssignmentMode?: string | null | undefined } | null | undefined } | null | undefined): boolean {
  return registry?.properties?.roleAssignmentMode?.toLowerCase() === abacMode.toLowerCase();
}

/**
 * Whether a deploy to `stage` may run an image already in `registry` under
 * its tag instead of building: a Preview may, and so may production in a
 * registry in ABAC mode, where the Previews' CI pushes only under
 * `azine/<projectId>/preview/`. In the classic mode their AcrPush reaches
 * production's repositories too, so a pull request could plant the image
 * production runs next: production always builds and pushes there, and runs
 * the digest its push left.
 */
export function reusesImages(stage: Stage, registry: Parameters<typeof isAbacRegistry>[0]): boolean {
  return stage.kind !== "production" || isAbacRegistry(registry);
}

/**
 * Whether a build for `stage` may read and write the registry build cache
 * beside its image in `registry` (`<repository>:buildcache`): a Preview's
 * may, and so may production's in a registry in ABAC mode, where the
 * Previews' CI writes only under `azine/<projectId>/preview/`. In the
 * classic mode their AcrPush reaches production's cache reference too, so a
 * pull request could write the layers production's next build takes from it:
 * production there builds with no registry cache, reading none and writing
 * none. The same condition as `reusesImages`, by the registry's mode alone:
 * not by azine.json's `ci.registryWidePush`, which a registry-wide AcrPush
 * given outside azine never sets.
 */
export function usesRegistryCache(stage: Stage, registry: Parameters<typeof isAbacRegistry>[0]): boolean {
  return stage.kind !== "production" || isAbacRegistry(registry);
}

/**
 * A registry named by its ID that isn't there: one someone made, which
 * azine never makes, whose mode can't be read either; a deploy's and CI's
 * reading's error alike.
 */
export function registryByIdNotFound(id: string): AzineError {
  return new AzineError("REGISTRY_NOT_FOUND", `The registry ${id} doesn't exist; a registry named by its ID is one someone made, and azine won't make it; nothing was changed`, {
    next: { kind: "registry-id-not-found" },
    details: { registry: id },
  });
}

/** The prefix of the build tools a build pulls (build-tools.ts, `buildToolsPrefix`): a pusher in an ABAC registry also reads there. */
const buildToolsRepositories = "azine/build-tools/";

/** The condition version a repository condition names. */
export const repositoryConditionVersion = "2.0";

/**
 * A repository condition: the prefixes a repository role
 * reads under, and those it writes and deletes under (none for Repository
 * Reader). Built as this value, written by `conditionText` alone, and read
 * back from Azure's text by `readCondition`.
 */
type RepositoryCondition = { reads: readonly string[]; writes: readonly string[] };

/**
 * Repository Contributor's condition for a pusher:
 * reads under any of `prefixes` or the build tools, writes and deletes
 * under `prefixes` alone. Several prefixes, one per Project the login
 * pushes to, because Azure holds one assignment per role, scope and
 * principal.
 */
export function pushCondition(prefixes: readonly string[]): RepositoryCondition {
  return { reads: [...prefixes, buildToolsRepositories], writes: prefixes };
}

const nameIs = (prefix: string): string => `@Request[Microsoft.ContainerRegistry/registries/repositories:name] StringStartsWithIgnoreCase '${prefix}'`;
const notAny = (actions: readonly string[]): string => actions.map((action) => `!(ActionMatches{'${repositoryAction(action)}'})`).join(" AND ");
const clause = (actions: readonly string[], prefixes: readonly string[]): string => `((${notAny(actions)}) OR (${prefixes.map(nameIs).join(" OR ")}))`;
const samePrefixes = (one: readonly string[], other: readonly string[]): boolean => one.length === other.length && one.every((prefix, at) => prefix === other[at]);

/**
 * A condition's text in Learn's form as Azure stored it:
 * each data action of the role negated, or the repository's name starting
 * with a prefix; a data action left out would apply registry-wide. Reads
 * alone negate the two reads (Repository Reader's); reads and writes under
 * the same prefixes are one clause negating all six (Repository
 * Contributor on those alone, the purge Job's); otherwise two clauses,
 * reads under `reads` and writes and deletes under `writes`, which Azure
 * took verbatim and honoured both halves of (observed 2026-11-29).
 */
export function conditionText(condition: RepositoryCondition): string {
  if (condition.writes.length === 0) return clause(repositoryReadActions, condition.reads);

  if (samePrefixes(condition.reads, condition.writes)) return clause([...repositoryReadActions, ...repositoryWriteAndDeleteActions], condition.writes);

  return `${clause(repositoryReadActions, condition.reads)} AND ${clause(repositoryWriteAndDeleteActions, condition.writes)}`;
}

/**
 * A condition's text as Azure has it, read back (`conditionText`'s forms,
 * or another's naming prefixes the same way): the prefixes named after the
 * first write action are its writes, those before it its reads (the same
 * as the writes in the one-clause form); with no write action, all are
 * reads. Null for no condition (every repository), undefined for one
 * naming no prefix where it would (after its write action, if any).
 */
export function readCondition(text: string | null | undefined): RepositoryCondition | null | undefined {
  if (text === null || text === undefined || text === "") return null;

  const prefixes = (part: string) => [...part.matchAll(/StringStartsWithIgnoreCase '([^']*)'/gi)].map((match) => match[1] ?? "");
  const write = text.indexOf("content/write");
  const before = prefixes(write === -1 ? text : text.slice(0, write));
  const after = write === -1 ? [] : prefixes(text.slice(write));

  // A write action with no prefix after it: writes azine can't tell, so it reaches none azine can name.
  if ((write === -1 ? before : after).length === 0) return undefined;

  return { reads: before.length === 0 ? after : before, writes: after };
}

/**
 * The prefixes a condition's text narrows to: its writes', else its reads'
 * (`readCondition`); null for no condition (every repository), undefined
 * for a condition naming none.
 */
export function conditionPrefixes(text: string | null | undefined): readonly string[] | null | undefined {
  const condition = readCondition(text);

  if (condition === null || condition === undefined) return condition;

  return condition.writes.length > 0 ? condition.writes : condition.reads;
}

/** Whether an assignment's condition lets it reach the repositories under `wanted` (a prefix or a repository): none does, one of its prefixes that `wanted` starts with does. */
export function conditionCovers(condition: string | null | undefined, wanted: string): boolean {
  const prefixes = conditionPrefixes(condition);

  if (prefixes === null) return true;

  return prefixes !== undefined && prefixes.some((prefix) => wanted.toLowerCase().startsWith(prefix.toLowerCase()));
}

/** A role azine gives in a registry: which, and the condition narrowing it (null: none). */
export type RegistryGrant = { role: BuiltInRole; condition: RepositoryCondition | null };

/** A grant's condition as the text an assignment's body carries; null for none. */
export function grantCondition(grant: RegistryGrant): string | null {
  return grant.condition === null ? null : conditionText(grant.condition);
}

/**
 * What an App's identity is given to pull: Repository Reader on the
 * Project's repositories in ABAC mode, where AcrPull isn't honoured, else
 * AcrPull. Project-wide, not the App's repository
 * alone: a job built from another App's image pulls that App's.
 */
export function pullGrant(abac: boolean, projectId: string): RegistryGrant {
  return abac ? { role: builtInRole.repositoryReader, condition: { reads: [projectRepositories(projectId)], writes: [] } } : { role: builtInRole.acrPull, condition: null };
}

/** What a pusher is given in an ABAC registry: Repository Contributor under `prefixes` (each Project's repositories it pushes to, or its Previews'), reading the build tools too. */
export function pushGrant(...prefixes: readonly string[]): RegistryGrant {
  return { role: builtInRole.repositoryContributor, condition: pushCondition(prefixes) };
}

/** What a pusher is given beside it, to list the repositories destroy, `preview rm` and `preview prune` read: the Catalog Lister, unconditioned. */
export const listGrant: RegistryGrant = { role: builtInRole.catalogLister, condition: null };

/** The ID azine gives a grant: of the scope, the principal and the role, never the condition, since Azure holds one assignment per role, scope and principal whatever its condition; a login's grant for a second Project rewrites the first's condition. */
export async function grantId(scope: string, principal: string, grant: RegistryGrant): Promise<string> {
  return `${scope}/providers/Microsoft.Authorization/roleAssignments/${await stableGuid(`${scope}|${principal}|${grant.role.id}`.toLowerCase())}`;
}

/** A grant's row in a Plan: its role's short name (`shortRoleName`). */
export function grantRowName(grant: RegistryGrant): string {
  return shortRoleName(grant.role.name);
}

/** A repository condition's fields on an assignment's body. */
export function conditionOf(assignment: PlanItem): { condition?: string; conditionVersion?: string } {
  const condition = assignment.grant?.condition;

  return condition === undefined || condition === "" ? {} : { condition, conditionVersion: repositoryConditionVersion };
}

/** Sends a role assignment; one Azure already has under another name counts as done. */
export async function putGrant(arm: ArmClient, assignment: PlanItem, properties: RoleAssignmentBody["properties"], principal: string): Promise<void> {
  await arm.put(assignment.id, apiVersions.roleAssignment, { properties }, roleAssignment).catch((error: Error) => {
    if (error instanceof AzineError && error.details?.azureCode === "RoleAssignmentExists") return;

    // The role's full name, as the portal and needed[] show it; a row named by it shortens it (grantRowName).
    const role = builtInRoleById(assignment.grant?.role ?? "")?.name ?? assignment.name;

    throw grantRefused(error, { role, principal, scope: assignmentScope(assignment.id), operation: "deploy" });
  });
}

/** Whether the Plan makes or changes `item` as one of the login's own rows in a registry in ABAC mode: pushing, and listing the catalog. */
function writesLoginGrant(item: PlanItem): boolean {
  return isLoginGrant(item.kind) && (item.action === "create" || item.action === "update");
}

/** AUTH_REQUIRED's hint for a login changed since the Plan; off a terminal the CLI gives an agent its own sign-in hint in its place. */
export const signInAgainHint = "sign in again and run the same command again";

/**
 * Gives the login its Plan's `push-grant` and `list-grant` (in a registry in
 * ABAC mode), the ones the Plan makes or changes: the push grant gains the
 * Project's prefix (`widenPushGrant`). Each names the login's principal type
 * as its token tells it, a person's or a service principal's: a grant naming
 * none is refused under Learn's delegation condition on the principal type
 * (observed). The Plan has these rows only when the login's token named its
 * object ID (`pushInput`), so a token naming none here is a login changed
 * since the Plan: refused with AUTH_REQUIRED rather than guessing its type.
 */
export async function grantPush(arm: ArmClient, plan: Pick<Plan, "items" | "subscription" | "projectId">, run: (entry: PlanItem, work: () => Promise<void>) => Promise<void>): Promise<void> {
  const entries = plan.items.filter(writesLoginGrant);

  if (entries.length === 0) return;

  const signedIn = await arm.login();

  if (signedIn === null) throw new AzineError("AUTH_REQUIRED", "The login's token names no object ID, so azine can't give it the push grant the Plan names", { hint: signInAgainHint });

  const { principalType } = signedIn;

  for (const entry of entries) {
    const principal = entry.grant?.principal;

    if (principal === undefined) continue;

    const roleDefinitionId = `/subscriptions/${plan.subscription}/providers/Microsoft.Authorization/roleDefinitions/${entry.grant?.role ?? ""}`;

    await run(entry, () =>
      entry.kind === "push-grant"
        ? widenPushGrant(arm, { id: entry.id, roleDefinitionId, principal, principalType, prefix: projectRepositories(plan.projectId), operation: "deploy" })
        : putGrant(arm, entry, { roleDefinitionId, principalId: principal, principalType, ...conditionOf(entry) }, "your login"),
    );
  }
}

/**
 * Whether the Plan gives the login, or widens, a grant in the registry at
 * `registryId`: the registry may then refuse the login for a while
 * (`granted` on the image step's target).
 */
export function grantsLoginIn(plan: Pick<Plan, "items">, registryId: string): boolean {
  return plan.items.some((item) => writesLoginGrant(item) && within(item.id, registryId));
}

/** How often a push grant's rewrite is read back and tried again when another deploy rewrote it meanwhile: re-read and retry. */
const rewriteAttempts = 3;

/** The login's push grant at azine's ID: where, as which role, for whom and the principal type it is (`ArmClient.login`), the prefix a deploy adds or a destroy takes out, and the command a refusal names. */
export type PushGrantEdit = { id: string; roleDefinitionId: string; principal: string; principalType: LoginPrincipal["principalType"]; prefix: string; operation: Operation };

/** The prefixes azine's push grant at `id` names as Azure has it now; null when it isn't there. */
async function grantedPrefixes(arm: ArmClient, id: string): Promise<readonly string[] | null> {
  const found = await arm.get(id, apiVersions.roleAssignment, roleAssignment);

  return found === null ? null : (conditionPrefixes(found.properties.condition) ?? []);
}

const samePrefix = (prefix: string) => (other: string) => other.toLowerCase() === prefix.toLowerCase();

/**
 * Adds `edit.prefix` to the login's one push grant in a registry, making it
 * when there is none: Azure holds one Repository
 * Contributor per login and registry and takes a rewrite of its condition
 * in place. Read, add, write, read back; a prefix another deploy's rewrite
 * dropped meanwhile is added again, up to `rewriteAttempts` times. Whether
 * a prefix it added itself took is all it checks: the last write wins, as
 * Azure offers no conditional write on a role assignment. A prefix still
 * missing when read back after the last try fails retryable
 * AZURE_OPERATION_FAILED, not later at the push
 * with a rights error naming no cause.
 */
export async function widenPushGrant(arm: ArmClient, edit: PushGrantEdit): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const before = (await grantedPrefixes(arm, edit.id)) ?? [];

    if (before.some(samePrefix(edit.prefix))) return;

    if (attempt === rewriteAttempts) throw lostRaces(edit, `kept losing ${edit.prefix} to another deploy's rewrite (${rewriteAttempts} tries), so the push would be refused`);

    await writePushGrant(arm, edit, [...before, edit.prefix]);
  }
}

/** Every try at rewriting the push grant at `edit.id` undone by another writer: running the command again is the fix. */
function lostRaces(edit: PushGrantEdit, what: string): AzineError {
  const scope = assignmentScope(edit.id);

  return new AzineError("AZURE_OPERATION_FAILED", `Your login's push grant on ${nameOf(scope)} ${what}`, { retryable: true, next: { kind: "run-again", operation: edit.operation }, details: { scope, prefix: edit.prefix } });
}

/**
 * Takes `edit.prefix` out of the login's push grant, deleting the grant
 * when it was the last; read back and tried again as
 * `widenPushGrant` does, and failing as it does when the prefix is still
 * there after the last try. A grant that isn't there is done.
 */
export async function narrowPushGrant(arm: ArmClient, edit: Omit<PushGrantEdit, "operation">): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const before = await grantedPrefixes(arm, edit.id);

    if (before === null || !before.some(samePrefix(edit.prefix))) return;

    if (attempt === rewriteAttempts) throw lostRaces({ ...edit, operation: "destroy" }, `kept getting ${edit.prefix} back from another deploy's rewrite (${rewriteAttempts} tries)`);

    const left = before.filter((prefix) => !samePrefix(edit.prefix)(prefix));

    if (left.length === 0) {
      await arm.delete(edit.id, apiVersions.roleAssignment);

      return;
    }

    await writePushGrant(arm, { ...edit, operation: "destroy" }, left);
  }
}

/**
 * Writes the push grant naming `prefixes`. A 409 is the login's own
 * Repository Contributor in the registry under another name, which doesn't
 * reach the prefix (else the Plan kept it): azine never rewrites one it
 * didn't make, so it says so.
 */
async function writePushGrant(arm: ArmClient, edit: PushGrantEdit, prefixes: readonly string[]): Promise<void> {
  const properties = { roleDefinitionId: edit.roleDefinitionId, principalId: edit.principal, principalType: edit.principalType, condition: conditionText(pushCondition(prefixes)), conditionVersion: repositoryConditionVersion };
  const scope = assignmentScope(edit.id);
  const role = builtInRole.repositoryContributor.name;

  await arm.put(edit.id, apiVersions.roleAssignment, { properties }, roleAssignment).catch((error: Error) => {
    if (error instanceof AzineError && error.details?.azureCode === "RoleAssignmentExists") {
      throw new AzineError("PERMISSION_DENIED", `Your login already holds ${role} on ${nameOf(scope)} under another assignment, which doesn't reach ${edit.prefix}; Azure allows one per login and registry`, {
        next: { kind: "widen-push-grant", role, prefix: edit.prefix, operation: edit.operation },
        details: { role, principal: "your login", scope, prefix: edit.prefix, ...error.details },
        cause: error,
      });
    }

    throw grantRefused(error, { role, principal: "your login", scope, operation: edit.operation });
  });
}
