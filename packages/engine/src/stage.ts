// A Stage: production, or a Preview of one git branch. The engine takes a
// Stage and never reads git: the CLI hands it a branch name.

import { z } from "zod";

import { previewNamePart } from "./resource-names.ts";

import type { AppSettings } from "./app-settings.ts";

/** Production, or the Preview of `branch`, whose name part (`<branch-slug>-<hash4>`) is `name`: as a Plan carries it to the driver. */
export const stageSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("production") }), z.object({ kind: z.literal("preview"), branch: z.string(), name: z.string() })]);

export type Stage = z.infer<typeof stageSchema>;

/** A Preview of one branch. */
export type PreviewStage = Extract<Stage, { kind: "preview" }>;

export const productionStage: Stage = { kind: "production" };

/** The Preview of `branch`, with its name part (`previewNamePart`). */
export async function previewStage(projectId: string, branch: string): Promise<PreviewStage> {
  return { kind: "preview", branch, name: await previewNamePart(projectId, branch) };
}

/** The Preview group: in production's subscription, by its name and its resource ID. */
export type PreviewGroup = { subscription: string; name: string; id: string };

/** The Preview group `name` in production's subscription. */
export function previewGroupNamed(subscription: string, name: string): PreviewGroup {
  return { subscription, name, id: `/subscriptions/${subscription}/resourceGroups/${name}` };
}

/** The packed tag's Stage part: `s=production`, or `s=preview` with the Preview's `p=` on an App's own resource. */
export function stageTagParts(stage: Stage, app: string | null): string[] {
  return app === null || stage.kind === "production" ? sharedTagParts(stage.kind) : ["s=preview", `p=${stage.name}`];
}

/** The packed tag's Stage part on a resource no one App owns: `s=` alone, as the Preview group's serve every Preview. */
export function sharedTagParts(kind: Stage["kind"]): string[] {
  return [`s=${kind}`];
}

/** Whether a packed tag's parts name this Stage: its `s=`, and its `p=` for a Preview. */
export function inStage(parts: string[], stage: Stage, app: string | null): boolean {
  const wanted = stageTagParts(stage, app);
  const have = parts.filter((part) => part.startsWith("s=") || part.startsWith("p="));

  return have.length === wanted.length && wanted.every((part) => have.includes(part));
}

/** The repository prefix a Project's images are under, `azine/<projectId>/`: the trailing slash keeps `azine/p1` from covering `azine/p10`. */
export function projectRepositories(projectId: string): string {
  return `azine/${projectId}/`;
}

/** The prefix a Project's Preview images are under, `azine/<projectId>/preview/` (`imageRepository`). */
export function previewRepositories(projectId: string): string {
  return `${projectRepositories(projectId)}preview/`;
}

/**
 * The repositories a Stage pushes to, which a push role there needs to
 * reach and nothing wider: a Preview's `azine/<projectId>/preview/`,
 * production's the Project's whole prefix.
 */
export function pushRepositories(projectId: string, stage: Stage): string {
  return stage.kind === "production" ? projectRepositories(projectId) : previewRepositories(projectId);
}

/**
 * The repository an App's image is pushed to in a Stage: production's
 * `azine/<projectId>/<app>`, a Preview's `azine/<projectId>/preview/<name>/<app>`,
 * so a Preview's images go by their prefix when it is removed and
 * production's per-App clean-up never takes them.
 */
export function imageRepository(projectId: string, stage: Stage, app: string): string {
  return stage.kind === "production" ? `${projectRepositories(projectId)}${app}` : `${previewRepositories(projectId)}${stage.name}/${app}`;
}

/** The sizing a Stage's App runs with: a Preview always scales to zero, whatever azine.json asks. */
export function stageSettings(stage: Stage, settings: AppSettings | undefined): AppSettings | undefined {
  return stage.kind === "production" ? settings : { ...settings, minReplicas: 0 };
}
