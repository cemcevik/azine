// Who may open the Previews of an App limited to chosen people:
// production's people copied once, or the person setting them up alone.
// The question, `--preview-people`, CHOICE_REQUIRED without either, and
// what is said once the lists are made.

import { AzineError, appPreviewsKey, loginAlone, plain, productionList } from "@azine/engine";

import { stringValue } from "./flag-values.ts";
import { once, onceBy } from "./once.ts";
import { AnswerLine } from "./tui/questions.tsx";

import type { AppEntry, CiPlanItem, GraphClient, Link, PreviewRegistrationWanted, Principal } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { DeployNotice } from "./deploy-state.ts";
import type { Option } from "./tui/choose.tsx";

const previewPeopleValues = ["production", "me"] as const;

/** Who may open an App's Previews at first: the people and groups on production's list, or the login alone. */
export type PreviewPeople = (typeof previewPeopleValues)[number];

/** The list an App's Previews start with, and whether it is production's copied. */
export type PeopleList = { app: string; people: Principal[]; copied: boolean };

/** The client ID a registration this deploy makes stands in with, while its CI rows are planned: Entra has none by it. */
export const madeByThisDeploy = "made-by-this-deploy";

/** The choice CHOICE_REQUIRED names in `details.missing` for who may open an App's Previews. */
export const previewPeopleChoice = "preview-people";

/** `--preview-people`: production or me; INVALID_ARGUMENTS otherwise, before any read. */
export function previewPeopleFlag(invocation: Invocation, command: string): PreviewPeople | undefined {
  const named = stringValue(invocation.values, "preview-people");

  if (named === undefined) return undefined;

  const people = previewPeopleValues.find((entry) => entry === named);

  if (people === undefined) throw new AzineError("INVALID_ARGUMENTS", `--preview-people takes production or me, not ${plain(named)}`, { hint: `run ${command} --preview-people production to copy production's list, or --preview-people me to start with only you` });

  return people;
}

/** Of `wanted`, the Apps limited to people in production whose Previews have a registration to themselves: those with a list to copy, so those asked about. One public in production has none, and starts with the login alone. */
export function appsWithPeople(link: Link, wanted: PreviewRegistrationWanted[]): AppEntry[] {
  return link.apps.filter((app) => app.access === "people" && wanted.some((entry) => entry.key === appPreviewsKey(app.name)));
}

/** Production's list of an App as its Previews may copy it, or why the login can't read it. */
export type ProductionPeople = { people: Principal[] } | { refused: string };

/** The lists as they are read for the questions and the Plan, each App's once. */
export type PeopleReads = { production: (app: AppEntry) => Promise<ProductionPeople>; alone: () => Promise<Principal[]> };

export function peopleReads(graph: GraphClient, project: { projectId: string }): PeopleReads {
  return {
    production: onceBy((app) => app.name, (app) => readProductionPeople(graph, project, { name: app.name, brought: app.appRegistration, made: app.madeAppRegistration })),
    alone: once(() => loginAlone(graph)),
  };
}

export async function readProductionPeople(graph: GraphClient, project: { projectId: string }, app: { name: string; brought?: string | undefined; made?: string | undefined }): Promise<ProductionPeople> {
  // A registration the deploy still makes gets the login on its list.
  if (app.brought === undefined && app.made === madeByThisDeploy) return { people: await loginAlone(graph) };

  try {
    return { people: await productionList(graph, project, app) };
  } catch (error) {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return { refused: `your login may not read ${plain(app.name)}'s list in Entra` };

    throw error;
  }
}

/** `4 people and groups`, `1 person`, `2 groups`. */
function counted(people: Principal[]): string {
  const count = people.length;
  const groups = people.filter((entry) => entry.type === "group").length;

  if (groups === count) return `${String(count)} ${count === 1 ? "group" : "groups"}`;

  if (groups > 0) return `${String(count)} people and groups`;

  return `${String(count)} ${count === 1 ? "person" : "people"}`;
}

/** The question's title for one App. */
export function previewPeopleTitle(app: string): string {
  return `Who may open ${plain(app)}'s Previews?`;
}

/** Its answers: production's list copied, with how many it holds, greyed out where the login may not read it; or the login alone. */
export function previewPeopleOptions(app: string, production: ProductionPeople): Option<PreviewPeople>[] {
  const detail = "refused" in production ? "copies production's list" : production.people.length === 0 ? "production's list is empty now" : `copies the ${counted(production.people)} on its list now`;

  return [
    { value: "production", label: "Same people as production", detail, ...("refused" in production && { refused: production.refused }) },
    { value: "me", label: "Only me for now", detail: `add others with azine access add --previews` },
  ].map((option) => ({ ...option, value: option.value === "production" ? "production" : "me" }));
}

/** The `✓` line of an App's answer. */
export function previewPeopleLine(app: string, people: PreviewPeople) {
  return <AnswerLine label="Preview people" value={`${app}: ${people === "production" ? "same as production" : "only me for now"}`} />;
}

/** CHOICE_REQUIRED: nothing here may ask who opens the Previews of `apps`, and `--preview-people` says nothing. */
function peopleRequired(command: string, apps: { name: string; people: number | null }[]): AzineError {
  return new AzineError("CHOICE_REQUIRED", `${command} needs --preview-people: who may open the Previews of ${apps.map((app) => plain(app.name)).join(", ")}`, {
    hint: `ask your user who may open the Previews of each App in details.missing. Then run ${command} again with --preview-people production, which copies production's list once, or with --preview-people me, which starts with only this login`,
    details: {
      missing: [
        {
          choice: previewPeopleChoice,
          flag: "--preview-people",
          options: [
            { id: "production", name: "Same people as production" },
            { id: "me", name: "Only me for now" },
          ],
          total: 2,
          dependsOn: [],
          apps,
        },
      ],
    },
  });
}

/** How the people are settled: the flag, or the answers the questions gave by App. */
export type PeopleAsked = { command: string; flag: PreviewPeople | undefined; answers?: Readonly<Record<string, PreviewPeople>> | undefined };

/**
 * The list each people-limited registration of `wanted` starts with, by its
 * key: as answered per App with a production list (`--preview-people`
 * answers for all of them), the login alone for the rest. CHOICE_REQUIRED
 * for an App nothing answers for.
 */
export async function settlePreviewPeople(reads: PeopleReads, link: Link, wanted: PreviewRegistrationWanted[], how: PeopleAsked): Promise<Map<string, PeopleList>> {
  const limited = wanted.filter((entry) => entry.access === "people");
  const asked = appsWithPeople(link, limited);
  const lists = new Map<string, PeopleList>();

  if (limited.length === 0) return lists;

  const alone = await reads.alone();
  const answered = (app: AppEntry) => how.flag ?? how.answers?.[app.name];

  if (asked.some((app) => answered(app) === undefined)) {
    const counts = await Promise.all(
      asked.map(async (app) => {
        const production = await reads.production(app);

        return { name: app.name, people: "refused" in production ? null : production.people.length };
      }),
    );

    throw peopleRequired(how.command, counts);
  }

  for (const entry of limited) {
    const app = asked.find((candidate) => appPreviewsKey(candidate.name) === entry.key);

    if (app === undefined || answered(app) === "me") {
      lists.set(entry.key, { app: entry.apps[0] ?? "", people: alone, copied: false });
      continue;
    }

    const production = await reads.production(app);

    if ("refused" in production) {
      throw new AzineError("PERMISSION_DENIED", `Microsoft Graph refused this login the read of ${app.name}'s list, which --preview-people production copies`, { hint: `run ${how.command} again with --preview-people me, or as a login that may read the list`, details: { app: app.name } });
    }

    lists.set(entry.key, { app: app.name, people: production.people, copied: true });
  }

  return lists;
}

/** Why a registration's row says who its list starts with. */
function listReason(list: PeopleList): string {
  if (list.people.length === 0) return "nobody on its list yet";

  return list.copied ? `${counted(list.people)} copied from production` : "only you for now";
}

/** The row of a registration made (`+`) or brought (`~`) for the Previews, with who its list starts with. */
export function registrationRow(entry: PreviewRegistrationWanted, list: PeopleList | undefined): CiPlanItem {
  const change = entry.clientId === undefined ? ({ action: "create", symbol: "+" } as const) : ({ action: "update", symbol: "~" } as const);

  return { kind: "app-registration", id: `entra:previews/${entry.key}`, name: entry.name, ...change, apps: entry.apps, ...(list !== undefined && { reason: listReason(list) }) };
}

type PeopleNotice = Extract<DeployNotice, { kind: "preview-people" }>;

/** What to say of the lists made: how to add people where one starts with the login alone or empty, and how the login adds itself where the list copied doesn't have it. */
export async function previewPeopleNotices(graph: GraphClient, lists: Iterable<PeopleList>): Promise<PeopleNotice[]> {
  const notices: PeopleNotice[] = [];

  for (const { app, people, copied } of lists) {
    const add = (who: string) => `azine access add ${who} --app ${app} --previews`;
    const said = (command: string, message: string) => notices.push({ kind: "preview-people", message: `${message} with ${command}`, app, command });
    const [me] = await loginAlone(graph);

    if (people.length === 0) said(add("<email>"), `Nobody can open ${app}'s Previews yet: add people`);
    else if (!copied) said(add("<email>"), `Only you can open ${app}'s Previews for now: add others`);
    else if (me !== undefined && !people.some((entry) => entry.id === me.id)) said(add(me.address), `You aren't on the list of ${app}'s Previews: add yourself`);
  }

  return notices;
}
