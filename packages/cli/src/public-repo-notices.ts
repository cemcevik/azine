import { linkFileName } from "@azine/engine";
import { z } from "zod";

import type { Visibility } from "./public-repo.tsx";

/** The command that takes a Project's Azure details out of azine.json. */
export const makesTemplate = "azine template";

/** What the Azure details are, by two of them, wherever azine speaks of them to someone who may not have met the words. */
export const detailsExample = "such as your subscription's ID and your resource group's name";

export const visibilityUnknownNotice = z.object({ kind: z.literal("visibility-unknown"), message: z.string(), repository: z.string(), command: z.string() });

/** The notices on a repository that anyone can read, or may: `command` keeps the Azure details out of it. */
export const publicRepoNotices = [
  z.object({ kind: z.literal("repository-public"), message: z.string(), repository: z.string(), command: z.string() }),
  visibilityUnknownNotice,
] as const;

type PublicRepoNotice = z.infer<(typeof publicRepoNotices)[number]>;

/** Notice `repository-public`, for a Project that isn't a Template. */
export function repositoryPublic(name: string): Extract<PublicRepoNotice, { kind: "repository-public" }> {
  return { kind: "repository-public", message: `${name} is public on GitHub: anyone can read the Azure details in ${linkFileName} once you push it, ${detailsExample}. To keep them out of the repository, run ${makesTemplate} before you commit.`, repository: name, command: makesTemplate };
}

/** Notice `visibility-unknown`, for a Project whose azine.json has the details or is about to. */
export function visibilityUnknown(name: string): z.infer<typeof visibilityUnknownNotice> {
  return { kind: "visibility-unknown", message: `GitHub didn't say whether ${name} is public. If it is, anyone can read the Azure details in ${linkFileName} once you push it, ${detailsExample}. To keep them out of the repository, run ${makesTemplate} before you commit.`, repository: name, command: makesTemplate };
}

/** What a first deploy says of the repository where nobody was asked; nothing for one that isn't public. */
export function visibilityNotices(seen: Visibility): PublicRepoNotice[] {
  if (seen.kind === "public") return [repositoryPublic(seen.name)];

  return seen.kind === "unknown" ? [visibilityUnknown(seen.name)] : [];
}
