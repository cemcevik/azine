// A deploy of a copy: a Template's folder without its local file, as a clone
// of someone else's repository is. It is a first deploy into the user's own
// Azure, of the Apps azine.json lists and with the choices it holds.

import { localFileName } from "@azine/engine";

import { Line, printLines } from "./tui/look.tsx";

import type { AppEntry, Plan, TemplateSettings } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { NetworkAnswers } from "./deploy-network.ts";
import type { DeployNotice } from "./deploy-state.ts";

/**
 * The alert before a copy's first deploy, a line each: what azine is about
 * to do, and what to do instead on a Project that is deployed. azine can't
 * tell a clone from the author's own folder before its first deploy, so the
 * words hold for both.
 */
const alert = ["This repo doesn't say where it is deployed: azine will set up a new Project in your Azure.", `Working on one that is deployed already? Stop here and ask a teammate for ${localFileName}.`] as const;

/** The alert after a no to restoring the folder's lost local file. */
const declinedAlert = ["azine will set up a new copy in your Azure. The Project this folder deployed before stays as it is.", "Working on that one? Stop here and run azine template --restore."] as const;

/** The alert as one text, for an error or a notice. */
export const copyAlert = alert.join(" ");

/** Whether a first deploy sets up a copy: its azine.json is a Template's that lists Apps. One that lists none hasn't been deployed by anyone, and its Apps are found as on any first deploy. */
export function isCopy(template: TemplateSettings | null): template is TemplateSettings {
  return template !== null && template.apps.length > 0;
}

/** Whether azine.json already answers what a first deploy would ask of the App: a copy's App that it lists. */
export function answeredByTemplate(template: TemplateSettings | null, app: { linked: AppEntry | undefined }): boolean {
  return isCopy(template) && app.linked !== undefined;
}

/** The alert at a terminal, above everything the deploy asks. */
export function printCopyAlert(invocation: Invocation): void {
  // Who said no to restoring the original's file knows it.
  const lines = invocation.declinedRestore === true ? declinedAlert : alert;

  printLines(invocation.io, <Line mark="notice">{lines[0]}</Line>);
  printLines(invocation.io, <Line>{lines[1]}</Line>);
}

/** Notice `new-copy`: the alert, for a deploy that nobody watches at a terminal. */
export function newCopyNotice(): DeployNotice {
  return { kind: "new-copy", message: copyAlert };
}

/** Notice `local-file-keep`: what to do with the new local file of a Template's first deploy, which nobody else has; `inWorktree`: the file is in a git worktree, whose main checkout doesn't deploy the Project. */
export function newLocalFile(inWorktree: boolean): DeployNotice {
  const where = inWorktree ? " It is in this git worktree alone, and goes with it: the main checkout doesn't deploy this Project." : "";

  return { kind: "local-file-keep", message: `${localFileName} says where this Project is deployed, and git ignores it.${where} Keep it somewhere safe too, such as a password manager, and send it to whoever else deploys this Project.`, file: localFileName };
}

/** The network a Template's azine.json asks for: Azure's default one when it names none, as in any azine.json. */
export function copiedNetwork(template: TemplateSettings): "vnet" | "default" {
  return template.stages?.production?.network ?? "default";
}

/**
 * Notice `copy-network`: how a copy's network differs from what azine.json
 * asks for, or may differ from the author's. azine.json has only the kind of network, never the VNet, the DNS
 * zones or the private registry that someone else made for the original, so
 * a copy that gets a new VNet is told that it has none of those.
 */
export function copyNetworkNotices(template: TemplateSettings, plan: Plan, network: NetworkAnswers): DeployNotice[] {
  const vnet = plan.items.find((entry) => entry.kind === "virtual-network");
  const say = (message: string): DeployNotice[] => [{ kind: "copy-network", message }];

  if (copiedNetwork(template) === "default") return vnet === undefined ? [] : say("azine.json asks for Azure's default network, and this Project gets a VNet");

  if (vnet === undefined) return say("azine.json asks for a VNet, and this Project gets Azure's default network");

  // A VNet that is there, or a private registry: the person chose them for this copy.
  if (vnet.action !== "create" || network.privateRegistry === true) return [];

  return say("this Project gets a new VNet of its own. azine.json never names a company network, DNS zones or a private registry, so it has none of them, though the author's may. To use yours: --subnet, --dns-zone, --private-registry");
}
