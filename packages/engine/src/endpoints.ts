import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { aRecordSet, groupOf, nameOf, networkApiVersion, privateDnsZone, privateEndpoint, sameId, virtualNetworkLink } from "./arm/resources.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { vnetOfSubnet } from "./network.ts";

import type { ArmClient } from "./arm/client.ts";
import type { PrivateEndpoint } from "./arm/resources.ts";
import type { Clock } from "./deps.ts";
import type { PlanInput, PlanItem, PlanNotice } from "./plan.ts";
import type { Json } from "./http/send.ts";

// Endpoints and zones: each VNet reaches a private registry through a
// private endpoint of its own, in its endpoint subnet, whose one zone group
// names the `privatelink.azurecr.io` zone in the VNet's Environment's
// resource group, linked to that VNet. Azure writes the records
// (`<registry>` and `<registry>.<region>.data`) through the zone group and
// removes them with the endpoint; azine never writes one.

/** The zone a registry's records go in; never the ACR data sub-zone. */
export const registryZoneName = "privatelink.azurecr.io";

/** The one zone group azine gives an endpoint: Azure refuses a second. */
export const zoneGroupName = "default";

/** Azure's longest private endpoint name. */
const maxEndpointName = 80;

/** A VNet's endpoint to a registry: `<vnet>-<registry>`, the VNet's part cut so the whole fits 80 characters. */
export function endpointName(vnetName: string, registryName: string): string {
  return `${vnetName.slice(0, maxEndpointName - registryName.length - 1)}-${registryName}`;
}

/** A VNet's door to a registry, as IDs: the endpoint, the zone and the zone's link to the VNet. */
type DoorIds = { endpoint: string; zone: string; link: string };

/**
 * Where a VNet's door to a registry is, as the deploy makes it and destroy
 * finds it: all three in the VNet's Environment's group (`group`), which
 * is the VNet's own unless someone else made the VNet (`--subnet`).
 */
export function doorIds(vnetId: string, registryName: string, group = groupOf(vnetId)): DoorIds {
  const zone = `${group}/providers/Microsoft.Network/privateDnsZones/${registryZoneName}`;

  return { endpoint: `${group}/providers/Microsoft.Network/privateEndpoints/${endpointName(nameOf(vnetId), registryName)}`, zone, link: `${zone}/virtualNetworkLinks/${nameOf(vnetId)}` };
}

/** A private endpoint's connection, plain or manual: the same shape. */
type EndpointConnection = NonNullable<NonNullable<NonNullable<PrivateEndpoint["properties"]>["privateLinkServiceConnections"]>[number]>;

/** An endpoint's connection to the resource it reaches: a plain one, or a manual request. */
function connectionOf(endpoint: PrivateEndpoint | null): EndpointConnection | undefined {
  return [...(endpoint?.properties?.privateLinkServiceConnections ?? []), ...(endpoint?.properties?.manualPrivateLinkServiceConnections ?? [])][0];
}

/** What decides a VNet's door to a private registry. */
type EndpointChoices = {
  /** The Environment's VNet; `exists`: it does already, so its endpoint and zone may too. */
  vnet: { id: string; name: string; exists: boolean };
  registry: { id: string; name: string };
  /** Where the endpoint goes: the VNet's region. */
  region: string;
  /** The subnet the endpoint goes into: the VNet's endpoint subnet. */
  endpointSubnet: string;
  /** The Environment's resource group: the endpoint, and a zone azine makes, go there. */
  environmentGroup: string;
  /** Someone else made the VNet: a zone of that name may be linked to it from anywhere, and is used. */
  borrowedVnet: boolean;
  /** The zone `--dns-zone` (or azine.json's `dnsZones`) names for `privatelink.azurecr.io`. */
  namedZone?: string;
};

/** The door's Plan inputs (endpoint, zone, link, in the Plan's order) and what their items carry. */
type PlannedEndpoint = {
  inputs: PlanInput[];
  endpoint: NonNullable<PlanItem["endpoint"]>;
  vnet: string;
  /** The endpoint exists already and still waits for the resource's owner (a rerun before the approval, or another Project's endpoint the Plan reuses). */
  pending: boolean;
};

/** A resource's input to the Plan's diff: its tags, and whether Azure reports it Failed. */
function existingOf(found: { tags?: Record<string, string> | null | undefined; properties?: { provisioningState?: string | undefined } | null | undefined } | null): PlanInput["existing"] {
  if (found === null) return null;

  return found.properties?.provisioningState?.toLowerCase() === "failed" ? { tags: found.tags ?? {}, failed: true } : { tags: found.tags ?? {} };
}

/**
 * The VNet's endpoint to a private registry, its zone and the zone's link,
 * as Plan inputs. The zone is the VNet's group's `privatelink.azurecr.io`:
 * a group holds one zone of a name, so a second VNet there reuses the zone
 * another VNet made and links it too. Refuses, before any write, with
 * DNS_ZONE_CONFLICT when that zone already holds the registry's record
 * from another VNet's endpoint: this endpoint's zone group would overwrite
 * it and cut that VNet off from the registry.
 */
export async function planEndpoint(arm: ArmClient, choices: EndpointChoices): Promise<PlannedEndpoint> {
  const { vnet, registry } = choices;
  const { endpoint: endpointId, zone: ownZoneId } = doorIds(vnet.id, registry.name, choices.environmentGroup);
  const name = nameOf(endpointId);

  // Which zone: one of that name already linked to the VNet, else the one named, else the Environment's group's own.
  const linked = vnet.exists && (choices.borrowedVnet || choices.namedZone !== undefined) ? await linkedZone(arm, vnet.id) : null;

  if (choices.namedZone !== undefined && linked !== null && !sameId(choices.namedZone, linked.zone)) throw linkedConflict(choices.namedZone, linked.zone, vnet.name);

  const zoneId = choices.namedZone ?? linked?.zone ?? ownZoneId;
  // A zone someone named or linked is used as it is: its tags are left out, so the diff keeps it as someone else's and destroy never deletes it.
  const borrowedZone = !sameId(zoneId, ownZoneId);
  const linkId = linked !== null && sameId(linked.zone, zoneId) ? linked.link.id : `${zoneId}/virtualNetworkLinks/${vnet.name}`;

  // A new VNet's own endpoint and link don't exist yet; its group's zone may (another VNet's), unless the group is new too (Azure answers 404).
  const [endpoint, zone, link] = await Promise.all([
    vnet.exists ? arm.get(endpointId, networkApiVersion, privateEndpoint) : Promise.resolve(null),
    arm.get(zoneId, apiVersions.privateDns, privateDnsZone),
    vnet.exists ? arm.get(linkId, apiVersions.privateDns, virtualNetworkLink) : Promise.resolve(null),
  ]);

  if (choices.namedZone !== undefined && zone === null) {
    throw new AzineError("INVALID_ARGUMENTS", `--dns-zone names ${choices.namedZone}, which doesn't exist; a zone named with --dns-zone is one someone made, and azine won't make it; nothing was changed`, {
      next: { kind: "dns-zone-not-found" },
      details: { zone: choices.namedZone },
    });
  }

  const clash = endpoint === null && zone !== null ? await clashIn(arm, { zoneId, registry, vnet: vnet.id }) : null;

  if (clash !== null) throw clashError(clash, registry.name, vnet.id);

  return {
    inputs: [
      { kind: "private-endpoint", id: endpointId, name, location: choices.region, wanted: true, existing: existingOf(endpoint) },
      { kind: "dns-zone", id: zoneId, name: registryZoneName, location: "global", wanted: true, existing: borrowedZone && zone !== null ? { tags: {} } : existingOf(zone) },
      { kind: "dns-zone-link", id: link?.id ?? linkId, name: link?.name ?? vnet.name, location: "global", wanted: true, existing: existingOf(link) },
    ],
    endpoint: { subnet: choices.endpointSubnet, resource: registry.id, zone: zoneId },
    vnet: vnet.id,
    pending: endpoint !== null && connectionOf(endpoint)?.properties?.privateLinkServiceConnectionState?.status.toLowerCase() === "pending",
  };
}

/** A zone of the registry's name linked to the VNet, and that link: found in every such zone the login can list. */
async function linkedZone(arm: ArmClient, vnetId: string): Promise<{ zone: string; link: { id: string } } | null> {
  const subscription = vnetId.split("/resourceGroups/")[0] ?? vnetId;
  const zones = (await arm.list(`${subscription}/providers/Microsoft.Network/privateDnsZones`, apiVersions.privateDns, privateDnsZone)).filter((entry) => entry.name.toLowerCase() === registryZoneName);

  for (const zone of zones.toSorted((a, b) => a.id.localeCompare(b.id))) {
    const links = await arm.list(`${zone.id}/virtualNetworkLinks`, apiVersions.privateDns, virtualNetworkLink);
    const link = links.find((entry) => sameId(entry.properties?.virtualNetwork?.id ?? "", vnetId));

    if (link !== undefined) return { zone: zone.id, link: { id: link.id } };
  }

  return null;
}

/** DNS_ZONE_CONFLICT for a `--dns-zone` that differs from the zone of that name the VNet already links. Before any write. */
function linkedConflict(named: string, linked: string, vnetName: string): AzineError {
  return new AzineError(
    "DNS_ZONE_CONFLICT",
    `--dns-zone names ${named}, and the VNet ${vnetName} already links the zone ${registryZoneName} in ${nameOf(groupOf(linked))}; a VNet links one zone of a name, so the endpoint's records would land where its Apps never look; nothing was changed`,
    {
      next: { kind: "dns-zone-linked", zone: registryZoneName, linked },
      details: { zone: named, linked },
    },
  );
}

/** The resource a private endpoint reaches, through either kind of connection. */
function reachedBy(endpoint: PrivateEndpoint): string | null {
  return connectionOf(endpoint)?.properties?.privateLinkServiceId ?? null;
}

/** A registry whose record the VNet's zone holds from another VNet's endpoint: that endpoint and VNet, when the group shows them. */
export type ZoneClash = { zone: string; record: string; endpoint: string | null; vnet: string | null };

/**
 * Whether a VNet would clash on the registry's record, before anything is
 * written: its own endpoint to the registry doesn't exist yet, and its
 * group's zone holds the registry's record already. What the registry
 * picker greys a registry out for; null otherwise.
 */
export async function zoneClash(arm: ArmClient, at: { vnetId: string; registry: { id: string; name: string } }): Promise<ZoneClash | null> {
  const { endpoint, zone } = doorIds(at.vnetId, at.registry.name);

  if ((await arm.get(endpoint, networkApiVersion, privateEndpoint)) !== null) return null;

  return clashIn(arm, { zoneId: zone, registry: at.registry, vnet: at.vnetId });
}

/** The clash when the zone holds the registry's record already (another VNet's endpoint wrote it); null when it doesn't. */
async function clashIn(arm: ArmClient, at: { zoneId: string; registry: { id: string; name: string }; vnet: string }): Promise<ZoneClash | null> {
  const record = await arm.get(`${at.zoneId}/A/${at.registry.name}`, apiVersions.privateDns, aRecordSet);

  if (record === null) return null;

  const listed = await arm.list(`${groupOf(at.zoneId)}/providers/Microsoft.Network/privateEndpoints`, networkApiVersion, privateEndpoint);

  const other =
    listed.find((entry) => {
      const reached = reachedBy(entry);
      const subnet = entry.properties?.subnet?.id;

      return reached !== null && sameId(reached, at.registry.id) && subnet !== undefined && !sameId(vnetOfSubnet(subnet), at.vnet);
    }) ?? null;

  const otherVnet = other?.properties?.subnet?.id === undefined ? null : vnetOfSubnet(other.properties.subnet.id);

  return { zone: at.zoneId, record: at.registry.name, endpoint: other?.id ?? null, vnet: otherVnet };
}

/** DNS_ZONE_CONFLICT for a clash a deploy was asked to make anyway (the registry named by flag), refused before any write. */
function clashError(clash: ZoneClash, registryName: string, vnetId: string): AzineError {
  const zoneName = nameOf(clash.zone);
  const zoneGroup = nameOf(groupOf(clash.zone));
  const whose = clash.endpoint === null || clash.vnet === null ? "another VNet's endpoint" : `the endpoint ${nameOf(clash.endpoint)} in VNet ${nameOf(clash.vnet)}`;

  return new AzineError(
    "DNS_ZONE_CONFLICT",
    `The zone ${zoneName} in ${zoneGroup} already holds ${registryName}'s record for ${whose}; a second endpoint from ${nameOf(vnetId)} would overwrite it and cut that VNet off from the registry; nothing was changed`,
    {
      next: { kind: "dns-zone-clash", vnet: clash.vnet === null ? null : nameOf(clash.vnet) },
      details: { zone: clash.zone, record: clash.record, endpoint: clash.endpoint, vnet: clash.vnet },
    },
  );
}

/**
 * A private endpoint's body: in its subnet, a connection to the registry's
 * `registry` group. A plain one, which Azure approves at once for a login
 * that may approve; a manual request (`manual`), with `requestMessage` for
 * the owner to read, for one that may not, where a plain one is
 * `403 LinkedAuthorizationFailed`.
 */
export function endpointBody(item: PlanItem, requestMessage: string): Json {
  if (item.endpoint === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan creates ${item.name} without its subnet and resource`);

  const connection = { name: item.name, properties: { privateLinkServiceId: item.endpoint.resource, groupIds: ["registry"] } };

  return {
    location: item.location ?? null,
    tags: item.tags ?? {},
    properties: {
      subnet: { id: item.endpoint.subnet },
      ...(item.endpoint.manual === true
        ? { manualPrivateLinkServiceConnections: [{ ...connection, properties: { ...connection.properties, requestMessage } }] }
        : { privateLinkServiceConnections: [connection] }),
    },
  };
}

/**
 * The Plan's endpoints that wait for the resource's owner: one it creates
 * while the login may not approve it (`mayApprove` false), sent as a
 * request the owner approves and marked `manual`; one it keeps that is
 * still Pending (`keptPending`: a rerun before the approval, or another
 * Project's endpoint reused). The notice says the deploy stops before the
 * Container App until then. What the cross-team `attach` reuses.
 */
export function approvalNotices(items: PlanItem[], at: { mayApprove: boolean; keptPending: boolean }): PlanNotice[] {
  return items.flatMap((item): PlanNotice[] => {
    if (item.kind !== "private-endpoint" || item.endpoint === undefined) return [];

    if (item.action === "create") {
      if (at.mayApprove) return [];

      item.endpoint.manual = true;
    } else if (!at.keptPending) return [];

    return [
      {
        kind: "endpoint-approval",
        message: `the private endpoint to ${nameOf(item.endpoint.resource)} needs approval from its owner; the Container App is created after that`,
        endpoint: item.id,
        resource: item.endpoint.resource,
      },
    ];
  });
}

/** How long a deploy waits for an approved endpoint's records: Azure wrote them 20–40 s after an approval. */
const recordsWaitMs = 3 * 60_000;

const recordsPollMs = 5_000;

/** A resource's private endpoint connections as its owner lists them: each one's ID and its endpoint. */
const resourceConnection = z.object({ id: z.string(), properties: z.object({ privateEndpoint: z.object({ id: z.string() }).nullish() }).nullish() });

/**
 * Whether the Container App may pull through its endpoint, read before it
 * is created: its connection Approved and the resource's record in the
 * zone, waited for while Azure writes it.
 * Otherwise PRIVATE_ENDPOINT_PENDING with the command the resource's owner
 * runs, or PRIVATE_ENDPOINT_REJECTED with the owner's description.
 * `resourceApiVersion`: the resource's, to list its connections with.
 */
export async function checkApproved(arm: ArmClient, item: PlanItem, at: { app: string; clock: Clock; resourceApiVersion: string }): Promise<void> {
  const { endpoint } = item;

  if (endpoint === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan has ${item.name} without its resource`);

  const state = connectionOf(await arm.get(item.id, networkApiVersion, privateEndpoint))?.properties?.privateLinkServiceConnectionState;
  const status = state?.status.toLowerCase() ?? "pending";
  const resource = nameOf(endpoint.resource);

  // Disconnected: the owner removed the connection. Seen 2026-11-14: the endpoint read Disconnected 20 s after the owner deleted the connection, with the last description kept (the approval's there), which says nothing about the removal; and a removed connection can't be approved again.
  if (status === "disconnected") {
    throw new AzineError("PRIVATE_ENDPOINT_REJECTED", `The owner of ${resource} removed the private endpoint ${item.name}'s connection; the Container App wasn't created`, {
      next: { kind: "endpoint-removed", resource, endpoint: item.id },
      details: { endpoint: item.id, resource: endpoint.resource, status: state?.status ?? "", description: "" },
    });
  }

  if (status === "rejected") {
    const description = state?.description ?? "";

    throw new AzineError("PRIVATE_ENDPOINT_REJECTED", `The owner of ${resource} rejected the private endpoint ${item.name}${description === "" ? "" : `, saying "${description}"`}; the Container App wasn't created`, {
      next: { kind: "endpoint-rejected", resource },
      details: { endpoint: item.id, resource: endpoint.resource, status: state?.status ?? "", description },
    });
  }

  if (status !== "approved") throw await pendingError(arm, item, { app: at.app, resourceApiVersion: at.resourceApiVersion });

  // Approved: Azure writes the records through the zone group soon after; the App resolves the resource only then.
  const record = `${endpoint.zone}/A/${resource}`;
  const deadline = at.clock.now() + recordsWaitMs;

  while ((await arm.get(record, apiVersions.privateDns, aRecordSet)) === null) {
    if (at.clock.now() >= deadline) {
      throw new AzineError("AZURE_OPERATION_FAILED", `The private endpoint ${item.name} is approved, but Azure hasn't written ${resource}'s record into ${nameOf(endpoint.zone)} after ${recordsWaitMs / 60_000} min`, {
        retryable: true,
        details: { endpoint: item.id, zone: endpoint.zone },
      });
    }

    await at.clock.sleep(recordsPollMs);
  }
}

/**
 * PRIVATE_ENDPOINT_PENDING for an endpoint waiting on its resource's owner,
 * with the command they run: by the connection's ID when this login can
 * list the resource's connections, else one that finds it by the endpoint
 * (the owner can list them; a login with no role there can't). Command shapes: Learn, "az network private-endpoint-connection".
 */
async function pendingError(arm: ArmClient, item: PlanItem, at: { app: string; resourceApiVersion: string }): Promise<AzineError> {
  const resourceId = item.endpoint?.resource ?? "";
  const resource = nameOf(resourceId);

  const listed = await whenRefused(arm.list(`${resourceId}/privateEndpointConnections`, at.resourceApiVersion, resourceConnection), null);

  const connection = listed?.find((entry) => entry.properties?.privateEndpoint?.id !== undefined && sameId(entry.properties.privateEndpoint.id, item.id))?.id ?? null;
  const description = `--description "azine ${at.app}"`;

  const approveCommand =
    connection === null
      ? `az network private-endpoint-connection approve ${description} --id "$(az network private-endpoint-connection list --id ${resourceId} --query "[?properties.privateEndpoint.id=='${item.id}'].id | [0]" --output tsv)"`
      : `az network private-endpoint-connection approve --id ${connection} ${description}`;

  return new AzineError("PRIVATE_ENDPOINT_PENDING", `The private endpoint ${item.name} waits for the owner of ${resource} to approve it; everything else is done, and the Container App is created once it is approved`, {
    next: { kind: "endpoint-pending", resource, approveCommand },
    details: { endpoint: item.id, resource: resourceId, approveCommand, ...(connection !== null && { connection }) },
  });
}

/** The endpoint's one zone group, naming its VNet's zone only (Learn, "Private Dns Zone Groups - Create Or Update"). */
export function zoneGroupBody(item: PlanItem): Json {
  if (item.endpoint === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan creates ${item.name} without its zone`);

  return { properties: { privateDnsZoneConfigs: [{ name: registryZoneName.replaceAll(".", "-"), properties: { privateDnsZoneId: item.endpoint.zone } }] } };
}

/** A zone link's body: to its VNet, without auto-registration (`-e false`). */
export function linkBody(item: PlanItem): Json {
  if (item.vnet === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan creates ${item.name} without its VNet`);

  return { location: "global", tags: item.tags ?? {}, properties: { virtualNetwork: { id: item.vnet }, registrationEnabled: false } };
}
