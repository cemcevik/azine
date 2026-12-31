// The questions on who the Previews' own registrations let in, as `azine ci
// init`, `ci update` and a deploy that adds an App with sign-in ask them:
// the client ID of each registration the login may not create, then who may
// open the Previews of each App limited to people.

import { plain, previewRegistrationsOf } from "@azine/engine";

import { clientIdPrompt } from "./deploy-logins.tsx";
import { previewRegistrationFor, readRefusal } from "./preview-access.tsx";
import { appsWithPeople, peopleReads, previewPeopleLine, previewPeopleOptions, previewPeopleTitle } from "./preview-people.tsx";
import { once } from "./once.ts";
import { chooseInFlow, skip } from "./tui/questions.tsx";

import type { GraphClient, Link, PreviewRegistrationWanted, Tenant } from "@azine/engine";
import type { KnownRegistrations } from "./deploy-logins.tsx";
import type { BroughtForPreviews } from "./preview-access.tsx";
import type { PeopleReads, PreviewPeople } from "./preview-people.tsx";
import type { Question } from "./tui/questions.tsx";

/** What these questions are answered with. */
export type PreviewSideAnswers = { previewBrought?: BroughtForPreviews[] | undefined; previewPeople?: Record<string, PreviewPeople> | undefined };

/** What Entra said for these questions, each asked of it once: gone back to, a question reads nothing again. */
export type PreviewSideReads = {
  graph: GraphClient;
  /** The login's tenant, and why it may not create registrations (null where it may). */
  refusal: () => Promise<{ tenant: Tenant; refused: string | null }>;
  /** The client IDs given and found fit to use. */
  known: KnownRegistrations;
  people: PeopleReads;
};

export function previewSideReads(graph: GraphClient, link: Link): PreviewSideReads {
  return { graph, refusal: once(() => readRefusal(graph)), known: new Map(), people: peopleReads(graph, link) };
}

/** One question for each registration still to be made, `toMake`, passed over where the login may create it. `linkOf`: azine.json with the answers so far. */
export function clientIdQuestions<T extends PreviewSideAnswers>(reads: PreviewSideReads, toMake: readonly PreviewRegistrationWanted[], linkOf: (answers: T) => Link): Question<T>[] {
  return toMake.map((entry) => ({
    id: `preview-client-id:${entry.key}`,
    reading: "Reading what your login may do in Entra…",
    async ask(answers) {
      const { tenant, refused } = await reads.refusal();

      if (refused === null) return skip(answers);

      const link = linkOf(answers);
      const about = previewRegistrationFor(entry, { production: [link, ...link.apps].flatMap((holder) => [holder.appRegistration, holder.madeAppRegistration]), previews: previewRegistrationsOf(link).map((other) => other.clientId) });

      return {
        name: clientIdPrompt<T>(
          reads.graph,
          tenant,
          ({ clientId, registration }) => ({ ...answers, previewBrought: [...(answers.previewBrought ?? []), { key: entry.key, clientId, ...(registration?.displayName != null && { name: registration.displayName }) }] }),
          `${refused} · ask your platform team for one`,
          about,
          reads.known,
        ),
      };
    },
  }));
}

/** One question for each App of `link` limited to people, passed over where its Previews get no registration of their own now (`setUp`) or `flag` answers for all. */
export function previewPeopleQuestions<T extends PreviewSideAnswers>(reads: PreviewSideReads, link: Link, flag: PreviewPeople | undefined, setUp: (answers: T) => Promise<PreviewRegistrationWanted[]>): Question<T>[] {
  return link.apps.flatMap((app): Question<T>[] =>
    app.access !== "people" || flag !== undefined
      ? []
      : [
          {
            id: `preview-people:${app.name}`,
            reading: `Reading who can sign in to ${plain(app.name)}…`,
            async ask(answers) {
              if (appsWithPeople(link, await setUp(answers)).every((entry) => entry.name !== app.name)) return skip(answers);

              const production = await reads.people.production(app);

              return chooseInFlow(
                { title: previewPeopleTitle(app.name), options: previewPeopleOptions(app.name, production), start: "refused" in production ? "me" : "production", answered: (people) => previewPeopleLine(app.name, people) },
                (people): T => ({ ...answers, previewPeople: { ...answers.previewPeople, [app.name]: people } }),
              );
            },
          },
        ],
  );
}
