import { linkFileName, localFileName } from "@azine/engine";
import { z } from "zod";

/**
 * What a write of a Template's Link has to say, as `--json` has it:
 * `local-file-changed` when azine.local.json holds something else than
 * before, which the team's copies of it and CI's then lack, and
 * `local-file-tracked` when git tracks the file, so a commit would publish
 * what a Template keeps out of git (`command` takes it out), and
 * `azure-details-removed` when a Template's azine.json had Azure details
 * again, as a merge of an older branch brings: `fields` are their paths.
 */
export const linkNotices = [
  z.object({ kind: z.literal("local-file-changed"), message: z.string(), file: z.string() }),
  z.object({ kind: z.literal("local-file-tracked"), message: z.string(), file: z.string(), command: z.string() }),
  z.object({ kind: z.literal("azure-details-removed"), message: z.string(), file: z.string(), fields: z.array(z.string()) }),
] as const;

const linkNotice = z.discriminatedUnion("kind", linkNotices);

export type LinkNotice = z.infer<typeof linkNotice>;

/** A command's `notices`, there only when there are any, for a command that has no others. */
export const linkNoticesField = { notices: z.array(linkNotice).exactOptional() };

/** Those of `notices` that a write of the Link gave. */
export function linkNoticesIn(notices: readonly { kind: string }[]): LinkNotice[] {
  return notices.flatMap((notice) => {
    const read = linkNotice.safeParse(notice);

    return read.success ? [read.data] : [];
  });
}

/** Files in a sentence: `azine.json, .gitignore and .github/workflows/azine.yml`. */
export function filesNamed(files: readonly string[]): string {
  return files.length < 2 ? files.join("") : `${files.slice(0, -1).join(", ")} and ${files.at(-1) ?? ""}`;
}

/** Notice `local-file-completed`: the Apps azine.local.json lacked, found in Azure; `file` gets their details once the deploy is confirmed. */
export const localFileCompletedNotice = z.object({ kind: z.literal("local-file-completed"), message: z.string(), file: z.string(), apps: z.array(z.string()) });

export type LocalFileCompleted = z.infer<typeof localFileCompletedNotice>;

/** `apps`: those it lacked; `signIn`: those it lacked only the app registration of. */
export function localFileCompleted(apps: string[], signIn: string[], inCi: boolean): LocalFileCompleted {
  const lacked = [...apps, ...signIn.map((app) => `the sign-in of ${app}`)];
  const them = lacked.length === 1 ? "it" : "them";

  // CI's copy of the file is a secret, which a run never writes: `ciFileOutdated` says what to do.
  return { kind: "local-file-completed", message: `${localFileName} didn't have ${lacked.join(", ")}: azine found ${them} in Azure${inCi ? "" : ` and adds ${them} to the file`}.`, file: localFileName, apps: [...apps, ...signIn] };
}

/** Notice `local-file-keep`: a Project's local file (`file`) is new, and nobody else has it. */
export const localFileKeepNotice = z.object({ kind: z.literal("local-file-keep"), message: z.string(), file: z.string() });

/** Notice `ci-copy-gone`: CI's copy of the local file isn't on GitHub any more, and may have been newer than the file saved in its place. */
export const ciCopyGoneNotice = z.object({ kind: z.literal("ci-copy-gone"), message: z.string(), file: z.string() });

export type CiCopyGone = z.infer<typeof ciCopyGoneNotice>;

export function ciCopyGone(): CiCopyGone {
  return { kind: "ci-copy-gone", message: `GitHub no longer has CI's copy of ${localFileName}, so azine can't tell whether that copy was newer than this file. If a teammate has a newer one, put it beside ${linkFileName} and run azine ci update.`, file: localFileName };
}

/** Notice `local-file-changed`. CI has its own copy of the file, once it is set up. */
export function localFileChanged(hasCi: boolean): LinkNotice {
  return { kind: "local-file-changed", message: `${localFileName} changed: ${hasCi ? "run azine ci update, and send" : "send"} the new file to your team.`, file: localFileName };
}

/** Notice `azure-details-removed`. */
export function azureDetailsRemoved(fields: string[], inCi: boolean): LinkNotice {
  // What a CI run writes stays on its runner.
  const done = inCi ? "azine didn't use them; the next azine deploy on a computer takes them out." : `azine didn't use them and took them out: commit ${linkFileName}.`;

  return {
    kind: "azure-details-removed",
    message: `${linkFileName} had Azure details in it again, as after a merge: ${fields.join(", ")}. ${done}`,
    file: linkFileName,
    fields,
  };
}

/** Notice `local-file-changed` of a CI run, which has no file to send: its secret lacks what the run found. */
export function ciFileOutdated(): LinkNotice {
  return { kind: "local-file-changed", message: `CI's copy of ${localFileName} is out of date: run azine ci update on a computer that has the file.`, file: localFileName };
}

/** Notice `local-file-tracked`. */
export function localFileTracked(): LinkNotice {
  const command = `git rm --cached ${localFileName}`;

  return { kind: "local-file-tracked", message: `git tracks ${localFileName}, which says where this Project is deployed: run ${command}, then commit.`, file: localFileName, command };
}
