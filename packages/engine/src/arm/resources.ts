import { z } from "zod";

// Each resource kind's response, parsed at the boundary. Only the fields
// azine reads; ARM's others are dropped. Request bodies follow ARM's REST
// reference for the api-version their caller sends.

const tags = z.record(z.string(), z.string());

/** A resource read for its tags alone, whatever its kind. */
export const tagsOnly = z.object({ tags: tags.nullish() });

export const resourceGroup = z.object({
  id: z.string(),
  name: z.string(),
  location: z.string(),
  tags: tags.nullish(),
  properties: z.object({ provisioningState: z.string() }).optional(),
});

export type ResourceGroup = z.infer<typeof resourceGroup>;

const permission = z.object({
  actions: z.array(z.string()),
  notActions: z.array(z.string()),
  dataActions: z.array(z.string()).optional(),
  notDataActions: z.array(z.string()).optional(),
});

export const roleDefinition = z.object({
  id: z.string(),
  name: z.string(),
  properties: z.object({
    roleName: z.string(),
    type: z.string(),
    permissions: z.array(permission),
  }),
});

export type RoleDefinition = z.infer<typeof roleDefinition>;

export const roleAssignment = z.object({
  id: z.string(),
  name: z.string(),
  properties: z.object({
    roleDefinitionId: z.string(),
    principalId: z.string(),
    principalType: z.string().optional(),
    scope: z.string(),
    /** When it was made (ISO 8601): the earliest assignment on a Shared resource names its next owner. */
    createdOn: z.string().nullish(),
    /** azine writes the identity's resource ID here: a login that can't list the identity can still look it up. */
    description: z.string().nullish(),
    /** A condition narrowing it (ABAC: a repository role to the repositories under a prefix); none on most. */
    condition: z.string().nullish(),
  }),
});

export type RoleAssignment = z.infer<typeof roleAssignment>;

export type RoleAssignmentBody = {
  properties: { roleDefinitionId: string; principalId: string; principalType?: string; description?: string; condition?: string; conditionVersion?: string };
};

/** What the caller may do at a scope (`Microsoft.Authorization/permissions`). */
export const permissions = z.object({ value: z.array(permission) });

export type Permissions = z.infer<typeof permissions>;

/** A subscription the login can see (`GET /subscriptions`). */
export const subscription = z.object({
  subscriptionId: z.string(),
  displayName: z.string(),
  tenantId: z.string(),
  state: z.string(),
});

export type Subscription = z.infer<typeof subscription>;

/** A subscription's resource provider (`GET /subscriptions/<id>/providers/<namespace>`), with the regions of each resource type. */
export const provider = z.object({
  namespace: z.string(),
  registrationState: z.string(),
  resourceTypes: z.array(z.object({ resourceType: z.string(), locations: z.array(z.string()) })).optional(),
});

/** A region the subscription can use (`GET /subscriptions/<id>/locations`). */
export const location = z.object({ name: z.string(), displayName: z.string() });

/**
 * A region an App Service SKU runs in (`GET /subscriptions/<id>/providers/Microsoft.Web/geoRegions?sku=<sku>`): its
 * resource name, and its display name when given; Learn, "List Geo Regions" (api-version 2025-05-01) marks neither required.
 */
export const geoRegion = z.object({ name: z.string(), properties: z.object({ displayName: z.string().nullish() }).nullish() });

/** A policy assignment: the definition or initiative it assigns, its parameters, and where it doesn't hold or holds otherwise. */
export const policyAssignment = z.object({
  id: z.string(),
  properties: z.object({
    policyDefinitionId: z.string(),
    enforcementMode: z.string().optional(),
    parameters: z.record(z.string(), z.object({ value: z.json() })).nullish(),
    notScopes: z.array(z.string()).nullish(),
    resourceSelectors: z.array(z.json()).nullish(),
    overrides: z.array(z.json()).nullish(),
  }),
});

const trackedResource = {
  id: z.string(),
  name: z.string(),
  location: z.string(),
  tags: tags.nullish(),
};

/** A Log Analytics workspace; `customerId` is the workspace ID an Environment sends its logs to. */
export const workspace = z.object({
  ...trackedResource,
  properties: z.object({ customerId: z.string().optional(), provisioningState: z.string().optional() }).optional(),
});

export type Workspace = z.infer<typeof workspace>;

/** A Log Analytics workspace's keys (`POST …/sharedKeys`); never logged or printed. */
export const sharedKeys = z.object({ primarySharedKey: z.string() });

/** A Container Apps Environment; `vnetConfiguration.internal` makes it private, reachable only inside its virtual network. */
export const managedEnvironment = z.object({
  ...trackedResource,
  properties: z
    .object({
      provisioningState: z.string().optional(),
      defaultDomain: z.string().optional(),
      vnetConfiguration: z.object({ internal: z.boolean().nullish(), infrastructureSubnetId: z.string().nullish() }).nullish(),
      /** `WorkloadProfiles`, `ConsumptionOnly`, `Express`…; absent before 2026-03-02-preview. */
      environmentMode: z.string().nullish(),
      /** Why its provisioning failed, such as `RequestDisallowedByPolicy` (observed 2026-12-27). */
      deploymentErrors: z.string().nullish().catch(null),
      /** The group Azure makes for a VNet Environment's own parts. */
      infrastructureResourceGroup: z.string().nullish(),
      /** Where its logs go: `customerId` is a Log Analytics workspace's. */
      appLogsConfiguration: z.object({ logAnalyticsConfiguration: z.object({ customerId: z.string().nullish() }).nullish() }).nullish(),
    })
    .optional(),
});

/** Why azine doesn't deploy to an Express Environment, as every message about one says it. */
export const expressReason = "an Express App keeps a single revision, and later azine features need a standard (workload profiles) Environment";

/** Whether an Environment is Express, which azine doesn't deploy to (`expressReason`). */
export function isExpressEnvironment(environment: { properties?: { environmentMode?: string | null | undefined } | undefined }): boolean {
  return environment.properties?.environmentMode?.toLowerCase() === "express";
}

export type ManagedEnvironment = z.infer<typeof managedEnvironment>;

/** A VNet: its range, and each peering's remote VNet and address space (Learn, "Virtual Networks - List All": VirtualNetwork and VirtualNetworkPeering, read 2026-11-11). */
export const virtualNetwork = z.object({
  ...trackedResource,
  properties: z
    .object({
      provisioningState: z.string().optional(),
      addressSpace: z.object({ addressPrefixes: z.array(z.string()).nullish() }).nullish(),
      /** The DNS servers the VNet's machines ask; none (Azure's own) unless someone set them (Learn, "Virtual Networks - Get": DhcpOptions). */
      dhcpOptions: z.object({ dnsServers: z.array(z.string()).nullish() }).nullish(),
      /** Its subnets, by name and range. */
      subnets: z.array(z.object({ id: z.string().nullish(), name: z.string(), properties: z.object({ addressPrefix: z.string().nullish(), addressPrefixes: z.array(z.string()).nullish() }).nullish() })).nullish(),
      virtualNetworkPeerings: z
        .array(
          z.object({
            properties: z
              .object({ remoteVirtualNetwork: z.object({ id: z.string() }).nullish(), remoteAddressSpace: z.object({ addressPrefixes: z.array(z.string()).nullish() }).nullish() })
              .nullish(),
          }),
        )
        .nullish(),
    })
    .optional(),
});

export type VirtualNetwork = z.infer<typeof virtualNetwork>;

/**
 * A VNet's subnet: its range (one prefix, or several), the services it is
 * delegated to, and what already sits in it (Learn, "Subnets - Get":
 * Subnet, `delegations`, `ipConfigurations`, `privateEndpoints`). Kept
 * loose: a delegation is written back with every property Azure sent.
 */
export const subnet = z.object({
  id: z.string(),
  name: z.string(),
  properties: z
    .looseObject({
      addressPrefix: z.string().nullish(),
      addressPrefixes: z.array(z.string()).nullish(),
      delegations: z.array(z.looseObject({ name: z.string().nullish(), properties: z.object({ serviceName: z.string() }).nullish() })).nullish(),
      ipConfigurations: z.array(z.object({ id: z.string() })).nullish(),
      privateEndpoints: z.array(z.object({ id: z.string() })).nullish(),
    })
    .nullish(),
});

export type Subnet = z.infer<typeof subnet>;

/** A private endpoint connection's state, on the endpoint or the resource it reaches. */
const linkConnection = z.object({
  properties: z
    .object({
      privateLinkServiceId: z.string().nullish(),
      privateLinkServiceConnectionState: z.object({ status: z.string(), description: z.string().nullish() }).nullish(),
    })
    .nullish(),
});

/** A private endpoint: its subnet, and its connection to the resource it reaches (a plain one, or a manual request awaiting approval). */
export const privateEndpoint = z.object({
  ...trackedResource,
  properties: z
    .object({
      provisioningState: z.string().optional(),
      subnet: z.object({ id: z.string() }).nullish(),
      privateLinkServiceConnections: z.array(linkConnection).nullish(),
      manualPrivateLinkServiceConnections: z.array(linkConnection).nullish(),
      /** The network interfaces Azure made for the endpoint. */
      networkInterfaces: z.array(z.object({ id: z.string() })).nullish(),
    })
    .optional(),
});

export type PrivateEndpoint = z.infer<typeof privateEndpoint>;

/** A private DNS zone, global. */
export const privateDnsZone = z.object({ ...trackedResource, location: z.string().nullish(), properties: z.object({ provisioningState: z.string().optional() }).nullish() });

/** A private DNS zone's link to a VNet. */
export const virtualNetworkLink = z.object({
  ...trackedResource,
  location: z.string().nullish(),
  properties: z.object({ virtualNetwork: z.object({ id: z.string() }).nullish(), provisioningState: z.string().optional() }).nullish(),
});

/** A private endpoint's zone group: the zones Azure writes its records in. */
export const privateDnsZoneGroup = z.object({
  id: z.string(),
  properties: z.object({ privateDnsZoneConfigs: z.array(z.object({ properties: z.object({ privateDnsZoneId: z.string().optional() }).nullish() })).nullish() }).nullish(),
});

/** An A record set in a private DNS zone. */
export const aRecordSet = z.object({ id: z.string(), name: z.string(), properties: z.object({ aRecords: z.array(z.object({ ipv4Address: z.string() })).nullish() }).nullish() });

/** A container registry; public access off, or a firewall whose default is `Deny`, may keep this machine from reaching it. */
export const registry = z.object({
  ...trackedResource,
  sku: z.object({ name: z.string() }).nullish(),
  properties: z
    .object({
      loginServer: z.string().optional(),
      provisioningState: z.string().optional(),
      publicNetworkAccess: z.string().nullish(),
      networkRuleSet: z.object({ defaultAction: z.string().nullish() }).nullish(),
      /** `AbacRepositoryPermissions` or `LegacyRegistryPermissions`: who may pull, push and delete. */
      roleAssignmentMode: z.string().nullish(),
    })
    .optional(),
});

export type Registry = z.infer<typeof registry>;

/** A user-assigned managed identity. */
export const userAssignedIdentity = z.object({
  ...trackedResource,
  properties: z.object({ principalId: z.string(), clientId: z.string(), provisioningState: z.string().optional() }),
});

export type UserAssignedIdentity = z.infer<typeof userAssignedIdentity>;

/** The api-version azine reads and writes VNets and subnets with: the list, the peerings, the VNets and their subnets. */
export const networkApiVersion = "2024-05-01";

/** The api-version azine reads and writes Jobs at: it alone carries `runningState`. Here, apart from the Jobs Target, so job-runs.ts reads it without loading the Targets. */
export const jobApiVersion = "2026-07-01";

/** The api-version azine sends to Microsoft.App's Container Apps (their revisions and replicas too) and jobs. */
export const microsoftAppApiVersion = "2024-03-01";

/** A Container App: where its ingress answers, which revision is latest, and what its template runs. */
export const containerApp = z.object({
  ...trackedResource,
  properties: z
    .object({
      provisioningState: z.string().optional(),
      /** The Environment it runs in, under either name ARM gives it. */
      environmentId: z.string().nullish(),
      managedEnvironmentId: z.string().nullish(),
      latestRevisionName: z.string().nullish(),
      latestReadyRevisionName: z.string().nullish(),
      configuration: z
        .object({
          ingress: z.object({ fqdn: z.string().nullish(), external: z.boolean().optional(), targetPort: z.number().nullish() }).nullish(),
          /** The registries it pulls from, by login server. */
          registries: z.array(z.object({ server: z.string() })).nullish(),
        })
        .nullish(),
      template: z.object({ containers: z.array(z.object({ name: z.string().optional(), image: z.string() })).nullish(), scale: z.object({ minReplicas: z.number().nullish() }).nullish() }).nullish(),
    })
    .optional(),
});

export type ContainerApp = z.infer<typeof containerApp>;

/** One container of a Container App, its other fields (resources, command, volume mounts…) kept as ARM gave them. */
const containerDefinition = z
  .object({
    name: z.string(),
    image: z.string().optional(),
    env: z.array(z.object({ name: z.string() }).catchall(z.json())).nullish(),
    probes: z.array(z.object({ type: z.string() }).catchall(z.json())).nullish(),
  })
  .catchall(z.json());

/**
 * A Container App whole, for a write that sends it back: the fields azine
 * sets are typed, and the state it reads to decide the write (whether the
 * App ever ran); every other one is kept as ARM gave it. GET never holds
 * secret values; `listSecrets` does.
 */
export const containerAppDefinition = z
  .object({
    ...trackedResource,
    identity: z.object({ type: z.string(), userAssignedIdentities: z.record(z.string(), z.json()).nullish() }).catchall(z.json()).nullish(),
    properties: z
      .object({
        provisioningState: z.string().exactOptional(),
        latestRevisionName: z.string().nullable().exactOptional(),
        configuration: z
          .object({ ingress: z.record(z.string(), z.json()).nullish(), registries: z.array(z.object({ server: z.string() }).catchall(z.json())).nullish() })
          .catchall(z.json())
          .nullish(),
        template: z.object({ containers: z.array(containerDefinition).nullish() }).catchall(z.json()).nullish(),
      })
      .catchall(z.json())
      .optional(),
  })
  .catchall(z.json());

export type ContainerAppDefinition = z.infer<typeof containerAppDefinition>;

/**
 * Whether a Container App is Failed without ever having had a revision: a
 * create that failed. Azure refuses its `listSecrets` (`ResourceNotProvisioned`,
 * seen 2026-11-10), and nothing in it is worth keeping, so azine treats it as
 * not there. One that has a revision and is Failed keeps its secrets
 * readable (seen 2026-11-14: `listSecrets` answered 200), and one whose
 * first revision crashes reads Succeeded, not Failed. A Container Apps Job
 * never has a revision, so this rule can't tell its failed create from a
 * failed update: a Failed Job is never one that never ran, and its write
 * carries everything it has.
 */
export function neverRan(app: Pick<ContainerApp | ContainerAppDefinition, "id" | "properties">): boolean {
  if (/\/providers\/Microsoft\.App\/jobs\//i.test(app.id)) return false;

  return app.properties?.provisioningState?.toLowerCase() === "failed" && (app.properties.latestRevisionName ?? null) === null;
}

/** A Container App's secrets with their values, as `listSecrets` answers; a Key Vault reference has its URL and identity instead of a value. */
export const containerAppSecrets = z.object({ value: z.array(z.object({ name: z.string() }).catchall(z.json())) });

export type ContainerAppSecret = z.infer<typeof containerAppSecrets>["value"][number];

/** A Container Apps Job: to azine, only the Environment it runs in and the registries it pulls from, which it keeps from being deleted. */
export const containerAppJob = z.object({
  id: z.string(),
  name: z.string(),
  properties: z
    .object({
      environmentId: z.string().nullish(),
      managedEnvironmentId: z.string().nullish(),
      /** The registries it pulls from, by login server. */
      configuration: z.object({ registries: z.array(z.object({ server: z.string() })).nullish() }).nullish(),
      template: z.object({ containers: z.array(z.object({ image: z.string() })).nullish() }).nullish(),
    })
    .optional(),
});

export type ContainerAppJob = z.infer<typeof containerAppJob>;

/** One revision of a Container App, with the states that say whether it serves. */
export const revision = z.object({
  id: z.string(),
  name: z.string(),
  properties: z
    .object({
      provisioningState: z.string().optional(),
      healthState: z.string().optional(),
      runningState: z.string().optional(),
      /** When Azure made the revision: "Timestamp describing when the revision was created by controller" (Learn, Revisions - Get, 2024-03-01). */
      createdTime: z.string().nullish(),
      /**
       * Why it runs as it does, e.g. `1/1 Container crashing: main`. Azure
       * sends it on a failed revision (observed 2026-11-16) and none on one
       * activating or healthy; the Learn page for Revisions - Get
       * (2024-03-01) doesn't list it.
       */
      runningStateDetails: z.string().nullish(),
      /** "Optional Field - Platform Error Message" (Learn, Revisions - Get, 2024-03-01); the same reason, without the replica count. */
      provisioningError: z.string().nullish(),
      template: z.object({ containers: z.array(z.object({ image: z.string() })).nullish() }).nullish(),
    })
    .optional(),
});

export type Revision = z.infer<typeof revision>;

/** One replica of a revision (`…/revisions/<name>/replicas`): when it was made, and whether it runs. */
export const replica = z.object({
  name: z.string(),
  properties: z
    .object({
      createdTime: z.string().nullish(),
      /** `Running`, `NotRunning` or `Unknown`. */
      runningState: z.string().nullish(),
      containers: z.array(z.object({ ready: z.boolean().nullish() })).nullish(),
    })
    .nullish(),
});

export type Replica = z.infer<typeof replica>;

// Resource IDs. ARM treats them case-insensitively, so compare them only
// through these.

/** Whether two resource IDs name the same resource. */
export function sameId(one: string, other: string): boolean {
  return one.toLowerCase() === other.toLowerCase();
}

/** Whether `id` is `scope` or a resource under it. */
export function within(id: string, scope: string): boolean {
  return sameId(id, scope) || id.toLowerCase().startsWith(`${scope.toLowerCase()}/`);
}

/** The subscription a resource ID is in; null for an ID that isn't under one. */
export function subscriptionOf(id: string): string | null {
  return /^\/subscriptions\/([^/]+)/i.exec(id)?.[1] ?? null;
}

/** The resource group a resource ID (or request path) is in, or that it is, as an ID; null for one above any group (a subscription, a provider). */
export function groupIdOf(id: string): string | null {
  return /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+/i.exec(id)?.[0] ?? null;
}

/** A Stage's resource group as an ID, from where the Link places it: `/subscriptions/<id>/resourceGroups/<name>`. */
export function groupIdAt(place: { subscription: string; resourceGroup: string }): string {
  return `/subscriptions/${place.subscription}/resourceGroups/${place.resourceGroup}`;
}

/** The resource group a resource is in, as an ID; the group itself for a group. */
export function groupOf(id: string): string {
  return id.split("/providers/")[0] ?? id;
}

/** A resource's name: the last segment of its ID. */
export function nameOf(id: string): string {
  return id.split("/").at(-1) ?? id;
}

/** The name of the resource group a resource is in. */
export function groupNameOf(id: string): string {
  return nameOf(groupOf(id));
}

/** The VNet holding a subnet, from the subnet's ID. */
export function vnetOfSubnet(subnetId: string): string {
  return subnetId.replace(/\/subnets\/[^/]+$/i, "");
}

/** The resource a child resource is under: a subnet's VNet, a zone link's zone (its ID less its last type and name). */
export function parentOf(id: string): string {
  return id.replace(/\/[^/]+\/[^/]+$/, "");
}
