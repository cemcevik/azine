// A deploy's next steps worded as the CLI says them: the flags to run
// `azine deploy` again with, or what to set right in Azure before it.

import { groupDeleteTime } from "@azine/engine";

import type { DeployNextStep } from "@azine/engine";

/** The way round a missing Preview group on a production deploy, after its hint; `describeEnvelope` puts it on a line of its own. */
export const productionWayRound = "; on a production deploy: untick Preview and Development instead";

/** What to run instead of waiting for a deleting group, by what it holds. */
const insteadOfWaiting = {
  registry: "run azine deploy again with --registry set to a registry in another group, or to a new name for one azine makes",
  "dns-zone": "run azine deploy again with --dns-zone set to a zone in another group, or without --dns-zone",
  subnet: "run azine deploy again with --subnet set to a subnet in another group, or without --subnet for a VNet azine makes",
} as const;

/** The first ten regions a hint names, then "…" when there are more. */
function firstRegions(regions: string[]): string {
  return `${regions.slice(0, 10).join(", ")}${regions.length > 10 ? ", …" : ""}`;
}

/** A deploy's `next` as the hint azine prints. */
export function wordDeployNext(next: DeployNextStep): string {
  switch (next.kind) {
    case "environment-in-vnet":
      return "run azine deploy again without --network default, or with --environment set to a new name for an Environment on Azure's default network";
    case "environment-in-subnet":
      return "run azine deploy again without --subnet, or with --environment set to a new name for an Environment in that subnet";
    case "project-on-default-network":
      return "run azine deploy again without --network vnet; a Project in a VNet is azine destroy, then azine deploy --network vnet";
    case "functions-subnet-refused":
      return "run azine deploy again without --functions-subnet";
    case "address-band-full":
      return "run azine deploy again with --address-range set to a range of your own, or declare fewer ranges taken with --taken-range";
    case "range-invalid":
      return `run azine deploy again with --${next.range} set to an IPv4 range in CIDR form, /25 or larger, clear of Container Apps' reserved ranges`;
    case "address-range-fixed":
      return "run azine deploy again without --address-range; a new range is azine destroy, then azine deploy";
    case "ranges-need-vnet":
      return `run azine deploy again with --network vnet to make the Environment's VNet, or without ${next.ranges.map((range) => `--${range}`).join(" and ")}`;
    case "taken-range-unused":
      return "run azine deploy again without --taken-range";
    case "environment-no-vnet":
      return "run azine deploy again with --environment set to a new name and --network vnet to make an Environment in a VNet, or without --network vnet to use this one";
    case "private-registry-no-vnet":
      return next.exists ? "run azine deploy again with --environment set to a new name and --network vnet to make an Environment in a VNet, or with a public registry" : "run azine deploy again with --network vnet, or with a public registry";
    case "subnet-implies-vnet":
      return `run azine deploy again without --network default (--${next.subnet} implies --network vnet)`;
    case "ranges-with-brought-vnet":
      return "run azine deploy again without --address-range and --taken-range";
    case "endpoint-subnet-alone":
      return "run azine deploy again with --subnet set to the Environment's subnet in that VNet, or without --endpoint-subnet for a VNet azine makes";
    case "private-registry-default-network":
      return "run azine deploy again without --network default (the new Environment then goes into a VNet), or with a public registry";
    case "subnet-other":
      return `run azine deploy again with --${next.subnet} set to another subnet's ID, or fix the subnet in the Azure portal first`;
    case "subnet-full-id":
      return `run azine deploy again with --${next.subnet} set to the subnet's full resource ID (its Properties page in the Azure portal shows it)`;
    case "subnet-custom-dns":
      return "run azine deploy again with --subnet set to a subnet in a VNet that uses Azure's DNS, or ask whoever runs those DNS servers to forward privatelink zones to Azure (168.63.129.16)";
    case "endpoint-subnet-needed":
      return "run azine deploy again with --endpoint-subnet set to a subnet of that VNet for the endpoints, or ask the VNet's owner to make one without a delegation";
    case "functions-subnet-needed":
      return `ask the VNet's owner for a /27 subnet for the Function Apps, then run azine deploy again with --functions-subnet set to its ID; or run it with a login that may make subnets in ${next.vnet}`;
    case "environment-subscription":
      return `run azine deploy again with --subscription ${next.subscription}, or with --environment set to an Environment in ${next.deploySubscription}`;
    case "registry-id-invalid":
      return "run azine deploy again with --registry set to a name of 5–50 letters and digits, or to an existing registry's full ID (/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.ContainerRegistry/registries/<name>)";
    case "environment-id-invalid":
      return "run azine deploy again with --environment set to a name of 2–60 lowercase letters, digits and single hyphens, or to an existing Environment's full ID (/subscriptions/<id>/resourceGroups/<group>/providers/Microsoft.App/managedEnvironments/<name>)";
    case "name-invalid":
      return `run azine deploy again with --${next.choice} set to a name of ${next.rules}`;
    case "environment-id-not-found":
      return "run azine deploy again with --environment set to an existing Environment's ID, or to a new name for an Environment azine makes";
    case "registry-id-not-found":
      return "run azine deploy again with --registry set to an existing registry's ID (azine choices registry lists them), or to a new name for a registry azine makes";
    case "registry-is-staging":
      return `run azine deploy again with --registry ${next.privateRegistry}`;
    case "registry-not-private":
      return "run azine deploy again with --registry set to a private registry or a new name azine makes private, or without --private-registry to use this registry as it is; azine can't make an existing registry private yet";
    case "new-group":
      return "run azine deploy again with --resource-group set to a group this login has Owner on (azine choices resource-group lists the ones it sees), or ask the subscription's owner to make the group and give this login Owner on it";
    case "group-region-not-allowed":
      return "run azine deploy again with --resource-group set to a group in an allowed region, or a new one";
    case "region-unsupported":
      return `run azine deploy again with --region set to one of ${firstRegions(next.regions)}`;
    case "functions-region-fixed":
      return next.fixedBy === "project"
        ? `deploy it as a new Project, in a resource group in one of ${firstRegions(next.regions)}, as a Project's region can't change`
        : `deploy into a resource group in one of ${firstRegions(next.regions)}: a new one with --resource-group and --region, as a resource group's region can't change`;
    case "region-not-allowed":
      return `run azine deploy again with --region set to one of ${next.regions.join(", ")}`;
    case "linked-region-not-allowed":
      return `ask the subscription's owner to allow ${next.region}, the Project's region in azine.json, then run azine deploy again`;
    case "preview-before-production":
      return "deploy production first (azine deploy on the default branch), then deploy the Preview again";
    case "preview-group-missing":
      return `ask for ${next.group} in ${next.subscription} with Owner on it, or name another with --preview-group${next.production ? productionWayRound : ""}`;
    case "group-deleting":
      return `wait until ${next.group} is gone (azine status in the Project that destroyed it says destroyed; Azure can take ${groupDeleteTime}), then run azine deploy again`;
    case "group-deleting-holds":
      return next.instead === null ? `wait until ${next.group} is gone (${next.wait}), then run azine deploy again` : `${insteadOfWaiting[next.instead]}; ${next.wait}`;
    case "failed-not-owned":
      return `ask whoever owns ${next.name} to repair or recreate it (its Overview page in the Azure portal shows why it failed), then run azine deploy again`;
    case "picked-gone":
      return `recreate the ${next.what === "Environment" ? next.what : next.what.toLowerCase()} ${next.name} yourself, or name another one in azine.json's stages.production.${next.field} and take "${next.field}" out of stages.production.existing if azine should make it, then run azine deploy again`;
    case "environment-failed":
      return `see why ${next.environment} failed on its Overview page in the Azure portal, fix that, then run azine deploy again`;
    // The deploy wrote azine.json before Azure refused the Environment, so --environment can't change the name any more.
    case "environment-group-taken":
      return `give the Environment another name at the end of its ID in azine.json's stages.production.environment, or delete the resource group ${next.group} first if nothing uses it, then run azine deploy again`;
    case "dns-zone-not-found":
      return "run azine deploy again with --dns-zone set to an existing privatelink.azurecr.io zone's ID, or without --dns-zone for a zone azine makes";
    case "dns-zone-unused":
      return `run azine deploy again with --dns-zone ${next.zone}=<zone ID>, or without --dns-zone`;
    case "dns-zone-linked":
      return `run azine deploy again with --dns-zone ${next.zone}=${next.linked}, or without --dns-zone to use that zone`;
    case "dns-zone-clash":
      return `run azine deploy again with --resource-group set to a new group (its own zone), --registry set to another private registry, or --environment set to ${next.vnet === null ? "that VNet's Environment" : `the Environment of ${next.vnet}`} to share its endpoint`;
    case "endpoint-removed":
      return `a removed connection can't be approved again: ask the owner of ${next.resource} about it, delete the endpoint (az network private-endpoint delete --ids ${next.endpoint}), then run azine deploy again to send a new request`;
    case "endpoint-rejected":
      return `ask the owner of ${next.resource} about it; once the endpoint's connection is approved, run azine deploy again`;
    case "endpoint-pending":
      return `ask the owner of ${next.resource} to approve it with ${next.approveCommand}; run azine deploy again once it's approved`;
    case "remote-build-unsupported":
      return "run azine deploy again with --local on a machine with Docker running, or with --subscription set to a pay-as-you-go subscription";
    case "remote-build-forbidden":
      return `ask whoever owns registry ${next.registry} for the ${next.role} role on it, then run azine deploy again; or run it again with --local on a machine with Docker running`;
    case "build-timeout":
      return "the build took longer than ACR Tasks allows; make it faster, or build with --local";
    case "build-cancelled":
      return "someone or something cancelled the run in Azure (the registry's Tasks runs in the portal show it); run azine deploy again to build anew";
    case "build-run-error":
      return "Azure couldn't run the build; run azine deploy again, and if the run ends the same way, look at it in the registry's Tasks runs in the portal";
    case "build-tools-later":
      return `run azine deploy again in a few minutes, once ${next.source} lets Azure copy from it again; it copies only the build tools ${next.registry} still lacks`;
    case "build-failed":
      return "fix what the build says (azine's log holds Azure's whole answer), then run azine deploy again; the previous version keeps serving";
    case "app-registration-refused":
      return "ask your platform team for an app registration, then run azine deploy again with --app-registration <client-id>";
    case "registration-unread":
      return "run azine deploy --prod once as a login that may read it (its owner), so azine.json records madeAppRegistration, then commit azine.json";
    case "registration-client-id":
      return "check the client ID with your platform team, then run azine deploy again";
    case "registration-fix":
      return "fix appRegistration in azine.json, or remove it to let azine make one, then run azine deploy again";
    case "registration-owner-request":
      return "send details.message to your platform team. Run azine deploy again after they make you an owner of what details.missing names";
    case "storage-taken":
      return "leave that storage account be: give this App another name in azine.json's apps entry (or, on its first deploy, with --app <name>) so azine picks new names for its resources, then run azine deploy again";
    case "function-app-taken":
      return "delete that Function App in Azure, then run azine deploy again";
    case "function-app-renamed":
      return "take containerApp out of azine.json's apps entry so azine names the Function App again, or name there a Function App this App made, then run azine deploy again";
    case "subnet-join-slow":
      return "run azine deploy again; Azure can take a minute to join a Function App to its subnet";
    case "revision-crashing":
      return `${next.app}'s container exited or never answered on ${next.port === null ? "its port" : `port ${next.port}`}, so Azure keeps restarting it. If ${next.app} is a job that runs and exits, add it as one: azine destroy --app ${next.app}, then azine job add ${next.app} --path ${next.path ?? "<folder>"} --schedule "<cron>" (in UTC). Otherwise read its logs, fix it, then run azine deploy again`;
    case "revision-unhealthy":
      return "read the App's logs, fix the App, then run azine deploy again";
    case "url-settling":
      return `run azine deploy again in a minute; a new URL can take a while to answer${next.previous ? ". If it still doesn't, fix the App, or deploy the code of the previous image, then run azine deploy again" : ""}`;
    case "job-write-again":
      return "run azine deploy again; it writes the job again";
    case "pull-right-settling":
      return "run azine deploy again in a few minutes; it carries on where this one stopped";
  }
}
