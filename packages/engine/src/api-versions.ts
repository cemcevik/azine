// The api-versions azine sends, apart from the Plan (infrastructure.ts), so
// a Target's module reads them without reaching the Targets. A leaf beside
// arm/resources.ts: rights.ts, endpoints.ts and the modules they load read
// it, so it imports none of them.

import { microsoftAppApiVersion, networkApiVersion } from "./arm/resources.ts";

/** api-versions azine sends for each kind, written against ARM's REST reference for that version. */
export const apiVersions = {
  resourceGroup: "2021-04-01",
  provider: "2021-04-01",
  location: "2022-12-01",
  subscription: "2022-12-01",
  policyAssignment: "2022-06-01",
  // A login's permissions at a scope; role definitions are read and written with it too.
  permissions: "2022-04-01",
  workspace: "2023-09-01",
  sharedKeys: "2020-08-01",
  // The first stable version with environmentMode, which a new Environment sets.
  environment: "2026-07-01",
  // The oldest GA version with roleAssignmentMode, which a new registry sets.
  registry: "2025-11-01",
  identity: "2023-01-31",
  roleAssignment: "2022-04-01",
  virtualNetwork: networkApiVersion,
  // Private DNS zones, their links and records.
  privateDns: "2020-06-01",
  containerApp: microsoftAppApiVersion,
  job: microsoftAppApiVersion,
  // A Function App's plan and site, and its storage account (real Azure, 2026-11-18).
  web: "2024-11-01",
  // The regions a Flex Consumption plan can go to, as `az functionapp list-flexconsumption-locations` reads them (Learn, "List Geo Regions", 2025-05-01).
  geoRegions: "2025-05-01",
  storage: "2024-01-01",
} as const;
