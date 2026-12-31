import { AzineError, linkFileName, localFileName } from "@azine/engine";

import { githubClient } from "./deps.ts";
import { remoteRepository } from "./git.ts";
import { localFileProjectIn } from "./link.ts";
import { detailsExample, makesTemplate } from "./public-repo-notices.ts";
import { AnswerLine, skip } from "./tui/questions.tsx";

import type { CiHeld } from "./ci-init.ts";
import type { Invocation } from "./cli.ts";
import type { Question } from "./tui/questions.tsx";

// Who can read the repository a Project is in, and what azine says before
// the Project's Azure details reach one that anyone can read: the question
// of a first deploy. public-repo-notices.ts has the notices where nobody is asked.

/** Who can read a folder's GitHub repository: anyone, not everyone, or unknown when GitHub gave no answer, which is never taken for private. `none`: no remote on GitHub. */
export type Visibility = { kind: "none" | "private" } | { kind: "public" | "unknown"; name: string };

/** How long a first deploy waits for GitHub to say who can read the repository, counted from the deploy's start. */
const deployWaitMs = 3_000;

/**
 * Asked without a login, so GitHub answers as it does anyone: a repository
 * it doesn't show is private, or not there yet. Whatever stops the answer
 * (no connection, a rate limit, a captive portal's page) is `unknown` and
 * never an error: what it is asked for goes on without it.
 */
export async function visibilityOf(invocation: Invocation, root: string, waitMs = 5_000): Promise<Visibility> {
  const remote = await remoteRepository(root, invocation.io.env);

  if (!("owner" in remote)) return { kind: "none" };

  const name = `${remote.owner}/${remote.name}`;

  try {
    const repository = await githubClient(invocation, null, AbortSignal.timeout(waitMs)).repository(remote.owner, remote.name);

    return repository === null || repository.private ? { kind: "private" } : { kind: "public", name };
  } catch {
    return { kind: "unknown", name };
  }
}

/** `visibilityOf` for a first deploy, begun before its other reads so that they seldom wait for it. */
export const visibilityForDeploy = (invocation: Invocation, root: string) => visibilityOf(invocation, root, deployWaitMs);

/** INVALID_ARGUMENTS where the folder's azine.local.json is of a Project other than `projectId` (null: any), whose details nobody else may have: azine never writes over it. */
export async function refuseOthersFile(root: string, projectId: string | null, io: Invocation["io"]): Promise<void> {
  const other = await localFileProjectIn(root, io);

  if (other === null || other === projectId) return;

  throw new AzineError("INVALID_ARGUMENTS", `${localFileName} in this folder is another Project's (${other}); nothing was changed`, { hint: `move ${localFileName} out of this folder, then run azine template again` });
}

const question = "Your GitHub repo is public. Keep your Azure details out of it?";

/** Under the question: what the details are, for someone who hasn't met the words. The tenant's ID is in the workflow alone, never in azine.json. */
const explanation = `These are IDs and names that show where your app runs, ${detailsExample}. With GitHub Actions, your tenant's ID too. They hold no passwords, keys or env values.`;

/**
 * Asked on a first deploy from a repository that GitHub shows anyone, never
 * where it isn't public or GitHub gave no answer. A yes makes the Project a
 * Template before azine.json is written, so that file never holds the
 * details. The yes is greyed out while the folder has the
 * azine.local.json of a Project other than this one (`projectId`).
 */
export function publicRepoQuestion<T extends CiHeld>(at: { root: string; io: Invocation["io"]; seen: Promise<Visibility>; projectId: () => string }): Question<T> {
  return {
    id: "public-repo",
    reading: "Asking GitHub who can read this repo…",
    async ask(answers) {
      if ((await at.seen).kind !== "public") return skip(answers);

      const other = await localFileProjectIn(at.root, at.io);
      const isTaken = other !== null && other !== at.projectId();

      return {
        choose: {
          title: question,
          explanation,
          options: [
            {
              key: "yes",
              label: "Yes",
              detail: `they go to ${localFileName}, which git ignores. A teammate needs that file from you to deploy`,
              ...(isTaken && { refused: `${localFileName} here is another Project's: move it out of this folder first` }),
              answer: () => ({ answers: { ...answers, keepsDetails: true }, line: <AnswerLine label="Azure details" value="kept out of the repo" note={`in ${localFileName}, which git ignores`} /> }),
            },
            {
              key: "no",
              label: "No",
              detail: `they go to ${linkFileName}. Anyone can read them once you push it`,
              answer: () => ({ answers: { ...answers, keepsDetails: false }, line: <AnswerLine label="Azure details" value={`in ${linkFileName}`} note={`anyone can read them once you push it; ${makesTemplate} takes them out`} /> }),
            },
          ],
          start: isTaken ? "no" : "yes",
        },
      };
    },
  };
}
