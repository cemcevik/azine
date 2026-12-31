// The questions of `azine ci init` and `azine ci update` at a terminal, in
// one flow before their Plan: the GitHub login's OK, whether CI makes
// Previews, the keys they get, who may open them, how they sign in, and the
// tags the organisation requires that azine.json has no value for. A
// question a flag or azine.json answers isn't asked. Esc goes back one
// question, every answer kept; on the first one it leaves.

import { Text } from "ink";

import { asksPreviewAccess, plain, previewAccessApps } from "@azine/engine";

import { previewsKeysPrompt, previewsLine, previewsOptions, previewsQuestion } from "./ci-init-screens.tsx";
import { signInChoices } from "./ci-sign-in-question.tsx";
import { tagQuestions } from "./deploy-tags.tsx";
import { githubLoginFrom, githubOkQuestion, githubSources } from "./github-login.ts";
import { onceBy } from "./once.ts";
import { previewAccessLine, previewAccessOptions, previewAccessTitle } from "./preview-access.tsx";
import { clientIdQuestions, previewPeopleQuestions } from "./preview-questions.ts";
import { Cancelled, Line } from "./tui/look.tsx";
import { answeredLine, askQuestions, chooseInFlow, skip } from "./tui/questions.tsx";

import type { CiSignInReading, GitHubRepository, GitHubSecretHeld, Link, PreviewAccess, PreviewRegistrationWanted, ProjectTags, SignIn } from "@azine/engine";
import type { Invocation } from "./cli.ts";
import type { CiPreviews } from "./ci-init-screens.tsx";
import type { RiskSaid } from "./ci-secrets.ts";
import type { TagAnswers, TagToAsk } from "./deploy-tags.tsx";
import type { GitHubLogin } from "./github-login.ts";
import type { PreviewPeople } from "./preview-people.tsx";
import type { PreviewSideAnswers, PreviewSideReads } from "./preview-questions.ts";
import type { Question, Trail } from "./tui/questions.tsx";
import type { ReactNode } from "react";

/** What the questions were answered with: the GitHub login used, and the rest where it was asked. */
export type CiInitAnswers = PreviewSideAnswers & TagAnswers & {
  github: GitHubLogin | null;
  /** The repository, once read with that login. */
  repository?: GitHubRepository | undefined;
  /** Its secrets, where a first deploy's questions read them for a Template. */
  savedSecrets?: GitHubSecretHeld[] | undefined;
  /** Whether the secrets there may go, asked where a save could take them from someone. */
  replaceSecrets?: boolean | undefined;
  previews?: CiPreviews | undefined;
  /** The keys Previews get, by App. */
  keys?: Record<string, string[]> | undefined;
  previewAccess?: PreviewAccess | undefined;
  signIn?: SignIn | undefined;
};

/** What the questions are drawn from, each read made once for what it depends on. */
export type CiQuestionReads = {
  /** `owner/name`, and the git remote that names it. */
  remote: { shown: string; from: string };
  /** Whether a GitHub login may be asked about: `--github-login` names it otherwise. */
  asksGitHub: boolean;
  /** The repository as GitHub shows it to a login; null for none. */
  repository: (login: GitHubLogin) => Promise<GitHubRepository | null>;
  /** The repository CI is set up for; rejects without a login, and with one that GitHub shows none or that can't push there. */
  pushable: (login: GitHubLogin | null) => Promise<GitHubRepository>;
  /** For a Template, what is said of the secrets GitHub has before a save: `risk`, one that could take them from someone, null where the run was told to; `gone`, that CI's copy isn't there any more. */
  secrets: (answers: CiInitAnswers) => Promise<{ risk: RiskSaid | null; gone: string | null }>;
  /** Whether to ask about Previews, and why its Yes can't be taken; `previewsRefusal` rejects where Previews are on already and can't be. */
  asksPreviews: boolean;
  previewsRefusal: () => Promise<string | null>;
  /** Each App's production keys Previews may get as `answers` turns them on. */
  candidates: (answers: CiInitAnswers) => { app: string; keys: string[] }[];
  /** azine.json with the answers so far; null before the repository is read, and where no Previews are made. */
  linkOf: (answers: CiInitAnswers) => Link | null;
  /** Whether a flag or azine.json says who may open the Previews. */
  accessSaid: boolean;
  /** The Previews' registrations no client ID is known for, before any was given. */
  toMake: (answers: CiInitAnswers) => PreviewRegistrationWanted[];
  setUp: (answers: CiInitAnswers) => Promise<PreviewRegistrationWanted[]>;
  peopleFlag: PreviewPeople | undefined;
  side: PreviewSideReads;
  /** What "Sign-in on Previews" is drawn from, and whether "Production only" is among its answers; null where it isn't asked. */
  signIn: (answers: CiInitAnswers) => Promise<{ reading: CiSignInReading; withProduction: boolean } | null>;
  /** The required tags to ask for on what the Plan these answers lead to makes or has, and azine.json's tags; `reading` is said while that Plan is read. */
  tags: { saved: ProjectTags | undefined; reading: ReactNode; toAsk: (answers: CiInitAnswers) => Promise<TagToAsk[]> };
};

/** Asks what the run still needs to know; ctrl+c, or esc at the first question, leaves with nothing changed. `github`: the login this machine has an OK for, or a flag names. */
export function askCiQuestions(invocation: Invocation, reads: CiQuestionReads, github: GitHubLogin | null, trail: Trail<CiInitAnswers>): Promise<CiInitAnswers> {
  const leaving = new Cancelled("Aborted.", "Nothing was changed.");

  return askQuestions<CiInitAnswers>(invocation.io, { github }, questionsOf(invocation, reads), leaving, trail, leaving);
}

function questionsOf(invocation: Invocation, reads: CiQuestionReads): (answers: CiInitAnswers) => Question<CiInitAnswers>[] {
  const before = [...(reads.asksGitHub ? githubQuestions(invocation, reads) : []), repositoryQuestion(reads), ...secretsQuestions(reads), previewsQuestionOf(reads)];
  const access = accessQuestion(reads);
  const signIn = signInQuestion(reads);

  const tags = tagsQuestion(reads);

  // Which Apps' keys, registrations and lists are asked about hangs on whether there are Previews, and who may open them.
  return (answers) => {
    const link = reads.linkOf(answers);
    const candidates = reads.candidates(answers);

    return [
      ...before,
      ...candidates.map((entry) => keysQuestion(entry, candidates.length > 1)),
      access,
      ...(link === null ? [] : [...clientIdQuestions<CiInitAnswers>(reads.side, reads.toMake(answers), (soFar) => reads.linkOf(soFar) ?? link), ...previewPeopleQuestions<CiInitAnswers>(reads.side, link, reads.peopleFlag, reads.setUp)]),
      signIn,
      tags,
      ...tagQuestions<CiInitAnswers>(answers.tagsToAsk ?? [], reads.tags.saved, reads.tags.reading),
    ];
  };
}

/** The OK for each GitHub login found on this machine, in order, until one is given; the next one is asked about too where GitHub shows the one OK'd no repository. */
function githubQuestions(invocation: Invocation, reads: CiQuestionReads): Question<CiInitAnswers>[] {
  const loginFrom = onceBy((source: (typeof githubSources)[number]) => source, (source) => githubLoginFrom(invocation, source));

  return githubSources.map((source) => ({
    id: `github:${source}`,
    reading: "Looking for your GitHub login…",
    async ask(answers) {
      const { github } = answers;

      if (github !== null && (github.source === source || (await reads.repository(github)) !== null)) return skip(answers);

      const login = await loginFrom(source);

      if (login === null || login.token === github?.token) return skip(answers);

      const question = github === null ? githubOkQuestion(login) : `GitHub shows the login from ${github.shown} no repository ${reads.remote.shown}. Use the one from ${login.shown} instead?`;

      return { yesNo: { question, byDefault: false, answer: (yes) => ({ answers: yes ? { ...answers, github: login } : answers, line: answeredLine(question, yes) }) } };
    },
  }));
}

/** The repository read, with its line. */
function repositoryQuestion(reads: CiQuestionReads): Question<CiInitAnswers> {
  return {
    id: "repository",
    reading: "Reading the GitHub repository…",
    async ask(answers) {
      const repository = await reads.pushable(answers.github);

      return { auto: { answers: { ...answers, repository }, line: <Text>{repositoryLine(repository, reads.remote.from)}</Text> } };
    },
  };
}

/** `Repository   contoso/shop  (from git remote origin)`. */
export function repositoryLine(repository: GitHubRepository, remote: string): string {
  return `  Repository   ${plain(repository.owner)}/${plain(repository.name)}  (from git remote ${plain(remote)})`;
}

/** What GitHub's secrets say against a save of this folder's, and the question whether they may go, on no; a no leaves with nothing changed. */
function secretsQuestions(reads: CiQuestionReads): Question<CiInitAnswers>[] {
  const reading = "Reading the repository's secrets…";

  return [
    {
      id: "secrets-there",
      reading,
      async ask(answers) {
        const { risk, gone } = await reads.secrets(answers);
        const said = risk?.said ?? gone;

        return said === null ? skip(answers) : { auto: { answers, line: <Line mark="notice">{said}</Line> } };
      },
    },
    {
      id: "replace-secrets",
      reading,
      async ask(answers) {
        const { risk } = await reads.secrets(answers);

        if (risk === null) return skip(answers);

        return { yesNo: { question: risk.question, byDefault: false, answer: (yes) => ({ answers: { ...answers, replaceSecrets: yes }, line: answeredLine(risk.question, yes) }) } };
      },
    },
    {
      id: "secrets-stay",
      reading,
      async ask(answers) {
        const { risk } = answers.replaceSecrets === false ? await reads.secrets(answers) : { risk: null };

        if (risk !== null) throw new Cancelled("Aborted.", risk.declined);

        return skip(answers);
      },
    },
  ];
}

function previewsQuestionOf(reads: CiQuestionReads): Question<CiInitAnswers> {
  return {
    id: "previews",
    reading: "Reading the Preview group…",
    async ask(answers) {
      const refused = await reads.previewsRefusal();

      if (!reads.asksPreviews) return skip(answers);

      return chooseInFlow({ title: previewsQuestion, options: previewsOptions(refused), start: refused === null ? "pull-request" : "off", answered: (previews) => previewsLine(previews, refused ?? undefined) }, (previews) => ({ ...answers, previews }));
    },
  };
}

function keysQuestion({ app, keys }: { app: string; keys: string[] }, several: boolean): Question<CiInitAnswers> {
  return {
    id: `keys:${app}`,
    reading: "",
    ask: (answers) => Promise.resolve({ tick: previewsKeysPrompt(keys, several ? app : null, (ticked) => ({ ...answers, keys: { ...answers.keys, [app]: ticked } })) }),
  };
}

function accessQuestion(reads: CiQuestionReads): Question<CiInitAnswers> {
  return {
    id: "preview-access",
    reading: "Reading your tenant…",
    async ask(answers) {
      const link = reads.linkOf(answers);

      if (link === null || reads.accessSaid || !asksPreviewAccess(previewAccessApps(link))) return skip(answers);

      const { tenant, refused } = await reads.side.refusal();

      return chooseInFlow({ title: previewAccessTitle, options: previewAccessOptions(tenant, refused), start: "public", answered: (access) => previewAccessLine(access, tenant) }, (previewAccess) => ({ ...answers, previewAccess }));
    },
  };
}

/** The Plan's reads, for the tags the questions after it ask for: last, as every answer before decides what the Plan makes. */
function tagsQuestion(reads: CiQuestionReads): Question<CiInitAnswers> {
  return {
    id: "tags",
    reading: reads.tags.reading,
    async ask(answers) {
      const tagsToAsk = await reads.tags.toAsk(answers);

      return skip(tagsToAsk.length === 0 ? answers : { ...answers, tagsToAsk });
    },
  };
}

function signInQuestion(reads: CiQuestionReads): Question<CiInitAnswers> {
  return {
    id: "sign-in",
    reading: "Reading who may change the app registration…",
    async ask(answers) {
      const asked = await reads.signIn(answers);

      if (asked === null) return skip(answers);

      const { read, line, identity, apps } = asked.reading;

      return chooseInFlow({ ...signInChoices(read, line, identity, apps, asked.withProduction), start: "wildcard" }, (signIn) => ({ ...answers, signIn }));
    },
  };
}
