// Azure's built-in roles azine gives, asks for or reads: each one's name
// and ID written once. A leaf module, importing nothing, so rights.ts and
// registry-access.ts both read it with no cycle between them. Each name
// and ID is Azure's built-in role definition; a role whose comment cites
// Learn was checked against that page.

/** A built-in role azine gives or asks for: its name, as `needed[]` and the portal show it, and its ID. */
export type BuiltInRole = { name: string; id: string };

/** The roles by name. */
export const builtInRole = {
  /** AcrPull: pulls from a registry in the classic mode (Learn, "Azure built-in roles for Containers", read 2026-11-16). */
  acrPull: { name: "AcrPull", id: "7f951dda-4ed3-4680-a7ca-43fe172d538d" },
  /** Reader: a Project's identity holds it on another Project's Environment it runs in, the record that it uses it (Learn, "Azure built-in roles for General"). */
  reader: { name: "Reader", id: "acdd72a7-3385-48ef-bd42-f606fba81ae7" },
  /** Storage Blob Data Owner: the identity's one role on its account, enough for the deployment container and `AzureWebJobsStorage`. */
  blobDataOwner: { name: "Storage Blob Data Owner", id: "b7e6dc6d-f1e8-4753-8033-0f276bb0955b" },
  /** AcrDelete: `Microsoft.ContainerRegistry/registries/artifacts/delete` (Learn, "Azure built-in roles for Containers", read 2026-11-16). */
  acrDelete: { name: "AcrDelete", id: "c2f4ef07-c644-48eb-af81-4b1b4947fb11" },
  /** AcrPush: pulls and pushes on a classic registry. */
  acrPush: { name: "AcrPush", id: "8311e382-0749-4cb8-b61a-304f252e45ec" },
  /** Container Registry Repository Reader: pulls and reads metadata, the repository data actions only. */
  repositoryReader: { name: "Container Registry Repository Reader", id: "b93aa761-3e63-49ed-ac28-beffa264f7ac" },
  /** Container Registry Repository Writer: Reader's actions plus pushing. */
  repositoryWriter: { name: "Container Registry Repository Writer", id: "2a1e307c-b015-4ebd-883e-5b7698a07328" },
  /** Container Registry Repository Contributor: Reader's actions plus pushing and deleting. */
  repositoryContributor: { name: "Container Registry Repository Contributor", id: "2efddaa5-3f1f-4df3-97df-af3f13818f4c" },
  /** Container Registry Repository Catalog Lister: lists every repository in the registry (`_catalog`), which no repository role gives; it takes no condition (Learn, ABAC page). */
  catalogLister: { name: "Container Registry Repository Catalog Lister", id: "bfdb9389-c9a5-478a-bb2f-ba9ca092c3c7" },
  /** Container Registry Data Importer and Data Reader: `importImage`, reading the registry and pulling; import is a control-plane action in both modes. */
  dataImporter: { name: "Container Registry Data Importer and Data Reader", id: "577a9874-89fd-4f24-9dbd-b5034d0ad23a" },
  /** Container Apps Operator: joining an Environment and reading it, what a Preview's Container App needs of production's Environment. */
  containerAppsOperator: { name: "Container Apps Operator", id: "f3bd1b5c-91fa-40e7-afe7-0c11d331232c" },
} as const satisfies Record<string, BuiltInRole>;


/** The repository data actions a role holds, without `Microsoft.ContainerRegistry/registries/repositories/`, in Learn's order. */
const repositoryActions = {
  read: ["content/read", "metadata/read"],
  writeAndDelete: ["content/write", "metadata/write", "content/delete", "metadata/delete"],
} as const;

/** The repository data actions Repository Reader holds: a condition narrowing it negates each. */
export const repositoryReadActions: readonly string[] = repositoryActions.read;

/** The repository data actions Repository Contributor holds beyond Reader's, its writes and its deletes. */
export const repositoryWriteAndDeleteActions: readonly string[] = repositoryActions.writeAndDelete;

/** The full repository data action for one of the short names above. */
export function repositoryAction(action: string): string {
  return `Microsoft.ContainerRegistry/registries/repositories/${action}`;
}

/** The data action listing a registry's repositories, the Catalog Lister's only one (az role definition list, 2026-11-29). */
export const catalogListAction = "Microsoft.ContainerRegistry/registries/catalog/read";

/** The data action that pushes to a repository in ABAC mode: `registries/push/write` gives nothing there. */
export const repositoryWriteDataAction = repositoryAction("content/write");

/** The data action that deletes a repository's images in ABAC mode: `registries/artifacts/delete` gives nothing there. */
export const repositoryDeleteDataAction = repositoryAction("content/delete");

/** A built-in role by its ID, in any case; undefined for one azine doesn't know. */
export function builtInRoleById(id: string): BuiltInRole | undefined {
  return Object.values(builtInRole).find((role) => role.id.toLowerCase() === id.toLowerCase());
}

/** A built-in role's name as a Plan's row says it, a deploy's or CI's: without "Container Registry ", so `Repository Reader`, `AcrPull`. */
export function shortRoleName(name: string): string {
  return name.replace(/^Container Registry /, "");
}

/** The role GUID a `roleDefinitionId` ends in, lowercased: `/subscriptions/…/roleDefinitions/<guid>` or the bare GUID. */
export function roleGuid(roleDefinitionId: string): string {
  return (roleDefinitionId.split("/").at(-1) ?? "").toLowerCase();
}
