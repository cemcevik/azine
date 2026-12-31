import { apiVersions } from "./api-versions.ts";
import { allocateAddressRange, checkAddressRange, functionsSubnetOf } from "./address-allocation.ts";
import { groupOf, managedEnvironment, networkApiVersion, sameId, subnet as subnetSchema, virtualNetwork, vnetOfSubnet, nameOf } from "./arm/resources.ts";
import { AzineError, whenRefused } from "./errors.ts";
import { vnetChoice } from "./resource-names.ts";
import { listedIn, settledId } from "./settled-names.ts";
import { madeForProject, refuseTaken } from "./plan.ts";
import { allowsAtSubscription } from "./rights.ts";
import { broughtSubnetRow, delegatedSubnetBody, environmentSubnetName, functionsSubnetName, isSubnetId, madeEndpointSubnetName, newSubnetBody, planEndpointSubnet, planFunctionsSubnet } from "./subnets.ts";

import type { AddressAllocation, AddressOverlap, AddressSubnets, KnownNetwork } from "./address-allocation.ts";
import type { Naming } from "./resource-names.ts";
import type { BroughtSubnet, PlannedSubnet } from "./subnets.ts";
import type { ArmClient } from "./arm/client.ts";
import type { ManagedEnvironment, VirtualNetwork } from "./arm/resources.ts";
import type { Plan, PlanInput, PlanItem, PlanNotice } from "./plan.ts";
import type { EngineDeps } from "./deps.ts";
import type { Json } from "./http/send.ts";
import type { RangeChoice } from "./next-step.ts";

/** The `address-range-overlap` notice. */
type OverlapNotice = Extract<PlanNotice, { kind: "address-range-overlap" }>;

// Network: what an Environment's VNet is,
// read from Azure, and the VNet's part of the Plan: one VNet per
// Environment, made by azine before the Environment it holds, with a range
// from the address allocation that avoids every network the login can see.

export { vnetOfSubnet } from "./arm/resources.ts";

export { environmentSubnetName, functionsSubnetName };

/** The name of the endpoint subnet inside a VNet azine makes, for private endpoints. */
const endpointSubnetName = "endpoints";

/** A VNet's resource ID in the group `groupId`. */
function vnetIdIn(groupId: string, name: string): string {
  return `${groupId}/providers/Microsoft.Network/virtualNetworks/${name}`;
}

/** The VNet of a Project with no Environment (a Functions-only Project), in its group, as `azine.json` and its convention name it: nothing is read. */
export async function projectVnetNamed(naming: Naming, groupId: string): Promise<string> {
  return vnetIdIn(groupId, (await vnetChoice(naming, null)).name);
}

/**
 * The Project's VNets by the names that hold in Azure: `project`, the one a
 * Project got while it had no Environment, in its group `groupId`; `beside`,
 * the one azine makes with a new Environment, in that one's group. The two
 * are one VNet, but in an older Project, which named the second after its
 * Environment, or once another Project handed its Environment over: the VNet
 * came with it, and is the one its `subnet` is in. `exists`: whether the
 * group is there.
 */
export async function vnetIds(arm: ArmClient, naming: Naming, at: { groupId: string; environmentId: string | null; exists?: boolean; subnet?: string | null }): Promise<{ project: string; beside: string }> {
  const project = await settledId(arm, await vnetChoice(naming, null), { idOf: (name) => vnetIdIn(at.groupId, name), apiVersion: networkApiVersion, projectId: naming.projectId, ...(at.exists !== undefined && { exists: at.exists }) });

  if (at.environmentId === null) return { project, beside: project };

  if (!naming.older) return { project, beside: at.subnet === undefined || at.subnet === null ? project : vnetOfSubnet(at.subnet) };

  return { project, beside: vnetIdIn(groupOf(at.environmentId), (await vnetChoice(naming, nameOf(at.environmentId))).name) };
}

/**
 * The VNet of a Project whose Environment is gone: `named`, or the one an
 * Environment another Project handed over left in `groupId`, named after that
 * Project and now tagged this one's.
 */
export async function vnetLeft(arm: ArmClient, naming: Naming, at: { named: string; groupId: string }): Promise<string> {
  if (naming.older) return at.named;

  const its = (vnet: VirtualNetwork) => madeForProject(vnet.tags ?? {}, naming.projectId);
  const byName = await whenRefused(arm.get(at.named, networkApiVersion, virtualNetwork), null);

  if (byName !== null && its(byName)) return at.named;

  return (await listedIn(arm, `${at.groupId}/providers/Microsoft.Network/virtualNetworks`, networkApiVersion, virtualNetwork)).find(its)?.id ?? at.named;
}

/** A VNet's range, as Azure keeps it in its address space: the first prefix, the one azine gave it (read from Azure, so no tag repeats it). */
function rangeOf(vnet: VirtualNetwork): string | null {
  return vnet.properties?.addressSpace?.addressPrefixes?.[0] ?? null;
}

/** Every VNet the login can list in the subscription: a login with a role on some groups only gets theirs, with no error (observed). */
function listNetworks(arm: ArmClient, subscription: string): Promise<VirtualNetwork[]> {
  return arm.list(`/subscriptions/${subscription}/providers/Microsoft.Network/virtualNetworks`, networkApiVersion, virtualNetwork);
}

/** The VNets as the address allocation sees them, all but `except`: each one's prefixes, and each peering's remote VNet and range (shown even for a remote VNet the login can't read, as observed). */
function knownNetworks(vnets: VirtualNetwork[], except: string): KnownNetwork[] {
  return vnets.flatMap((vnet) =>
    vnet.id.toLowerCase() === except.toLowerCase()
      ? []
      : [
          {
            id: vnet.id,
            addressPrefixes: vnet.properties?.addressSpace?.addressPrefixes ?? [],
            peerings: (vnet.properties?.virtualNetworkPeerings ?? []).flatMap(({ properties }) =>
              properties?.remoteVirtualNetwork === null || properties?.remoteVirtualNetwork === undefined ? [] : [{ remoteNetwork: properties.remoteVirtualNetwork.id, remoteAddressPrefixes: properties.remoteAddressSpace?.addressPrefixes ?? [] }],
            ),
          },
        ],
  );
}

/** The `address-range-overlap` notice for a range and what it overlaps. */
export function overlapNotice(range: string, overlaps: AddressOverlap[]): OverlapNotice {
  const named = overlaps.map((entry) => `${entry.source === "declared" ? "a range declared taken" : nameOf(entry.source)} (${entry.prefix})`).join(", ");

  return {
    kind: "address-range-overlap",
    message: `address range ${range} overlaps ${named}`,
    range,
    overlaps,
  };
}

/** The flag (or `azine.json` field) an `invalid` allocation is about. */
const argumentNames = { "address-range": "--address-range (or azine.json's addressRange)", "taken-range": "--taken-range", band: "the address band" } as const;

/**
 * What the VNet's part of the Plan needs: its plan input, what its item
 * carries, and the notices it adds; where the endpoints go; and, in a VNet
 * someone else made, the Environment's subnet and the subnet rows.
 */
export type PlannedNetwork = {
  input: PlanInput;
  item: Pick<PlanItem, "addressRange" | "subnets" | "overlaps">;
  notices: PlanNotice[];
  /** The subnet the VNet's private endpoints go into. */
  endpointSubnet: string;
  /** A new Environment's subnet when someone else made it (`--subnet`). */
  environmentSubnet?: string;
  /** Subnet rows of a VNet someone else made: the brought subnet, and the endpoint subnet; or of a Functions-only Project's VNet its first Environment goes into. */
  subnets?: PlannedSubnet[];
  /** The subnet rows are in the Project's own VNet (a Functions-only Project's), not someone else's. */
  projectOwn?: true;
};

/**
 * The network a copy of a Template asks for, `wanted` as its azine.json
 * says, where nobody chose one: undefined for an Environment that exists,
 * which decides for itself. `environmentId` null: a Project of Function
 * Apps alone, which has none.
 */
export async function networkOfNew(arm: ArmClient, wanted: "vnet" | "default", environmentId: string | null): Promise<"vnet" | "default" | undefined> {
  const found = environmentId === null ? null : await arm.get(environmentId, apiVersions.environment, managedEnvironment);

  return found === null ? wanted : undefined;
}

/** What decides the VNet: the Environment and where it goes, and the network choices. */
type NetworkChoices = {
  subscription: string;
  /** The Project's resource group: its name, its full ID (the allocation hashes it), and whether it exists. */
  resourceGroup: { name: string; id: string; exists: boolean };
  environmentId: string;
  /** The Environment as Azure has it; null when the Plan creates it. */
  environment: ManagedEnvironment | null;
  /** The Plan sends the Environment whole: a new one, or an Owned one left Failed. */
  environmentSentWhole: boolean;
  /** `vnet` or `default` as asked; undefined when nothing asked (an existing Environment decides, a new one is on the default network). */
  network: "vnet" | "default" | undefined;
  /** What `azine.json` says, when `network` contradicts it. */
  linkedNetwork: "vnet" | "default" | undefined;
  addressRange: string | undefined;
  takenRanges: readonly string[];
  region: string;
  /** Whether the login can read VNets across the subscription, so the list holds every VNet. */
  readsEveryNetwork: () => Promise<boolean>;
  /** `--subnet` as asked: the Environment's subnet someone else made, read and checked; with `delegate` when azine adds Container Apps' delegation. */
  brought?: { subnet: BroughtSubnet; delegate: boolean };
  /** `--subnet` as `azine.json` or the flag names it, for a Project whose Environment exists. */
  subnet?: string;
  /** `--endpoint-subnet`: where the endpoints go in a VNet someone else made. */
  endpointSubnet?: string;
  /** The Plan opens a private endpoint from the VNet (a private registry), so it needs an endpoint subnet. */
  needsEndpoint: boolean;
  /** The Project's VNets (`vnetIds`): a new Environment goes into the one a Functions-only Project got (`project`) when it exists, else gets a new one (`beside`). Another Project's is RESOURCE_TAKEN. */
  vnets: { project: string; beside: string };
  projectId: string;
};

/**
 * The VNet's part of the Plan, or null when the Environment is on Azure's
 * default network. An existing Environment decides: in a VNet, that VNet is
 * kept (Owned, Shared or Borrowed with the Environment); on the default
 * network, `--network vnet` is `ENVIRONMENT_NO_VNET`, since an Environment
 * can't join one later. A new one with `--network vnet` gets a VNet with a
 * range from the address allocation. Refuses before any write.
 */
export async function planNetwork(arm: ArmClient, choices: NetworkChoices): Promise<PlannedNetwork | null> {
  const { environment, network } = choices;
  const subnet = environment?.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;
  const environmentName = nameOf(choices.environmentId);

  if (environment !== null && !choices.environmentSentWhole) {
    if (subnet === null) {
      // A Functions-only VNet Project's first Container App may go to an existing Environment outside its VNet:
      // accepted, with the `environment-outside-vnet` notice; a private registry still needs the Environment in a VNet.
      const outsideProjectVnet =
        network === "vnet" && !choices.needsEndpoint && choices.resourceGroup.exists && (await arm.get(choices.vnets.project, networkApiVersion, virtualNetwork)) !== null;

      if (outsideProjectVnet) return null;

      if (network === "vnet") throw noVnet(environmentName);

      checkNoRanges(choices, `the Environment ${environmentName} is on Azure's default network`);

      return null;
    }

    if (network === "default") {
      throw new AzineError("INVALID_ARGUMENTS", `Environment ${environmentName} is in a VNet; --network default can't take it out`, {
        next: { kind: "environment-in-vnet" },
      });
    }

    // An Environment never moves: `--subnet` (or azine.json's) must name the subnet it is in.
    if (choices.subnet !== undefined && !sameId(choices.subnet, subnet)) {
      throw new AzineError("INVALID_ARGUMENTS", `Environment ${environmentName} is in the subnet ${subnet}; --subnet ${choices.subnet} would move it, which Azure doesn't do`, {
        next: { kind: "environment-in-subnet" },
      });
    }

    const id = vnetOfSubnet(subnet);

    // A VNet in a group this login can't read (someone else's) is still the Environment's: Borrowed, its range unknown.
    const found = await whenRefused(arm.get(id, networkApiVersion, virtualNetwork), null);

    const range = found === null ? null : rangeOf(found);

    checkSameRange(choices.addressRange, range, id);
    checkNoTakenRanges(choices.takenRanges, id);

    const kept: PlannedNetwork = {
      input: { kind: "virtual-network", id, name: nameOf(id), wanted: true, existing: { tags: found?.tags ?? {} } },
      item: range === null ? {} : { addressRange: range },
      notices: [],
      endpointSubnet: `${id}/subnets/${endpointSubnetName}`,
    };

    // An Environment in a subnet someone else made: its endpoints go where `--endpoint-subnet` says, or into the subnet azine makes there.
    if (!sameId(subnet, `${id}/subnets/${environmentSubnetName}`) && choices.needsEndpoint) {
      const planned = await planEndpointSubnet(arm, { vnetId: id, vnet: found, environmentSubnet: subnet, named: choices.endpointSubnet });

      kept.endpointSubnet = planned.id;
      kept.subnets = [planned.row];
    }

    return kept;
  }

  if (choices.brought !== undefined) return planBroughtNetwork(arm, choices, choices.brought);

  if (network !== "vnet") {
    checkNoRanges(choices, "this deploy's new Environment goes on Azure's default network");

    return null;
  }

  // A Project linked to the default network doesn't change shape by flag, even once its Environment is gone.
  if (choices.linkedNetwork === "default") {
    throw new AzineError("INVALID_ARGUMENTS", "This folder is linked to Azure's default network in azine.json; --network vnet would change the Project's network", {
      next: { kind: "project-on-default-network" },
    });
  }

  // A Functions-only Project's VNet: its first Environment goes into it, its subnets added beside the Function Apps'.
  const functionsVnet = choices.resourceGroup.exists ? await arm.get(choices.vnets.project, networkApiVersion, virtualNetwork) : null;
  const id = choices.vnets.beside;

  if (functionsVnet !== null) {
    // Another Project's is never written.
    refuseTaken(choices.projectId, functionsVnet);

    if (!(sameId(choices.vnets.project, id) && madeWithEnvironment(functionsVnet))) return intoProjectVnet(choices, functionsVnet);
  }

  const name = nameOf(id);

  const [existing, listed] = await Promise.all([choices.resourceGroup.exists ? arm.get(id, networkApiVersion, virtualNetwork) : Promise.resolve(null), listNetworks(arm, choices.subscription)]);

  // Made by an earlier deploy cut short: its range stays.
  if (existing !== null) {
    const range = rangeOf(existing);

    checkSameRange(choices.addressRange, range, id);
    checkNoTakenRanges(choices.takenRanges, id);

    const failed = existing.properties?.provisioningState?.toLowerCase() === "failed";

    const kept: PlannedNetwork = {
      input: { kind: "virtual-network", id, name, location: choices.region, wanted: true, existing: failed ? { tags: existing.tags ?? {}, failed: true } : { tags: existing.tags ?? {} } },
      item: {},
      notices: [],
      endpointSubnet: `${id}/subnets/${endpointSubnetName}`,
    };

    const subnets = range === null ? undefined : subnetsOf(range);

    if (range !== null) kept.item = subnets === undefined ? { addressRange: range } : { addressRange: range, subnets };

    return kept;
  }

  const allocation = await allocateAddressRange({
    resourceGroupId: choices.resourceGroup.id,
    taken: { networks: knownNetworks(listed, id), declared: [...choices.takenRanges] },
    ...(choices.addressRange !== undefined && { override: choices.addressRange }),
  });

  const { range, subnets, overlaps } = usable(allocation);
  const notices: PlanNotice[] = overlaps.length === 0 ? [] : [overlapNotice(range, overlaps)];

  if (!(await choices.readsEveryNetwork())) {
    notices.push({
      kind: "networks-unseen",
      message: `couldn't see VNets outside ${choices.resourceGroup.name}: ${range} avoids only the VNets this login can read and the ranges declared with --taken-range`,
      resourceGroup: choices.resourceGroup.name,
    });
  }

  const item: PlannedNetwork["item"] = { addressRange: range, subnets };

  if (overlaps.length > 0) item.overlaps = overlaps;

  return { input: { kind: "virtual-network", id, name, location: choices.region, wanted: true, existing: null }, item, notices, endpointSubnet: `${id}/subnets/${endpointSubnetName}` };
}

/** Whether the VNet was made for an Environment, by a deploy cut short before it: it has that one's subnet already, or Azure left the VNet Failed, to be sent whole again. */
function madeWithEnvironment(vnet: VirtualNetwork): boolean {
  return vnet.properties?.provisioningState?.toLowerCase() === "failed" || (vnet.properties?.subnets ?? []).some((entry) => entry.name.toLowerCase() === environmentSubnetName);
}

/**
 * A new Environment in the VNet a Functions-only Project got: the VNet
 * kept, and the Environment's /26 and the endpoints' /27 added at their fixed offsets as
 * subnets of their own, never by sending the VNet again, whose PUT would
 * replace the Function Apps' subnet.
 */
function intoProjectVnet(choices: NetworkChoices, vnet: VirtualNetwork): PlannedNetwork {
  const range = rangeOf(vnet);

  checkSameRange(choices.addressRange, range, vnet.id);
  checkNoTakenRanges(choices.takenRanges, vnet.id);

  const subnets = range === null ? undefined : subnetsOf(range);

  if (subnets === undefined) throw new AzineError("INTERNAL_ERROR", `The VNet ${vnet.name} has no range azine can lay its subnets out in`);

  const made = new Set((vnet.properties?.subnets ?? []).map((entry) => entry.name.toLowerCase()));

  const row = (name: string, addressRange: string): PlannedSubnet => ({
    input: { kind: "subnet", id: `${vnet.id}/subnets/${name}`, name, wanted: true, existing: made.has(name.toLowerCase()) ? { tags: {} } : null },
    patch: { ownership: "owned", addressRange },
  });

  return {
    input: { kind: "virtual-network", id: vnet.id, name: vnet.name, location: choices.region, wanted: true, existing: { tags: vnet.tags ?? {} } },
    item: { addressRange: range ?? "" },
    notices: [],
    endpointSubnet: `${vnet.id}/subnets/${endpointSubnetName}`,
    projectOwn: true,
    subnets: [row(environmentSubnetName, subnets.environment), row(endpointSubnetName, subnets.endpoint)],
  };
}

/**
 * A new Environment's network in a subnet someone else made (`--subnet`,
 * read and checked by the caller): the VNet Borrowed, shown with its range
 * and never written (its tags left out, so the diff keeps it as someone
 * else's); the subnet's row, updated only when azine adds Container Apps'
 * delegation; and, for a private endpoint, the endpoint subnet.
 */
async function planBroughtNetwork(arm: ArmClient, choices: NetworkChoices, brought: NonNullable<NetworkChoices["brought"]>): Promise<PlannedNetwork> {
  const id = vnetOfSubnet(brought.subnet.id);
  const range = brought.subnet.vnet === null ? null : rangeOf(brought.subnet.vnet);
  const rows = [broughtSubnetRow(brought.subnet, brought.delegate)];
  let endpointSubnet = `${id}/subnets/${endpointSubnetName}`;

  if (choices.needsEndpoint) {
    const planned = await planEndpointSubnet(arm, { vnetId: id, vnet: brought.subnet.vnet, environmentSubnet: brought.subnet.id, named: choices.endpointSubnet });

    endpointSubnet = planned.id;
    rows.push(planned.row);
  }

  return {
    input: { kind: "virtual-network", id, name: brought.subnet.vnet?.name ?? nameOf(id), wanted: true, existing: { tags: {} } },
    item: range === null ? {} : { addressRange: range },
    notices: [],
    endpointSubnet,
    environmentSubnet: brought.subnet.id,
    subnets: rows,
  };
}

/** What decides a Function App's network: where the Project is, and its network choices. */
type FunctionsNetworkChoices = {
  subscription: string;
  resourceGroup: { name: string; id: string; exists: boolean };
  projectId: string;
  /** The Project's VNets by the names that hold (`vnetIds`). */
  vnets: { project: string; beside: string };
  /** The Project's Environment's ID, when it has or gets one (a mixed Project); null for a Functions-only one. */
  environmentId: string | null;
  /** That Environment as Azure has it; null when it doesn't exist (yet). */
  environment: ManagedEnvironment | null;
  network: "vnet" | "default" | undefined;
  linkedNetwork: "vnet" | "default" | undefined;
  addressRange: string | undefined;
  takenRanges: readonly string[];
  region: string;
  /** The VNet someone else made that the Function Apps join (`borrowedFunctionsVnet`), read before the region; null for none. */
  borrowed: BorrowedFunctionsVnet | null;
  /** `--functions-subnet`, or `azine.json`'s `functionsSubnet`. */
  functionsSubnet: string | undefined;
  /** `--endpoint-subnet`, or `azine.json`'s `endpointSubnet`. */
  endpointSubnet: string | undefined;
  /** The Project's registry is private (`--private-registry`, `azine.json`'s `registryPrivate`): its endpoint's subnet may be still to come. */
  privateRegistry: boolean;
  /** Every Environment the login can list. */
  environments: () => Promise<ManagedEnvironment[]>;
  readsEveryNetwork: () => Promise<boolean>;
};

/** A VNet someone else made that a Project's Function Apps join: its ID, the Environment's subnet there (none in a Functions-only Project), and the VNet as read (null when the login can't). */
type BorrowedFunctionsVnet = { vnetId: string; environmentSubnet: string | null; vnet: VirtualNetwork | null };

/**
 * Where the Function Apps' VNet is someone else's: the VNet of the
 * Environment's subnet when that isn't the `environment` subnet of a VNet
 * azine made in the Project's group (an existing Environment's, or a new
 * one's `--subnet`); in a Functions-only Project, the VNet of
 * `--functions-subnet`, which alone is enough. Null
 * otherwise: azine's own VNet, or none.
 */
export function borrowedFunctionsVnetId(at: { groupId: string; environmentId: string | null; environment: ManagedEnvironment | null; subnet: string | undefined; functionsSubnet: string | undefined }): { vnetId: string; environmentSubnet: string | null } | null {
  const environmentSubnet = at.environment === null ? (at.subnet ?? null) : (at.environment.properties?.vnetConfiguration?.infrastructureSubnetId ?? null);

  if (environmentSubnet !== null) {
    const id = vnetOfSubnet(environmentSubnet);
    const own = sameId(groupOf(id), at.groupId) && sameId(environmentSubnet, `${id}/subnets/${environmentSubnetName}`);

    return own ? null : { vnetId: id, environmentSubnet };
  }

  if (at.environmentId === null && at.functionsSubnet !== undefined && isSubnetId(at.functionsSubnet)) return { vnetId: vnetOfSubnet(at.functionsSubnet), environmentSubnet: null };

  return null;
}

/** Reads a VNet someone else made; null when the login can't. */
export async function readBorrowedVnet(arm: ArmClient, vnetId: string): Promise<VirtualNetwork | null> {
  return whenRefused(arm.get(vnetId, networkApiVersion, virtualNetwork), null);
}

/** INVALID_ARGUMENTS for `--functions-subnet` in a Project whose VNet is azine's, or that has none. */
function functionsSubnetUnused(why: "azine's" | "default"): AzineError {
  const reason = why === "default" ? "this Project's Environment is on Azure's default network" : "this Project's VNet is azine's";

  return new AzineError("INVALID_ARGUMENTS", `--functions-subnet names the Function Apps' subnet in a VNet someone else made, and ${reason}`, {
    next: { kind: "functions-subnet-refused" },
    details: { argument: "--functions-subnet" },
  });
}

/** A Function App's part of the Project's VNet: the VNet's row and the Function Apps' subnet's, with what each item carries; the subnet the App joins. */
type PlannedFunctionsNetwork = {
  vnet: { input: PlanInput; item: Pick<PlanItem, "addressRange" | "subnets" | "overlaps"> };
  subnet: PlannedSubnet;
  notices: PlanNotice[];
};

/**
 * The Project's VNet as a Function App joins it: the VNet a Functions-only
 * Project got (`vnetIds`) when it exists; else the Environment's,
 * when azine made it in the Project's group; else, for `--network vnet`, a
 * new one, laid out as `subnetsOf` lays it when a new Environment comes
 * with it, else its range alone. The Function Apps' /27 at `.96` goes in it. In a VNet someone
 * else made, the subnet `--functions-subnet` names, or one azine makes in
 * its first free space (`planFunctionsSubnet`). Null when the Project is on
 * Azure's default network. Refuses as `planNetwork` does, before any write.
 */
export async function planFunctionsNetwork(arm: ArmClient, choices: FunctionsNetworkChoices): Promise<PlannedFunctionsNetwork | null> {
  const group = choices.resourceGroup;
  const { project: projectVnet, beside } = choices.vnets;
  const read = (id: string) => (group.exists ? arm.get(id, networkApiVersion, virtualNetwork) : Promise.resolve(null));
  const functionsVnet = await read(projectVnet);
  const named = choices.functionsSubnet;

  if (functionsVnet !== null) {
    // Another Project's is never written.
    refuseTaken(choices.projectId, functionsVnet);

    if (named !== undefined) throw functionsSubnetUnused("azine's");

    return joined(choices, functionsVnet);
  }

  if (choices.borrowed !== null) return borrowedJoin(arm, choices, choices.borrowed);

  const { environment } = choices;

  if (environment !== null) {
    const subnet = environment.properties?.vnetConfiguration?.infrastructureSubnetId ?? null;

    if (named !== undefined) throw functionsSubnetUnused(subnet === null ? "default" : "azine's");

    if (subnet === null) return null;

    // The Environment's VNet azine made in the Project's group, its own or another Project's (a Shared Environment's): the subnet at `.96`.
    const found = await read(vnetOfSubnet(subnet));

    return found === null ? null : joined(choices, found);
  }

  if (named !== undefined) throw functionsSubnetUnused(choices.network === "vnet" ? "azine's" : "default");

  if (choices.network !== "vnet") return null;

  if (choices.linkedNetwork === "default") {
    throw new AzineError("INVALID_ARGUMENTS", "This folder is linked to Azure's default network in azine.json; --network vnet would change the Project's network", {
      next: { kind: "project-on-default-network" },
    });
  }

  const id = choices.environmentId === null ? projectVnet : beside;
  const [existing, listed] = await Promise.all([id === projectVnet ? Promise.resolve(null) : read(id), listNetworks(arm, choices.subscription)]);

  // Made by an earlier deploy cut short, beside the Environment it was for.
  if (existing !== null) return joined(choices, existing);

  const allocation = await allocateAddressRange({ resourceGroupId: group.id, taken: { networks: knownNetworks(listed, id), declared: [...choices.takenRanges] }, ...(choices.addressRange !== undefined && { override: choices.addressRange }) });
  const { range, subnets, overlaps } = usable(allocation);
  const notices: PlanNotice[] = overlaps.length === 0 ? [] : [overlapNotice(range, overlaps)];

  if (!(await choices.readsEveryNetwork())) {
    notices.push({ kind: "networks-unseen", message: `couldn't see VNets outside ${group.name}: ${range} avoids only the VNets this login can read and the ranges declared with --taken-range`, resourceGroup: group.name });
  }

  // Beside a new Environment, the VNet is laid out as the Container Apps' Plan lays it, whichever App's apply makes it first.
  const item: PlannedFunctionsNetwork["vnet"]["item"] = { addressRange: range, ...(choices.environmentId !== null && { subnets }), ...(overlaps.length > 0 && { overlaps }) };

  return {
    vnet: { input: { kind: "virtual-network", id, name: nameOf(id), location: choices.region, wanted: true, existing: null }, item },
    subnet: functionsSubnetRow(id, range, false),
    notices,
  };
}

/** The Function Apps' subnet in a VNet azine made with range `range`: its row, made by the first Function App's apply. */
function functionsSubnetRow(vnetId: string, range: string, exists: boolean): PlannedSubnet {
  const addressRange = functionsSubnetOf(range);

  if (addressRange === null) throw new AzineError("INTERNAL_ERROR", `The VNet ${nameOf(vnetId)}'s range ${range} has no room for the Function Apps' subnet`);

  return { input: { kind: "subnet", id: `${vnetId}/subnets/${functionsSubnetName}`, name: functionsSubnetName, wanted: true, existing: exists ? { tags: {} } : null }, patch: { ownership: "owned", addressRange } };
}

/** The Project's existing VNet, kept, and the Function Apps' subnet in it. */
function joined(choices: FunctionsNetworkChoices, vnet: VirtualNetwork): PlannedFunctionsNetwork {
  const range = rangeOf(vnet);

  checkSameRange(choices.addressRange, range, vnet.id);
  checkNoTakenRanges(choices.takenRanges, vnet.id);

  if (range === null) throw new AzineError("INTERNAL_ERROR", `The VNet ${vnet.name} has no range`);

  const failed = vnet.properties?.provisioningState?.toLowerCase() === "failed";
  const exists = (vnet.properties?.subnets ?? []).some((entry) => entry.name.toLowerCase() === functionsSubnetName);
  const subnets = subnetsOf(range);

  return {
    vnet: {
      input: { kind: "virtual-network", id: vnet.id, name: vnet.name, location: choices.region, wanted: true, existing: failed ? { tags: vnet.tags ?? {}, failed: true } : { tags: vnet.tags ?? {} } },
      // A VNet sent again (Failed) keeps the subnets it has: one beside an Environment is laid out as `subnetsOf` lays it.
      item: { addressRange: range, ...((vnet.properties?.subnets ?? []).some((entry) => entry.name === environmentSubnetName) && subnets !== undefined && { subnets }) },
    },
    subnet: functionsSubnetRow(vnet.id, range, exists),
    notices: [],
  };
}

/**
 * A VNet someone else made, kept as it is (Borrowed: shown with its range,
 * never written, its tags left out), and the Function Apps' subnet in it.
 */
async function borrowedJoin(arm: ArmClient, choices: FunctionsNetworkChoices, borrowed: BorrowedFunctionsVnet): Promise<PlannedFunctionsNetwork> {
  const planned = await planFunctionsSubnet(arm, {
    vnetId: borrowed.vnetId,
    vnet: borrowed.vnet,
    environmentSubnet: borrowed.environmentSubnet,
    endpointSubnet: choices.endpointSubnet,
    // The endpoints' subnet azine makes for a private registry, when no --endpoint-subnet names one and it isn't there yet.
    endpointToCome:
      choices.privateRegistry &&
      borrowed.environmentSubnet !== null &&
      choices.endpointSubnet === undefined &&
      !(borrowed.vnet?.properties?.subnets ?? []).some((entry) => entry.name.toLowerCase() === madeEndpointSubnetName),
    named: choices.functionsSubnet,
    environments: choices.environments,
    region: choices.region,
  });

  const range = borrowed.vnet === null ? null : rangeOf(borrowed.vnet);

  return {
    vnet: { input: { kind: "virtual-network", id: borrowed.vnetId, name: borrowed.vnet?.name ?? nameOf(borrowed.vnetId), wanted: true, existing: { tags: {} } }, item: range === null ? {} : { addressRange: range } },
    subnet: planned.row,
    notices: [],
  };
}


/** Whether a login can read VNets across the subscription, so the VNet list holds every one. */
export function readsEveryNetwork(arm: ArmClient, subscription: string): Promise<boolean> {
  return allowsAtSubscription(arm, subscription, "Microsoft.Network/virtualNetworks/read");
}

/**
 * The range azine would give a new Environment's VNet, before the Plan, for
 * a person to keep or change: the range a VNet left by a deploy cut short
 * (`vnetId`) already has (`made`), else the allocation's, from the same list and
 * rules as the Plan. `unseen` when the login couldn't read VNets outside
 * its group, so the range is a best guess.
 * ADDRESS_BAND_FULL and a malformed `--taken-range` as the Plan refuses them.
 */
export async function proposedAddressRange(
  arm: ArmClient,
  at: { subscription: string; resourceGroup: { name: string; id: string; exists: boolean }; takenRanges: readonly string[]; vnetId: string },
): Promise<{ range: string; made: boolean; unseen: boolean }> {
  const id = at.vnetId;
  const [existing, listed, every] = await Promise.all([at.resourceGroup.exists ? arm.get(id, networkApiVersion, virtualNetwork) : Promise.resolve(null), listNetworks(arm, at.subscription), readsEveryNetwork(arm, at.subscription)]);
  const range = existing === null ? null : rangeOf(existing);

  if (range !== null) return { range, made: true, unseen: !every };

  const allocation = await allocateAddressRange({ resourceGroupId: at.resourceGroup.id, taken: { networks: knownNetworks(listed, id), declared: [...at.takenRanges] } });

  return { range: usable(allocation).range, made: false, unseen: !every };
}

/** The subnets of a range azine made: the Environment's /26 at its start, the endpoints' /27 after it. */
function subnetsOf(range: string): AddressSubnets | undefined {
  const checked = checkAddressRange(range, { networks: [], declared: [] });

  return checked.kind === "range" ? checked.subnets : undefined;
}

/** A range the VNet gets: its subnets, and the taken ranges it overlaps (a warning). */
type UsableRange = { range: string; subnets: AddressSubnets; overlaps: AddressOverlap[] };

/** The range an allocation gives, with what it overlaps (a warning); an error for no range at all. */
function usable(allocation: AddressAllocation): UsableRange {
  switch (allocation.kind) {
    case "range":
      return { range: allocation.range, subnets: allocation.subnets, overlaps: [] };

    case "taken": {
      const subnets = subnetsOf(allocation.range);

      if (subnets === undefined) throw new AzineError("INTERNAL_ERROR", `${allocation.range} passed the allocation's checks but has no subnets`);

      return { range: allocation.range, subnets, overlaps: allocation.overlaps };
    }

    case "band-full":
      throw new AzineError("ADDRESS_BAND_FULL", `No /${allocation.band.blockSize} is free in the address band ${allocation.band.start} to ${allocation.band.end}: every block overlaps a VNet azine can see or a range declared taken`, {
        next: { kind: "address-band-full" },
        details: { band: allocation.band },
      });

    case "invalid":
      throw new AzineError("INVALID_ARGUMENTS", `${argumentNames[allocation.argument]}: ${allocation.problem}`, {
        next: { kind: "range-invalid", range: allocation.argument === "taken-range" ? "taken-range" : "address-range" },
        details: { argument: allocation.argument, value: allocation.value },
      });
  }
}

/** Refuses an `--address-range` that differs from the range of the VNet the Environment already has: a VNet's range doesn't change. */
function checkSameRange(asked: string | undefined, range: string | null, vnet: string): void {
  if (asked === undefined || range === null || asked === range) return;

  throw new AzineError("INVALID_ARGUMENTS", `The Environment's VNet ${nameOf(vnet)} has the range ${range}; --address-range ${asked} would change it, which azine doesn't do`, {
    next: { kind: "address-range-fixed" },
  });
}

/**
 * Refuses `--address-range` and `--taken-range` for an Environment that
 * gets no VNet: they would change nothing. The CLI refuses them without
 * `--network vnet` before a login, except beside `--registry`, whose
 * registry may be a private one that implies the VNet.
 */
function checkNoRanges(choices: Pick<NetworkChoices, "addressRange" | "takenRanges">, why: string): void {
  const ranges: RangeChoice[] = [...(choices.addressRange === undefined ? [] : ["address-range" as const]), ...(choices.takenRanges.length === 0 ? [] : ["taken-range" as const])];
  const given = ranges.map((range) => `--${range}`).join(" and ");

  if (given === "") return;

  throw new AzineError("INVALID_ARGUMENTS", `${given} ${given.includes(" and ") ? "are" : "is"} for a VNet, and ${why}; nothing was changed`, {
    next: { kind: "ranges-need-vnet", ranges },
  });
}

/** Refuses `--taken-range` once the VNet exists: it only steers the pick of a new VNet's range, so it would change nothing, and an agent mustn't believe it did. */
function checkNoTakenRanges(takenRanges: readonly string[], vnet: string): void {
  if (takenRanges.length === 0) return;

  throw new AzineError("INVALID_ARGUMENTS", `--taken-range is read only on the deploy that makes the VNet: ${nameOf(vnet)} exists, and its range doesn't change; nothing was deployed`, {
    next: { kind: "taken-range-unused" },
  });
}

/**
 * ENVIRONMENT_NO_VNET for an Environment on Azure's default network, before
 * any write: asked into a VNet, or with a private registry (`forRegistry`),
 * which only a VNet reaches. `exists`: the Environment is there already, so
 * it can't join one; else it is new, and goes on the default network
 * without `--network vnet`.
 */
export function noVnet(environment: string, forRegistry?: { registry: string; exists: boolean }): AzineError {
  if (forRegistry === undefined) {
    return new AzineError("ENVIRONMENT_NO_VNET", `Environment ${environment} is on Azure's default network, and an Environment can't join a VNet once it exists; nothing was changed`, {
      next: { kind: "environment-no-vnet" },
      details: { environment },
    });
  }

  const where = forRegistry.exists ? "is on Azure's default network, and an Environment can't join a VNet once it exists" : "would go on Azure's default network, as no --network vnet was given";

  return new AzineError("ENVIRONMENT_NO_VNET", `Environment ${environment} ${where}; the private registry ${forRegistry.registry} is reached only from inside a VNet, so its Apps couldn't pull from it; nothing was changed`, {
    next: { kind: "private-registry-no-vnet", exists: forRegistry.exists },
    details: { environment, registry: forRegistry.registry },
  });
}

/**
 * The overlaps a VNet azine just made has that its Plan didn't warn of:
 * another VNet that took an overlapping range meanwhile (two deploys
 * picking the same block within seconds). Read once the VNet exists, as
 * the `address-range-overlap` notice names them; the deploy goes on.
 */
async function overlapsAfterCreate(arm: ArmClient, subscription: string, vnet: PlanItem): Promise<OverlapNotice | null> {
  if (vnet.addressRange === undefined) return null;

  const listed = await listNetworks(arm, subscription);
  const checked = checkAddressRange(vnet.addressRange, { networks: knownNetworks(listed, vnet.id), declared: [] });

  if (checked.kind !== "taken") return null;

  const warned = new Set((vnet.overlaps ?? []).map((entry) => `${entry.source.toLowerCase()}|${entry.prefix}`));
  const fresh = checked.overlaps.filter((entry) => !warned.has(`${entry.source.toLowerCase()}|${entry.prefix}`));

  return fresh.length === 0 ? null : overlapNotice(vnet.addressRange, fresh);
}

/**
 * The VNet's and subnets' steps of an apply, before anything goes into
 * them, as each Target's apply runs them (a Function App's may be the
 * first to make the Project's VNet): the VNet, read again once made for a
 * VNet that took an overlapping range meanwhile (its notice returned);
 * then each subnet row, made, or a brought one delegated. `step` runs one
 * item's change once, as the apply tracks it.
 */
export async function applyNetwork(arm: ArmClient, plan: Plan, deps: Pick<EngineDeps, "logger">, step: (entry: PlanItem, change: () => Promise<void>) => Promise<void>): Promise<PlanNotice[]> {
  const vnet = plan.items.find((entry) => entry.kind === "virtual-network");
  const notices: PlanNotice[] = [];

  if (vnet !== undefined) {
    await step(vnet, async () => {
      await arm.put(vnet.id, networkApiVersion, vnetBody(vnet), virtualNetwork);

      if (vnet.action !== "create") return;

      const raced = await overlapsAfterCreate(arm, plan.subscription, vnet);

      if (raced === null) return;

      deps.logger.log("warn", "network.overlap", { range: raced.range, overlaps: raced.overlaps.map((entry) => `${entry.source} ${entry.prefix}`).join(", ") });
      notices.push(raced);
    });
  }

  for (const entry of plan.items.filter((candidate) => candidate.kind === "subnet")) {
    await step(entry, async () => {
      const sent = entry.action === "create" ? newSubnetBody(entry) : await delegatedSubnetBody(arm, entry.id);

      await arm.put(entry.id, networkApiVersion, sent, subnetSchema);
    });
  }

  return notices;
}

/**
 * The body of a VNet azine makes: its range, the Environment subnet
 * delegated to Container Apps, and the endpoint subnet (Learn, "Virtual
 * Networks - Create Or Update", the delegated-subnets example). A
 * Functions-only Project's VNet has no `subnets` on its item: its range
 * alone, the Function Apps' subnet made on its own after it.
 */
function vnetBody(item: PlanItem): Json {
  if (item.addressRange === undefined) throw new AzineError("INTERNAL_ERROR", `The Plan creates ${item.name} without its range`);

  if (item.subnets === undefined) return { location: item.location ?? null, tags: item.tags ?? {}, properties: { addressSpace: { addressPrefixes: [item.addressRange] } } };

  return {
    location: item.location ?? null,
    tags: item.tags ?? {},
    properties: {
      addressSpace: { addressPrefixes: [item.addressRange] },
      subnets: [
        {
          name: environmentSubnetName,
          properties: { addressPrefix: item.subnets.environment, delegations: [{ name: "Microsoft.App.environments", properties: { serviceName: "Microsoft.App/environments" } }] },
        },
        { name: endpointSubnetName, properties: { addressPrefix: item.subnets.endpoint } },
      ],
    },
  };
}
