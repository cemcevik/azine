// Which build tools the registry a build in Azure pushes to lacks, for
// the Plan's `Build tools` row: a
// registry the Plan creates has none; one that exists is asked for each
// tool's pin-carrying tag on its own API (engine build-tools.ts). The
// engine's planInfrastructure puts the row in the Plan, before its rights
// check, which then asks for importImage there.
import { apiVersions, buildToolRepository, buildTools, registry } from "@azine/engine";

import { RegistryClient } from "./registry.ts";

import type { ArmClient, BuildTool, CloudProfile, Fetch, PlanOptions, TokenCredential } from "@azine/engine";

/** What reading a registry for its build tools needs. */
export type ToolsReader = { arm: ArmClient; cloud: CloudProfile; credential: TokenCredential; fetch: Fetch };

/** The build tools the registry at `id` lacks; all of them when it doesn't exist yet. */
async function missingBuildTools(reader: ToolsReader, id: string, exists: boolean): Promise<BuildTool["name"][]> {
  const names = buildTools.map((tool) => tool.name);

  if (!exists) return names;

  const found = await reader.arm.get(id, apiVersions.registry, registry);
  const loginServer = found?.properties?.loginServer;

  if (found === null || loginServer === undefined) return names;

  const client = new RegistryClient(loginServer, reader.cloud, reader.credential, reader.fetch, "deploy");
  const refreshToken = await client.refreshToken();
  const present = await Promise.all(buildTools.map(async (tool) => (await client.digestOf(refreshToken, buildToolRepository(tool), tool.tag)) !== null));

  return names.filter((_name, index) => present[index] !== true);
}

/** How a deploy's Plan builds in Azure: the build tools an existing registry lacks read on its own API (planInfrastructure inserts the row). */
export function remoteBuildPlan(reader: ToolsReader): Required<Pick<PlanOptions, "remoteBuild">> {
  return { remoteBuild: { missingTools: ({ id, exists }) => missingBuildTools(reader, id, exists) } };
}
