// The deploy of a Template whose azine.local.json is older than its
// azine.json: a teammate added an App and deployed it, git brought the App
// here, and nothing did the local file. What it lacks comes from Azure
// before anything is asked or planned, or the deploy stops.

import { appsLacking, appsNamedNowhere, ArmClient, detailsInAzure, localFileName, localFileOutdated, unsureIn } from "@azine/engine";
import { Text } from "ink";

import { armDeps } from "./deps.ts";
import { graphOf } from "./deploy-logins.tsx";
import { localFileCompleted } from "./link-notices.ts";
import { inCiMode } from "./login/github-actions.ts";
import { Line, printLines, whileWorking } from "./tui/look.tsx";

import type { DetailsInAzure, Link, LinkRead, Stage, UnsureApp } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { LocalFileCompleted } from "./link-notices.ts";
import type { LocalApps } from "./link.ts";
import type { Login } from "./login/logins.ts";

/** The Link a deploy goes on with, what is left to say of it (at a terminal a line has said it), and the Apps Azure doesn't tell apart. */
export type CompletedLink = { link: Link; notices: LocalFileCompleted[]; unsure: UnsureApp[] };

/** The Link with what its local file lacks, from Azure (`detailsInAzure`). Azure isn't asked when it lacks nothing. */
export async function withLocalDetails(invocation: Invocation, login: Login, link: Link): Promise<CompletedLink> {
  const read = await detailsRead(invocation, login, link);

  return { link: read.link, notices: saidOf(invocation, read), unsure: read.unsure };
}

async function detailsRead(invocation: Invocation, login: Login, link: Link): Promise<DetailsInAzure> {
  if (appsLacking(link).length === 0) return { link, found: [], signIn: [], notThere: [], unsure: [], signInUnread: [] };

  const looking = detailsInAzure(new ArmClient(armDeps(invocation, login.credential), invocation.cloud), graphOf(invocation, login), link);

  return invocation.interactive ? whileWorking(invocation.io, `Looking in Azure for what ${localFileName} lacks…`, looking) : looking;
}

/** What Azure had for the local file, as a notice for the result; at a terminal a line says it at once, and nothing is left. */
function saidOf(invocation: Invocation, { found, signIn }: Pick<DetailsInAzure, "found" | "signIn">): LocalFileCompleted[] {
  if (found.length + signIn.length === 0) return [];

  const notice = localFileCompleted(found, signIn, inCiMode(invocation.io.env));

  if (!invocation.interactive) return [notice];

  printLines(
    invocation.io,
    <Line mark="notice">
      <Text>{notice.message}</Text>
    </Line>,
  );

  return [];
}

/** A Template's Link with everything Azure knows of the Project, as CI's copy of the local file is saved from it; `others`: the Apps neither file names, for the local file. */
export type WholeLink = { link: Link; others: LocalApps; notices: LocalFileCompleted[] };

/**
 * The Link before it is saved as CI's copy of the local file. GitHub never
 * shows what a secret holds, so azine can't compare: what this folder's
 * files lack is looked for in Azure first, Apps whose code isn't in this
 * checkout too, and LOCAL_FILE_OUTDATED for what Azure doesn't tell, before
 * anything is written. An older file never takes from CI what a newer one
 * gave it.
 */
export async function wholeLink(invocation: Invocation, login: Login, read: Pick<LinkRead, "localApps">, link: Link, command: string): Promise<WholeLink> {
  const completed = await detailsRead(invocation, login, link);
  const known = [...link.apps.map((app) => app.name), ...read.localApps];
  const nowhere = await appsNamedNowhere(new ArmClient(armDeps(invocation, login.credential), invocation.cloud), graphOf(invocation, login), completed.link, known);
  const unsure = [...completed.unsure, ...nowhere.unsure];

  if (unsure.length > 0) throw localFileOutdated(unsure, { command, ci: false });

  return { link: nowhere.link, others: nowhere.apps, notices: saidOf(invocation, { found: [...completed.found, ...nowhere.names], signIn: completed.signIn }) };
}

/**
 * Stops a deploy of production that rests on an App Azure doesn't tell
 * apart, before any write: it would make the App a second time, or write
 * over someone else's. A Preview's resources are its own, named by its
 * branch, so it goes on.
 */
export function stopWhenUnsure(invocation: Invocation, completed: CompletedLink, deployed: readonly string[], stage: Stage["kind"]): void {
  const unsure = stage === "preview" ? [] : unsureIn(completed.link, completed.unsure, deployed);

  if (unsure.length > 0) throw localFileOutdated(unsure, { command: "azine deploy", ci: inCiMode(invocation.io.env) });
}
