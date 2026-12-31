import { printJson } from "./json-print.ts";
import { addAccess, appObject, appPreviewsKey, appResourceId, AzineError, findPrincipals, groupIdAt, namingOf, needsLogin, peopleRegistrationOf, previewLoginOf, projectOf, readAccess, readTenant, removeAccess, previewsSide } from "@azine/engine";

import { oneApp } from "./app-choice.tsx";
import { graphOf, tenantIdOf } from "./deploy-logins.tsx";
import { findLink } from "./link.ts";
import { loginForSubscription } from "./login/project.ts";
import { ask, Cancelled, Line, Pick, printLines, whileWorking } from "./tui/look.tsx";
import { plain } from "@azine/engine";

import type { Invocation } from "./cli.ts";
import type { AccessEntry, AppEntry, GraphClient, PeopleRegistration, Principal } from "@azine/engine";

// `azine access list|add|rm`: who
// may sign in to an App set to "Only people I add", held by the enterprise
// app of the App's own registration. The engine reads and writes the
// assignments (access.ts); here the App is picked, the person or group
// named is found, several matches are asked about, and the result printed.

type AccessCommand = "access" | "access list" | "access add" | "access rm";

/** The App an access command acts on, with its `people` registration, and the Graph client to reach it. */
type OnApp = { app: AppEntry; graph: GraphClient; registration: PeopleRegistration };

/** The hint of an access command on an App not set to `people`. */
function peopleHint(app: string): string {
  return `azine access manages Apps set to only people you add. Pass --access people --app ${app} on a deploy first.`;
}

/**
 * The App the command acts on (`--app`, the folder's,
 * the one App, a person's pick at the root, else APP_REQUIRED), refused
 * unless it is set to `people`, and its own registration.
 */
async function peopleApp(invocation: Invocation, command: AccessCommand): Promise<OnApp> {
  const found = await findLink(invocation.io.cwd, invocation.io);

  if (found === null) throw new AzineError("NOT_LINKED", "No azine.json in this folder: azine access works on an App of the Project a folder is linked to");

  const { link, root } = found;
  const app = await oneApp(invocation, link, root, command);

  if (app === undefined) throw new AzineError("NOT_DEPLOYED", `${link.name} has no App left`, { hint: "run azine deploy to add an App first" });

  // `--previews`: the list of the registration the App's Previews sign in with, at their access.
  const previews = invocation.values.previews === true;
  const login = previews ? previewLoginOf(app.access ?? "public", previewsSide(link)) : null;
  const access = login?.access ?? app.access ?? "public";
  const stage = link.stages.production;
  // The App as every `--json` names it, in each refusal's `details.app` too.
  const named = appObject(app.name, await appResourceId(namingOf(link), app, groupIdAt(stage)));

  if (access === "internal") {
    throw new AzineError("INVALID_ARGUMENTS", `${app.name}${previews ? "'s Previews have" : " has"} no sign-in: only the Project's other Apps reach ${previews ? "them" : "it"}`, { hint: peopleHint(app.name), details: { app: named, access } });
  }

  if (!needsLogin(access)) throw new AzineError("INVALID_ARGUMENTS", `${app.name} has no login`, { hint: peopleHint(app.name), details: { app: named, access } });

  const signedIn = await loginForSubscription(invocation, projectOf(link), stage.subscription);
  const graph = graphOf(invocation, signedIn);

  if (access === "tenant") {
    const tenant = await readTenant(graph, await tenantIdOf(invocation, signedIn));

    throw new AzineError("INVALID_ARGUMENTS", `${app.name}${previews ? "'s Previews let" : " lets"} anyone in ${tenant.name} sign in`, { hint: peopleHint(app.name), details: { app: named, access } });
  }

  // The registration the App's Previews have to themselves, brought or made ; shared with production, the App's own.
  const registration =
    login?.separate === true
      ? await peopleRegistrationOf(graph, link, { name: appPreviewsKey(app.name), id: named.id, brought: app.previewAppRegistration, made: app.madePreviewRegistration }).catch((error: Error) => {
          throw error instanceof AzineError && error.code === "NOT_DEPLOYED" ? new AzineError("NOT_DEPLOYED", `${app.name}'s Previews have no registration of their own yet`, { hint: "run azine ci update at a terminal: it makes the Previews' registration" }) : error;
        })
      : await peopleRegistrationOf(graph, link, { name: app.name, id: named.id, brought: app.appRegistration });

  return { app, graph, registration };
}

/** A user or group as `--json` gives it: object ID, `user` or `group`, display name, and the address it goes by. */
function principalJson(principal: Principal): Principal {
  return { id: principal.id, type: principal.type, name: principal.name, address: principal.address };
}

/** The App's registration as `--json` gives it (`appRegistration`, with its name). */
function registrationJson(registration: PeopleRegistration) {
  return { name: registration.name, clientId: registration.clientId, madeByAzine: registration.madeByAzine };
}

/** `azine access`: what `azine access list` prints. */
export async function accessView(invocation: Invocation): Promise<void> {
  await listAccess(invocation, "access");
}

/** `azine access list`: the App, its registration, and each user and group on its list. */
export async function accessList(invocation: Invocation): Promise<void> {
  await listAccess(invocation, "access list");
}

async function listAccess(invocation: Invocation, command: AccessCommand): Promise<void> {
  const { io } = invocation;
  const { app, graph, registration } = await peopleApp(invocation, command);
  const reading = readAccess(graph, registration);
  const people = invocation.interactive ? await whileWorking(io, "Reading who can sign in…", reading) : await reading;

  if (invocation.json) {
    printJson(io, "access list", { app: app.name, access: "people", appRegistration: registrationJson(registration), people: people.map(principalJson) });

    return;
  }

  const nameWidth = Math.max(0, ...people.map((entry) => plain(entry.name).length)) + 4;
  const addressWidth = Math.max(0, ...people.map((entry) => plain(entry.address).length)) + 4;
  const rows = people.map((entry) => `  ${plain(entry.name).padEnd(nameWidth)}${plain(entry.address).padEnd(addressWidth)}${entry.type}`);

  io.stdout(`${[`  ${plain(app.name)} · only people you add · registration ${plain(registration.name)}`, ...rows].join("\n")}\n`);
}

/** A user or group as the `✓` lines name it: a user with the address it signs in with, a group by its name. */
function named(principal: Principal): string {
  return principal.type === "user" ? `${plain(principal.name)} (${plain(principal.address)})` : plain(principal.name);
}

/** CHOICE_REQUIRED: `who` names several users or groups, and nothing here may ask which. */
function severalMatch(command: "add" | "rm", who: string, matches: Principal[]): AzineError {
  return new AzineError("CHOICE_REQUIRED", `${who} matches ${String(matches.length)} users or groups`, {
    hint: `ask your user which of details.matches they meant, then run azine access ${command} again with its id`,
    details: { matches: matches.map(principalJson) },
  });
}

/** One of several matches: picked at a terminal (`? Which <who>?`), CHOICE_REQUIRED otherwise. */
async function oneOf<T extends Principal>(invocation: Invocation, command: "add" | "rm", who: string, matches: T[]): Promise<T> {
  const [only] = matches;

  if (matches.length === 1 && only !== undefined) return only;

  if (!invocation.interactive) throw severalMatch(command, who, matches);

  const choices = matches.map((match) => ({ value: match, label: match.name, detail: match.address, note: match.type }));

  return ask<T>(invocation.io, (finish) => <Pick title={`Which ${plain(who)}?`} choices={choices} finish={finish} />).catch((error: Error) => Promise.reject(error instanceof Cancelled ? new Cancelled("Cancelled.", "Nothing was changed.") : error));
}

/** The one positional every add and rm takes. */
function whoOf(invocation: Invocation): string {
  const [who] = invocation.positionals;

  if (who === undefined || who.trim() === "") throw new AzineError("INVALID_ARGUMENTS", "Name the user or group: a sign-in name or e-mail, or a group's name or object ID");

  return who.trim();
}

/** `azine access add <email|group>`: the user or group found in the tenant, then added to the App's list. */
export async function accessAdd(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const who = whoOf(invocation);
  const { app, graph, registration } = await peopleApp(invocation, "access add");
  const finding = findPrincipals(graph, who);
  const matches = invocation.interactive ? await whileWorking(io, `Looking for ${plain(who)}…`, finding) : await finding;

  if (matches.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", `No user or group in your tenant is ${who}`, {
      hint: "name a user by sign-in name or e-mail, or a group by name or object ID, then run azine access add again",
      details: { who },
    });
  }

  const principal = await oneOf(invocation, "add", who, matches);

  await addAccess(graph, registration, principal);

  if (invocation.json) {
    printJson(io, "access add", { app: app.name, added: principalJson(principal) });

    return;
  }

  printLines(io, <Line mark="ok">{`${named(principal)} can now sign in to ${plain(app.name)}`}</Line>);
}

/** Whether `who` names a list entry: its object ID, address (sign-in name or nickname) or name, as `access list` shows them. */
function names(entry: AccessEntry, who: string): boolean {
  const lower = who.toLowerCase();

  return entry.id.toLowerCase() === lower || entry.address.toLowerCase() === lower || entry.name.toLowerCase() === lower;
}

/** `azine access rm <email|group>`: the user or group found on the App's list, then taken off it. */
export async function accessRm(invocation: Invocation): Promise<void> {
  const { io } = invocation;
  const who = whoOf(invocation);
  const { app, graph, registration } = await peopleApp(invocation, "access rm");
  const reading = readAccess(graph, registration);
  const people = invocation.interactive ? await whileWorking(io, "Reading who can sign in…", reading) : await reading;
  const matches = people.filter((entry) => names(entry, who));

  if (matches.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", `${who} isn't on ${app.name}'s list`, { hint: `run azine access list --app ${app.name} for who can sign in`, details: { who } });
  }

  const entry = await oneOf(invocation, "rm", who, matches);

  await removeAccess(graph, registration, entry);

  if (invocation.json) {
    printJson(io, "access rm", { app: app.name, removed: principalJson(entry) });

    return;
  }

  printLines(io, <Line mark="ok">{`${named(entry)} can no longer sign in to ${plain(app.name)}`}</Line>);
}
