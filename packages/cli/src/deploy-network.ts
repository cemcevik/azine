
import { AzineError, registryZoneName } from "@azine/engine";

import { stringValue, stringValues } from "./flag-values.ts";

import type { Invocation } from "./cli.ts";
import type { FirstDeployAnswers, NetworkFlags } from "./deploy-screens.tsx";
import type { InfrastructureChoices, Link, Plan } from "@azine/engine";

// A deploy's network: the network flags checked against the
// Link before anything reaches Azure, what the first deploy's answers chose,
// and what the Link records of the network once the Plan is applied.

/** The network a deploy asks for: from `--network`, `--address-range`, `--taken-range` and `--private-registry`, else the Link's. */
export type NetworkAnswers = Pick<InfrastructureChoices, "network" | "linkedNetwork" | "addressRange" | "takenRanges" | "privateRegistry" | "stagingRegistry" | "subnet" | "endpointSubnet" | "functionsSubnet" | "dnsZones">;

/** The network flags as given, each read once. */
type GivenNetwork = {
  network: string | undefined;
  addressRange: string | undefined;
  takenRanges: string[];
  privateRegistry: boolean;
  subnet: string | undefined;
  endpointSubnet: string | undefined;
  functionsSubnet: string | undefined;
  dnsZones: string[];
};

export function givenNetwork(invocation: Invocation): GivenNetwork {
  const { values } = invocation;

  return {
    network: stringValue(values, "network"),
    addressRange: stringValue(values, "address-range"),
    takenRanges: stringValues(values, "taken-range"),
    privateRegistry: values["private-registry"] === true,
    subnet: stringValue(values, "subnet"),
    endpointSubnet: stringValue(values, "endpoint-subnet"),
    functionsSubnet: stringValue(values, "functions-subnet"),
    dnsZones: stringValues(values, "dns-zone"),
  };
}

/** The network flags as the first-deploy questions read them (`--network` already checked to be vnet or default); `copied`: the network a copy's azine.json asks for, undefined for any other deploy. */
export function networkFlagsOf(given: GivenNetwork, answers: NetworkAnswers, copied: "vnet" | "default" | undefined): NetworkFlags {
  // What a flag chose goes before what a copy's azine.json asks for.
  const flag = given.network === "vnet" || given.network === "default" ? given.network : undefined;
  const inherited = flag === undefined && answers.network === undefined ? copied : undefined;

  return {
    flag: flag ?? inherited,
    ...(copied !== undefined && { copied: true as const }),
    ...(inherited !== undefined && { inherited: true as const }),
    // A subnet someone else made settles the network questions: the Environment's, or the Function Apps'.
    subnet: answers.subnet !== undefined || answers.functionsSubnet !== undefined,
    addressRange: answers.addressRange,
    takenRanges: answers.takenRanges ?? [],
  };
}

/**
 * The network answers from flags and the Link, checked before anything
 * reaches Azure: an unknown `--network`, a range flag without
 * `--network vnet`, or a flag that contradicts the Link is
 * `INVALID_ARGUMENTS`. A Link without `network` (an older one) reads as the
 * default network; `--network vnet` over it reaches the Plan, which
 * refuses it: `ENVIRONMENT_NO_VNET` while its Environment exists,
 * `INVALID_ARGUMENTS` once it is gone. `--private-registry` implies
 * `--network vnet` (a private registry is reached only from inside a VNet),
 * so with `--network default` it is `INVALID_ARGUMENTS`. What the flags
 * say about a subnet or zone someone else made is the engine's to refuse.
 */
export function networkOf(given: GivenNetwork, link: Link | null, registryFlag: string | undefined): NetworkAnswers {
  const { network: flag, addressRange: rangeFlag, takenRanges } = given;
  const stage = link === null ? undefined : link.stages.production;
  const linked = stage === undefined ? undefined : (stage.network ?? "default");
  const privateRegistry = given.privateRegistry || stage?.registryPrivate === true;

  if (privateRegistry && flag === "default") {
    throw new AzineError("INVALID_ARGUMENTS", "A private registry is reached only from inside a VNet, and --network default asks for Azure's default network", {
      hint: "run azine deploy again with --private-registry and without --network default (it implies --network vnet), or without --private-registry",
    });
  }

  if (flag !== undefined && flag !== "vnet" && flag !== "default") {
    throw new AzineError("INVALID_ARGUMENTS", `--network ${flag} is not a network: it is vnet or default`, { hint: "run azine deploy again with --network vnet or --network default" });
  }

  if (flag === "default" && linked === "vnet") {
    throw new AzineError("INVALID_ARGUMENTS", "This folder is linked to an Environment in a VNet in azine.json; --network default would move the Project", {
      hint: "run azine deploy again without --network; moving a Project is azine destroy, then azine deploy",
    });
  }

  // A private registry, or a subnet someone else made (the Environment's or the Function Apps'), implies the VNet.
  const network = flag ?? linked ?? (privateRegistry || given.subnet !== undefined || given.functionsSubnet !== undefined ? "vnet" : undefined);

  // Beside --registry the engine decides: an existing private registry brings the VNet.
  if ((rangeFlag !== undefined || takenRanges.length > 0) && network !== "vnet" && registryFlag === undefined) {
    const named = [...(rangeFlag === undefined ? [] : ["--address-range"]), ...(takenRanges.length === 0 ? [] : ["--taken-range"])].join(" and ");

    throw new AzineError("INVALID_ARGUMENTS", `${named} ${named.includes(" and ") ? "are" : "is"} for a VNet, and this deploy's Environment ${flag === "default" ? "is asked for on" : "goes on"} Azure's default network`, {
      hint: `run azine deploy again with --network vnet to make the Environment's VNet, or without ${named}`,
    });
  }

  if (rangeFlag !== undefined && stage?.addressRange !== undefined && rangeFlag !== stage.addressRange) {
    throw new AzineError("INVALID_ARGUMENTS", `This folder is linked to the address range ${stage.addressRange} in azine.json; --address-range ${rangeFlag} would change the VNet's range`, {
      hint: "run azine deploy again without --address-range; a new range is azine destroy, then azine deploy",
    });
  }

  const answers: NetworkAnswers = {};
  const addressRange = rangeFlag ?? stage?.addressRange;

  if (network !== undefined) answers.network = network;

  if (linked !== undefined && linked !== network) answers.linkedNetwork = linked;

  if (addressRange !== undefined) answers.addressRange = addressRange;

  if (takenRanges.length > 0) answers.takenRanges = takenRanges;

  if (privateRegistry) answers.privateRegistry = true;

  if (stage?.stagingRegistry !== undefined) answers.stagingRegistry = stage.stagingRegistry;

  return { ...answers, ...broughtOf(given, link) };
}

/**
 * `--subnet`, `--endpoint-subnet` and `--dns-zone`, else the Link's: a
 * flag that differs from the Link is `INVALID_ARGUMENTS` (it would move the
 * Project), and `--dns-zone` without `=` names no zone. Whether a value is
 * a subnet's ID, a zone azine uses, or fits the other network flags is the
 * engine's to say (`planInfrastructure`).
 */
function broughtOf(given: GivenNetwork, link: Link | null): Pick<InfrastructureChoices, "subnet" | "endpointSubnet" | "functionsSubnet" | "dnsZones"> {
  const stage = link === null ? undefined : link.stages.production;

  for (const [flag, value, linked] of [
    ["--subnet", given.subnet, stage?.subnet],
    ["--endpoint-subnet", given.endpointSubnet, stage?.endpointSubnet],
    ["--functions-subnet", given.functionsSubnet, stage?.functionsSubnet],
  ] as const) {
    if (value === undefined || link === null || value.toLowerCase() === (linked ?? "").toLowerCase()) continue;

    throw new AzineError("INVALID_ARGUMENTS", `This folder is linked in azine.json to ${linked === undefined ? "no subnet of its own" : `the subnet ${linked}`}; ${flag} ${value} would move the Project`, {
      hint: `run azine deploy again without ${flag}; moving a Project is azine destroy, then azine deploy`,
    });
  }

  const dnsZones = { ...stage?.dnsZones };

  for (const zone of given.dnsZones) {
    const [name = "", id] = zone.split(/=(.*)/s);

    if (id === undefined || id === "") {
      throw new AzineError("INVALID_ARGUMENTS", `--dns-zone ${zone} names no zone: it is <name>=<zone ID>`, {
        hint: `run azine deploy again with --dns-zone ${registryZoneName}=/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.Network/privateDnsZones/${registryZoneName}`,
      });
    }

    const linked = stage?.dnsZones?.[name];

    if (link !== null && linked?.toLowerCase() !== id.toLowerCase()) {
      throw new AzineError("INVALID_ARGUMENTS", `This folder is linked in azine.json to ${linked === undefined ? `no ${name} zone of its own` : `the zone ${linked}`}; --dns-zone would move the registry's records`, {
        hint: "run azine deploy again without --dns-zone; moving a Project is azine destroy, then azine deploy",
      });
    }

    dnsZones[name] = id;
  }

  const subnet = given.subnet ?? stage?.subnet;
  const endpointSubnet = given.endpointSubnet ?? stage?.endpointSubnet;
  const functionsSubnet = given.functionsSubnet ?? stage?.functionsSubnet;

  return {
    ...(subnet !== undefined && { subnet }),
    ...(endpointSubnet !== undefined && { endpointSubnet }),
    ...(functionsSubnet !== undefined && { functionsSubnet }),
    ...(Object.keys(dnsZones).length > 0 && { dnsZones }),
  };
}

/**
 * Refuses the flags that shape a Container Apps Environment or registry
 * on a deploy of a Project with no Container App:
 * `--subnet` names a new Environment's subnet (the Function
 * Apps' is `--functions-subnet`), and `--private-registry`,
 * `--endpoint-subnet` and `--dns-zone` a registry's; each is asked about
 * when the Project gets its first Container App. `INVALID_ARGUMENTS`.
 */
export function refuseContainerAppsFlags(given: GivenNetwork): void {
  if (given.subnet !== undefined) {
    throw new AzineError("INVALID_ARGUMENTS", "--subnet names a new Environment's subnet, and no App of this deploy goes to Container Apps", {
      hint: "run azine deploy again with --functions-subnet set to the Function Apps' subnet, or without --subnet",
      details: { argument: "--subnet" },
    });
  }

  const registryFlag = given.privateRegistry ? "--private-registry" : given.endpointSubnet !== undefined ? "--endpoint-subnet" : given.dnsZones.length > 0 ? "--dns-zone" : null;

  if (registryFlag === null) return;

  throw new AzineError("INVALID_ARGUMENTS", `${registryFlag} is for a Container Apps registry, and no App of this deploy goes to Container Apps`, {
    hint: `run azine deploy again without ${registryFlag}; it's asked when the Project gets its first Container App`,
    details: { argument: registryFlag },
  });
}

/** The network a person's answers chose, as the flags would: a private registry and a VNet bring `--network vnet`, No to the VNet `--network default`, and the range kept or typed `--address-range`. */
export function askedNetwork(asked: FirstDeployAnswers | null): Pick<InfrastructureChoices, "network" | "privateRegistry" | "addressRange"> {
  const network = asked?.network;

  if (network === undefined) return {};

  return {
    ...(network.privateRegistry === true && { privateRegistry: true, network: "vnet" as const }),
    ...(network.vnet !== undefined && { network: network.vnet ? ("vnet" as const) : ("default" as const) }),
    ...(network.addressRange !== undefined && { addressRange: network.addressRange }),
  };
}

/**
 * The Link's network: `vnet` with the range of a VNet azine makes for the
 * Project, or `default`; its private registry's, when it has one; and what
 * someone else made that it uses: the subnet, the endpoints' subnet named
 * with `--endpoint-subnet` (one azine made there isn't recorded: the
 * destroy finds it by its name) and `--dns-zone`'s zones.
 */
export function linkedNetwork(
  plan: Plan,
  choices: InfrastructureChoices,
): Pick<Link["stages"]["production"], "network" | "addressRange" | "registryPrivate" | "stagingRegistry" | "subnet" | "endpointSubnet" | "functionsSubnet" | "dnsZones"> {
  const vnet = plan.items.find((entry) => entry.kind === "virtual-network");
  const staging = plan.items.find((entry) => entry.kind === "staging-registry");
  // A private registry and its staging registry, which a later deploy and destroy find by these names.
  const registryFields = staging === undefined ? {} : { registryPrivate: true as const, stagingRegistry: staging.name };

  // A Functions-only VNet Project whose first Container App went to an Environment outside its VNet stays in its VNet.
  if (vnet === undefined && choices.network === "vnet" && choices.addressRange !== undefined) return { network: "vnet", addressRange: choices.addressRange, ...registryFields };

  if (vnet === undefined) return { network: "default", ...registryFields };

  const broughtFields = {
    ...(choices.subnet !== undefined && { subnet: choices.subnet }),
    ...(choices.subnet !== undefined && choices.endpointSubnet !== undefined && { endpointSubnet: choices.endpointSubnet }),
    // The Function Apps' subnet named with --functions-subnet (one azine made there isn't recorded: the destroy finds it by its name).
    ...(choices.functionsSubnet !== undefined && { functionsSubnet: choices.functionsSubnet }),
    ...(staging !== undefined && choices.dnsZones !== undefined && { dnsZones: choices.dnsZones }),
  };

  return { ...(vnet.ownership === "owned" && vnet.addressRange !== undefined ? { network: "vnet", addressRange: vnet.addressRange } : { network: "vnet" }), ...registryFields, ...broughtFields };
}
