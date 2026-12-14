import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { tagsOnly } from "./arm/resources.ts";
import { roleDefinitionApiVersion } from "./ci-apply.ts";
import { anyRepository, ciSetup } from "./ci-setup.ts";
import { whenRefused } from "./errors.ts";

import type { ArmClient } from "./arm/client.ts";
import type { CiPlace } from "./ci-setup.ts";
import type { DestroyInput } from "./destroy.ts";

// What `destroy` removes of `ci init`'s setup: both CI identities (their
// trust rules go with them), the CI role's assignments and the built-in
// roles given outside their groups, then the CI role's definition. They
// are found by the IDs `ci init` gives them (ci-setup.ts), all fixed from
// the Project ID, so an azine.json that lost its `ci` still finds them.

/**
 * Which pieces `ci init` made, by azine.json's `ci` (null without one):
 * `previews` false with `ci.previews: "off"`. A piece missing that was made
 * is "already gone"; one never made has no row.
 */
type CiExpected = { previews: boolean } | null;

/**
 * One read's result as the diff takes it: null when it is gone, undefined
 * when it has no row (never made, or not this login's to read where
 * azine.json doesn't say it was made), and for a piece made that the login
 * can't read, a row kept saying so: a refused read is never taken as gone.
 */
async function read(arm: ArmClient, id: string, apiVersion: string, made: boolean): Promise<Pick<DestroyInput, "existing" | "refused"> | undefined> {
  const answer = await whenRefused(arm.get(id, apiVersion, tagsOnly), "refused" as const);

  if (answer === "refused") return made ? { existing: { tags: {} }, refused: "read" } : undefined;

  if (answer === null) return made ? { existing: null } : undefined;

  return { existing: { tags: answer.tags ?? {} } };
}

/**
 * The destroy's inputs for the Project's CI: each identity's CI role
 * assignment and its CI grants, then the CI identities, then the CI role,
 * read and deleted at the group it was PUT at (a login with a role on the
 * groups alone may read it there). The diff puts them first, in that order,
 * so a destroy stopped midway leaves no role still assigned. A role with an
 * assignment the login can't read stays with it: Azure refuses a role's
 * delete while an assignment names it.
 */
export async function ciDestroyInputs(arm: ArmClient, place: Omit<CiPlace, "location">, expected: CiExpected): Promise<DestroyInput[]> {
  const setup = await ciSetup({ ...place, location: "" }, anyRepository);
  const made = (stage: "production" | "preview") => expected !== null && (stage === "production" || expected.previews);
  const identityNames = new Map(setup.identities.map((identity) => [identity.stage, identity.name]));
  const ciRole = setup.role.putAt;

  // `of`: the role an assignment names, by the ID its row has.
  const wanted: { input: Omit<DestroyInput, "existing">; made: boolean; apiVersion: string; of?: string }[] = [
    ...setup.identities.map((identity) => ({ input: { kind: "ci-assignment", id: identity.assignment.id, name: `CI role → ${identity.name}` } as const, made: made(identity.stage), apiVersion: apiVersions.roleAssignment, of: ciRole })),
    ...setup.grants.map((grant) => ({ input: { kind: "ci-assignment", id: grant.id, name: `${grant.role.name} → ${identityNames.get(grant.stage) ?? ""}` } as const, made: made(grant.stage), apiVersion: apiVersions.roleAssignment })),
    ...setup.identities.map((identity) => ({ input: { kind: "ci-identity", id: identity.id, name: identity.name } as const, made: made(identity.stage), apiVersion: apiVersions.identity })),
    { input: { kind: "ci-role", id: ciRole, name: setup.role.name }, made: made("production"), apiVersion: roleDefinitionApiVersion },
  ];

  const found = await Promise.all(
    wanted.map(async (entry) => {
      const answer = await read(arm, entry.input.id, entry.apiVersion, entry.made);

      return answer === undefined ? null : { input: { ...entry.input, ...answer }, of: entry.of };
    }),
  );

  const unread = new Set(found.flatMap((entry) => (entry?.input.refused === "read" && entry.of !== undefined ? [entry.of] : [])));

  return found.flatMap((entry) => {
    if (entry === null) return [];

    const { input } = entry;

    return input.kind === "ci-role" && input.existing !== null && input.refused === undefined && unread.has(input.id) ? [{ ...input, refused: "assignments" as const }] : [input];
  });
}

const principalRead = z.object({ properties: z.object({ principalId: z.string() }) });

/**
 * The Previews' CI identity, its name and principal (its service principal's
 * object ID), for the sign-in grant's removal; null when there is none, or
 * this login may not read it.
 */
export async function ciPreviewsPrincipal(arm: ArmClient, place: Omit<CiPlace, "location">): Promise<{ name: string; principalId: string } | null> {
  const setup = await ciSetup({ ...place, location: "" }, anyRepository);
  const identity = setup.identities.find((entry) => entry.stage === "preview");

  if (identity === undefined) return null;

  const found = await whenRefused(arm.get(identity.id, apiVersions.identity, principalRead), null);

  return found === null ? null : { name: identity.name, principalId: found.properties.principalId };
}
