import { z } from "zod";

import { freeSubnetRange, prefixLength } from "./address-allocation.ts";
import { nameOf, networkApiVersion, sameId, subnet as subnetSchema, virtualNetwork, vnetOfSubnet } from "./arm/resources.ts";
import { idSources } from "./names.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { allows, rightsAt, subnetWriteAction } from "./rights.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ManagedEnvironment, Subnet, VirtualNetwork } from "./arm/resources.ts";
import type { PlanInput, PlanItem } from "./plan.ts";
import type { Json } from "./http/send.ts";
import type { NextStep, SubnetChoice } from "./next-step.ts";

// Bring your own subnet: `--subnet <id>` puts a new Environment into a
// subnet someone else made, checked before any write; the VNet holding it
// is Borrowed, and azine writes in it only the delegation the subnet
// lacks and, for a private resource, the endpoint subnet it makes when
// `--endpoint-subnet` names none. floci checks nothing about subnets, so
// every refusal here is azine's own.

/** The service a workload profiles Environment's subnet is delegated to (Learn, "Configure virtual networks in Azure Container Apps environments": "You must delegate your subnet to Microsoft.App/environments"). */
const environmentsDelegation = "Microsoft.App/environments";

/** Why the Plan updates a brought subnet: it adds Container Apps' delegation, the one change azine makes to it. */
const delegateReason = `delegate to ${environmentsDelegation}`;

/** The name of the Environment subnet inside a VNet azine makes, delegated to Container Apps. */
export const environmentSubnetName = "environment";

/** The Function Apps' subnet in the Project's VNet, delegated as an Environment's is (Learn, Flex Consumption plan, 2026-11-17: "The subnet delegation required by Flex Consumption apps is `Microsoft.App/environments`"), shared by the Project's Function Apps. */
export const functionsSubnetName = "azine-functions";

/** The endpoint subnet azine makes in a VNet someone else made, when `--endpoint-subnet` names none. */
export const madeEndpointSubnetName = "azine-endpoints";

/** The smallest subnet a workload profiles Environment takes, and the size of the endpoint subnet azine makes (Learn, same page: "The minimum subnet size … is /27"). */
const smallestSubnet = 27;

const subnetIdPattern = new RegExp(`^${idSources.subnetId}$`, "iu");

/** Whether `id` is a subnet's full resource ID, with only the characters Azure allows in each part (never `..`). */
export function isSubnetId(id: string): boolean {
  return subnetIdPattern.test(id);
}

/** A subnet's ranges, one prefix or several. */
function rangesOf(found: { properties?: { addressPrefix?: string | null | undefined; addressPrefixes?: string[] | null | undefined } | null | undefined }): string[] {
  const { addressPrefix, addressPrefixes } = found.properties ?? {};

  return [...(addressPrefix === null || addressPrefix === undefined ? [] : [addressPrefix]), ...(addressPrefixes ?? [])];
}

/** The services a subnet is delegated to. */
function delegationsOf(found: Subnet): string[] {
  return (found.properties?.delegations ?? []).flatMap((entry) => (entry.properties === null || entry.properties === undefined ? [] : [entry.properties.serviceName]));
}

/** The flags that name a subnet someone else made. */
type SubnetFlag = "--subnet" | "--endpoint-subnet" | "--functions-subnet";

/** SUBNET_INVALID for a subnet `--subnet`, `--endpoint-subnet` or `--functions-subnet` names, before any write. */
function subnetInvalid(subnetId: string, problem: string, flag: SubnetFlag = "--subnet", next: NextStep = { kind: "subnet-other", subnet: subnetChoice(flag) }): AzineError {
  return new AzineError("SUBNET_INVALID", `The subnet ${nameOf(subnetId)} (${flag}) ${problem}; nothing was changed`, {
    next,
    details: { subnet: subnetId, problem },
  });
}

/** The choice a subnet flag makes. */
function subnetChoice(flag: SubnetFlag): SubnetChoice {
  return flag === "--endpoint-subnet" ? "endpoint-subnet" : flag === "--functions-subnet" ? "functions-subnet" : "subnet";
}

/** INVALID_ARGUMENTS for a value that isn't a subnet's resource ID. */
export function notASubnet(value: string, flag: SubnetFlag): AzineError {
  return new AzineError("INVALID_ARGUMENTS", `${flag} ${value} isn't a subnet's resource ID (/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Network/virtualNetworks/<vnet>/subnets/<subnet>)`, {
    next: { kind: "subnet-full-id", subnet: subnetChoice(flag) },
    details: { argument: flag, value },
  });
}

/** A brought subnet and its VNet; the VNet is null when the login can't read it. */
export type BroughtSubnet = { id: string; subnet: Subnet; vnet: VirtualNetwork | null };

/** Reads what a `--subnet` names; SUBNET_INVALID when it doesn't exist or the login can't read it. */
export async function readBroughtSubnet(arm: ArmClient, subnetId: string): Promise<BroughtSubnet> {
  if (!isSubnetId(subnetId)) throw notASubnet(subnetId, "--subnet");

  const [found, vnet] = await Promise.all([whenRefused(arm.get(subnetId, networkApiVersion, subnetSchema), "unreadable" as const), whenRefused(arm.get(vnetOfSubnet(subnetId), networkApiVersion, virtualNetwork), "unreadable" as const)]);

  if (found === "unreadable") throw subnetInvalid(subnetId, "can't be read by this login, so azine can't check it");

  if (found === null) throw subnetInvalid(subnetId, "doesn't exist");

  return { id: subnetId, subnet: found, vnet: vnet === "unreadable" ? null : vnet };
}

/** What a brought subnet's check found: `delegate`, it has no delegation yet, so azine adds Container Apps'. */
type SubnetCheck = { delegate: boolean };

/**
 * Checks a brought subnet for a new Environment, before any write, and
 * says whether azine adds Container Apps' delegation: at least /27,
 * delegated to Container Apps or to nothing, used by no other Environment
 * and by nothing else (Learn, "Configure virtual networks in Azure
 * Container Apps environments": a dedicated subnet), in the Environment's
 * region; its VNet without custom DNS servers, which ignore the private
 * zones linked to it (VNET_CUSTOM_DNS).
 */
export function checkBroughtSubnet(brought: BroughtSubnet, at: { environments: ManagedEnvironment[]; environmentId: string; region: string }): SubnetCheck {
  const { id, subnet, vnet } = brought;
  const sizes = rangesOf(subnet).map((range) => prefixLength(range) ?? 32);
  const smallest = Math.min(...sizes);

  if (sizes.length === 0 || smallest > smallestSubnet) throw subnetInvalid(id, `is /${sizes.length === 0 ? "?" : smallest}: an Environment needs at least /${smallestSubnet}`);

  const delegations = delegationsOf(subnet);
  const elsewhere = delegations.find((service) => service.toLowerCase() !== environmentsDelegation.toLowerCase());

  if (elsewhere !== undefined) throw subnetInvalid(id, `is delegated to ${elsewhere}; an Environment's subnet is delegated to ${environmentsDelegation} or to nothing (azine then adds it)`);

  const user = at.environments.find((entry) => !sameId(entry.id, at.environmentId) && sameId(entry.properties?.vnetConfiguration?.infrastructureSubnetId ?? "", id));

  if (user !== undefined) throw subnetInvalid(id, `is used by the Environment ${user.name}; an Environment needs a subnet of its own`);

  const inside = [...(subnet.properties?.ipConfigurations ?? []), ...(subnet.properties?.privateEndpoints ?? [])];

  if (inside.length > 0) throw subnetInvalid(id, `already holds ${inside.map((entry) => nameOf(entry.id)).join(", ")}; an Environment needs a subnet of its own`);

  if (vnet !== null && vnet.location.toLowerCase().replaceAll(" ", "") !== at.region) throw subnetInvalid(id, `is in ${vnet.location}, and the Environment goes to ${at.region}: both must be in one region`);

  const dnsServers = vnet?.properties?.dhcpOptions?.dnsServers ?? [];

  if (vnet !== null && dnsServers.length > 0) {
    throw new AzineError("VNET_CUSTOM_DNS", `The VNet ${vnet.name} uses its own DNS servers (${dnsServers.join(", ")}), which never read the private DNS zones linked to it, so its Apps couldn't find a private resource by name; nothing was changed`, {
      next: { kind: "subnet-custom-dns" },
      details: { vnet: vnet.id, dnsServers },
    });
  }

  return { delegate: delegations.length === 0 };
}

/** A subnet row of the Plan: its input to the diff, and what its item says beyond it. */
export type PlannedSubnet = { input: PlanInput; patch: Partial<Pick<PlanItem, "ownership" | "action" | "symbol" | "reason" | "addressRange">> };

/** The brought Environment subnet's row: Borrowed, updated only to add Container Apps' delegation. */
export function broughtSubnetRow(brought: BroughtSubnet, delegate: boolean): PlannedSubnet {
  const input: PlanInput = { kind: "subnet", id: brought.id, name: brought.subnet.name, wanted: true, existing: { tags: {} } };

  return { input, patch: delegate ? { action: "update", symbol: "~", reason: delegateReason } : {} };
}

/** Where a VNet someone else made takes the endpoints: the subnet's ID, and its row. */
type PlannedEndpointSubnet = { id: string; row: PlannedSubnet };

/**
 * The endpoint subnet in a VNet someone else made: the one `--endpoint-subnet` names, checked like
 * `--subnet` (it exists, in the same VNet, not the Environment's, not
 * delegated to Container Apps, where only an Environment goes); else the
 * one azine made there before; else a new /27 in the VNet's first free
 * space, when the login may make subnets there. Otherwise SUBNET_INVALID
 * saying to pass `--endpoint-subnet` (in the platform-team model the
 * login often can't write the VNet).
 */
export async function planEndpointSubnet(arm: ArmClient, at: { vnetId: string; vnet: VirtualNetwork | null; environmentSubnet: string; named: string | undefined }): Promise<PlannedEndpointSubnet> {
  const vnetName = nameOf(at.vnetId);

  if (at.named !== undefined) {
    const named = at.named;

    if (!isSubnetId(named)) throw notASubnet(named, "--endpoint-subnet");

    if (!sameId(vnetOfSubnet(named), at.vnetId)) throw subnetInvalid(named, `is not in the VNet ${vnetName}, where --subnet is; the endpoints go into the Environment's VNet`, "--endpoint-subnet");

    if (sameId(named, at.environmentSubnet)) throw subnetInvalid(named, "is the Environment's own subnet, which holds nothing else; the endpoints need another one", "--endpoint-subnet");

    const found = await arm.get(named, networkApiVersion, subnetSchema);

    if (found === null) throw subnetInvalid(named, "doesn't exist", "--endpoint-subnet");

    if (delegationsOf(found).some((service) => service.toLowerCase() === environmentsDelegation.toLowerCase())) {
      throw subnetInvalid(named, `is delegated to ${environmentsDelegation}, so only an Environment can go there; the endpoints need a subnet without it`, "--endpoint-subnet");
    }

    return { id: found.id, row: { input: { kind: "subnet", id: found.id, name: found.name, wanted: true, existing: { tags: {} } }, patch: {} } };
  }

  const madeId = `${at.vnetId}/subnets/${madeEndpointSubnetName}`;
  const made = await arm.get(madeId, networkApiVersion, subnetSchema);

  // Made by an earlier deploy: the Project's own, kept.
  if (made !== null) return { id: made.id, row: { input: { kind: "subnet", id: made.id, name: made.name, wanted: true, existing: { tags: {} } }, patch: { ownership: "owned" } } };

  if (at.vnet === null) throw subnetInvalid(at.environmentSubnet, `is in the VNet ${vnetName}, which this login can't read, so azine can't find room there for the endpoints`, "--subnet", { kind: "endpoint-subnet-needed" });

  const granted = await rightsAt(arm, at.vnetId);

  if (granted !== null && !allows(granted, subnetWriteAction)) throw subnetInvalid(at.environmentSubnet, `is in the VNet ${vnetName}, where this login can't make the endpoints' subnet (${subnetWriteAction})`, "--subnet", { kind: "endpoint-subnet-needed" });

  const range = freeSubnetRange(at.vnet.properties?.addressSpace?.addressPrefixes ?? [], (at.vnet.properties?.subnets ?? []).flatMap((entry) => rangesOf(entry)), smallestSubnet);

  if (range === null) throw subnetInvalid(at.environmentSubnet, `is in the VNet ${vnetName}, which has no free /${smallestSubnet} for the endpoints' subnet azine would make`, "--subnet", { kind: "endpoint-subnet-needed" });

  return { id: madeId, row: { input: { kind: "subnet", id: madeId, name: madeEndpointSubnetName, wanted: true, existing: null }, patch: { addressRange: range } } };
}

/** The Function Apps' subnet a Plan joins them to: its ID, and its row. */
type PlannedFunctionsSubnet = { id: string; row: PlannedSubnet };

/** What decides the Function Apps' subnet in a VNet someone else made. */
type FunctionsSubnetChoices = {
  vnetId: string;
  /** The VNet as Azure has it; null when the login can't read it. */
  vnet: VirtualNetwork | null;
  /** The Environment's subnet in that VNet (`--subnet`, or an existing Environment's); null in a Functions-only Project. */
  environmentSubnet: string | null;
  /** Where the Environment's endpoints go there (`--endpoint-subnet`), when named. */
  endpointSubnet: string | undefined;
  /** A private registry's endpoint subnet the Container App's Plan makes in the VNet's first free /27 is still to come: the Function Apps' subnet azine makes takes the next one. */
  endpointToCome: boolean;
  /** `--functions-subnet`, or `azine.json`'s `functionsSubnet`. */
  named: string | undefined;
  /** Every Environment the login can list: none may be in the named subnet. */
  environments: () => Promise<ManagedEnvironment[]>;
  region: string;
};

/** The smallest subnet azine joins Function Apps to (Learn, Functions networking options, 2026-10-16: "/27 at least"). */
const smallestFunctionsSubnet = 27;

/**
 * The Function Apps' subnet in a VNet someone else made (a Borrowed
 * VNet): the one `--functions-subnet` names, checked before any write; else the
 * `azine-functions` azine made there before (this Project or another
 * sharing the VNet); else a new /27 in the VNet's first free space when the
 * login may make subnets there. Otherwise SUBNET_INVALID, leading with
 * asking the VNet's owner for a subnet (the platform team usually makes
 * it, and azine making one is the fallback).
 */
export async function planFunctionsSubnet(arm: ArmClient, at: FunctionsSubnetChoices): Promise<PlannedFunctionsSubnet> {
  const vnetName = nameOf(at.vnetId);

  if (at.named !== undefined) return namedFunctionsSubnet(arm, at, at.named);

  const madeId = `${at.vnetId}/subnets/${functionsSubnetName}`;
  const listed = (at.vnet?.properties?.subnets ?? []).find((entry) => entry.name.toLowerCase() === functionsSubnetName);
  const made = listed ?? (at.vnet === null ? await whenRefused(arm.get(madeId, networkApiVersion, subnetSchema), null) : null);

  // Made by an earlier deploy: kept.
  if (made !== null) {
    const range = rangesOf(made)[0];

    return { id: madeId, row: { input: { kind: "subnet", id: madeId, name: functionsSubnetName, wanted: true, existing: { tags: {} } }, patch: { ownership: "owned", ...(range !== undefined && { addressRange: range }) } } };
  }

  const refuse = (problem: string) => subnetInvalid(at.environmentSubnet ?? at.vnetId, problem, "--subnet", { kind: "functions-subnet-needed", vnet: vnetName });

  if (at.vnet === null) throw refuse(`is in the VNet ${vnetName}, which this login can't read, so azine can't make the Function Apps' subnet there`);

  // A VNet in another region than the app: 400 BadRequest, ExtendedCode 55910, on the site PUT (observed).
  if (at.vnet.location.toLowerCase().replaceAll(" ", "") !== at.region) throw refuse(`is in the VNet ${vnetName}, in ${at.vnet.location}, and the Function Apps go to ${at.region}: both must be in one region`);

  const granted = await rightsAt(arm, at.vnetId);

  if (granted !== null && !allows(granted, subnetWriteAction)) throw refuse(`is in the VNet ${vnetName}, where this login can't make the Function Apps' subnet (${subnetWriteAction})`);

  const vnetRanges = at.vnet.properties?.addressSpace?.addressPrefixes ?? [];
  const taken = (at.vnet.properties?.subnets ?? []).flatMap((entry) => rangesOf(entry));
  // The endpoints' /27, which the Container App's Plan puts in the first free space.
  const endpointRange = at.endpointToCome ? freeSubnetRange(vnetRanges, taken, smallestSubnet) : null;
  const range = freeSubnetRange(vnetRanges, endpointRange === null ? taken : [...taken, endpointRange], smallestFunctionsSubnet);

  if (range === null) throw refuse(`is in the VNet ${vnetName}, which has no free /${smallestFunctionsSubnet} for the Function Apps' subnet azine would make`);

  return { id: madeId, row: { input: { kind: "subnet", id: madeId, name: functionsSubnetName, wanted: true, existing: null }, patch: { ownership: "owned", addressRange: range } } };
}

/** The subnet `--functions-subnet` names, checked before any write: its row Borrowed, updated only to add the delegation it lacks. */
async function namedFunctionsSubnet(arm: ArmClient, at: FunctionsSubnetChoices, named: string): Promise<PlannedFunctionsSubnet> {
  const refuse = (problem: string) => subnetInvalid(named, problem, "--functions-subnet");

  if (!isSubnetId(named)) throw notASubnet(named, "--functions-subnet");

  if (at.environmentSubnet !== null && !sameId(vnetOfSubnet(named), at.vnetId)) throw refuse(`is not in the VNet ${nameOf(at.vnetId)}, where --subnet is; the Function Apps join the Environment's VNet`);

  // An Environment and Flex Consumption apps can't share a subnet (Learn, "Create and manage function apps in a Flex Consumption plan", 2026-11-17).
  if (at.environmentSubnet !== null && sameId(named, at.environmentSubnet)) throw refuse("is the Environment's own subnet; Function Apps can't share it with an Environment");

  if (at.endpointSubnet !== undefined && sameId(named, at.endpointSubnet)) throw refuse("is the endpoints' subnet (--endpoint-subnet); the Function Apps need a subnet without endpoints");

  const found = await arm.get(named, networkApiVersion, subnetSchema).catch((error: Error) => {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") throw refuse("can't be read by this login, so azine can't check it");

    throw error;
  });

  if (found === null) throw refuse("doesn't exist");

  const sizes = rangesOf(found).map((range) => prefixLength(range) ?? 32);
  const smallest = Math.min(...sizes);

  if (sizes.length === 0 || smallest > smallestFunctionsSubnet) throw refuse(`is /${sizes.length === 0 ? "?" : smallest}: Function Apps need at least /${smallestFunctionsSubnet}`);

  const delegations = delegationsOf(found);
  const elsewhere = delegations.find((service) => service.toLowerCase() !== environmentsDelegation.toLowerCase());

  // Flex Consumption's delegation is Container Apps' (Learn, Flex Consumption plan, 2026-11-17; observed: SubnetMissingRequiredDelegation without it).
  if (elsewhere !== undefined) throw refuse(`is delegated to ${elsewhere}; the Function Apps' subnet is delegated to ${environmentsDelegation} or to nothing (azine then adds it)`);

  const user = (await at.environments()).find((entry) => sameId(entry.properties?.vnetConfiguration?.infrastructureSubnetId ?? "", found.id));

  if (user !== undefined) throw refuse(`is used by the Environment ${user.name}; Function Apps can't share a subnet with an Environment`);

  // Network accepts the delegation on a subnet holding an endpoint, and the join then fails with InUseSubnetCannotBeUpdatedWithServiceAssociationLinks (observed).
  const inside = [...(found.properties?.ipConfigurations ?? []), ...(found.properties?.privateEndpoints ?? [])];

  if (inside.length > 0) throw refuse(`holds ${inside.map((entry) => nameOf(entry.id)).join(", ")}; the Function Apps need a subnet without endpoints`);

  const vnet = sameId(vnetOfSubnet(named), at.vnetId) ? at.vnet : null;

  // A VNet in another region than the app: 400 BadRequest, ExtendedCode 55910, on the site PUT (observed).
  if (vnet !== null && vnet.location.toLowerCase().replaceAll(" ", "") !== at.region) throw refuse(`is in ${vnet.location}, and the Function Apps go to ${at.region}: both must be in one region`);

  return { id: found.id, row: { input: { kind: "subnet", id: found.id, name: found.name, wanted: true, existing: { tags: {} } }, patch: delegationsOf(found).length === 0 ? { action: "update", symbol: "~", reason: delegateReason } : {} } };
}

/** How long a subnet's delete is retried while Azure still says it is in use: 2 min. */
const inUseWaitMs = 2 * 60_000;

/** Between two tries: the `Retry-After: 10` of the subnet DELETE's 202 (observed). */
const inUseRetryMs = 10_000;

/**
 * Deletes a subnet azine made, retrying `400 InUseSubnetCannotBeDeleted`
 * for up to 2 minutes: the Function Apps' subnet's service association
 * link lives while any Function App is joined, and was gone at the read
 * right after the last one's delete (observed 2026-11-19).
 */
export async function deleteSubnet(arm: ArmClient, subnetId: string): Promise<void> {
  const { clock } = arm.reach.deps;
  const deadline = clock.now() + inUseWaitMs;

  for (;;) {
    const refused = await arm.delete(subnetId, networkApiVersion).then(
      () => null,
      (error: Error) => {
        if (error instanceof AzineError && error.details?.azureCode === "InUseSubnetCannotBeDeleted" && clock.now() < deadline) return error;

        throw error;
      },
    );

    if (refused === null) return;

    await clock.sleep(inUseRetryMs);
  }
}

/**
 * A subnet azine makes on its own (Learn, "Subnets - Create Or Update"): its
 * range, and for an Environment's or the Function Apps' subnet the
 * delegation to `Microsoft.App/environments` both need (a Functions-only
 * Project's VNet gets them one at a time). The endpoints'
 * takes none.
 */
export function newSubnetBody(item: PlanItem): Json {
  if (item.addressRange === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan creates the subnet ${item.name} without its range`);

  if (item.name === environmentSubnetName || item.name === functionsSubnetName) {
    return { properties: { addressPrefix: item.addressRange, delegations: [{ name: environmentsDelegation.replace("/", "."), properties: { serviceName: environmentsDelegation } }] } };
  }

  return { properties: { addressPrefix: item.addressRange } };
}

/**
 * A brought subnet with Container Apps' delegation added: the subnet as
 * Azure has it, every property kept, as a subnet's PUT replaces it whole
 * (Learn, "Subnets - Create Or Update").
 */
export async function delegatedSubnetBody(arm: ArmClient, subnetId: string): Promise<Json> {
  const found = await arm.get(subnetId, networkApiVersion, subnetSchema);

  if (found === null) throw subnetInvalid(subnetId, "is gone");

  const properties = { ...found.properties, delegations: [...(found.properties?.delegations ?? []), { name: environmentsDelegation.replace("/", "."), properties: { serviceName: environmentsDelegation } }] };

  return z.json().parse(JSON.parse(JSON.stringify({ properties })));
}
