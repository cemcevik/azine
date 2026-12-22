// A Stage: production, or a Preview of one git branch. The engine takes a
// Stage and never reads git: the CLI hands it a branch name, the dashboard
// GitHub's.

import { z } from "zod";

import { maxAppName, projectHash, shortHash } from "./names.ts";

import type { AppSettings } from "./app-settings.ts";

/** Production, or the Preview of `branch`, whose name part (`<branch-slug>-<hash4>`) is `name`: as a Plan carries it to the driver. */
export const stageSchema = z.discriminatedUnion("kind", [z.object({ kind: z.literal("production") }), z.object({ kind: z.literal("preview"), branch: z.string(), name: z.string() })]);

export type Stage = z.infer<typeof stageSchema>;

/** A Preview of one branch. */
export type PreviewStage = Extract<Stage, { kind: "preview" }>;

export const productionStage: Stage = { kind: "production" };

/** The most characters of a branch's slug kept in a Preview's name, so the App part keeps at least 8. */
const maxSlug = 18;

/** A storage account's name: at most 24 lowercase letters and digits, unique across Azure. */
export const maxStorage = 24;

/** A branch as letters, digits and single hyphens, lowercase, cut to `maxSlug`; empty for a branch with no letter or digit. */
function branchSlug(branch: string): string {
  return branch
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, maxSlug)
    .replace(/-+$/, "");
}

/**
 * The Preview of `branch`: its name part `<branch-slug>-<hash4>`, the
 * hash of the Project ID and the full branch name, so the laptop and CI
 * name the same Preview.
 */
export async function previewStage(projectId: string, branch: string): Promise<PreviewStage> {
  const slug = branchSlug(branch);
  const hash = await shortHash(`${projectId}|${branch}`, 4);

  return { kind: "preview", branch, name: slug === "" ? hash : `${slug}-${hash}` };
}

/** The name of an App's own resource in a Preview: `<app>-<branch-slug>-<hash4>`, at most 32 characters, the App part shortened. */
export function previewResourceName(stage: PreviewStage, app: string): string {
  const appPart = app.slice(0, maxAppName - stage.name.length - 1).replace(/-+$/, "");

  return `${appPart}-${stage.name}`;
}

/** A Function App Preview's storage account: the App and the branch's slug in letters and digits, cut to 20, then 4 hex digits of the Project, App and branch. */
export async function previewStorageName(projectId: string, stage: PreviewStage, app: string): Promise<string> {
  const hash = await shortHash(`${projectId}|${app}|${stage.branch}`, 4);
  const prefix = `${app}${branchSlug(stage.branch)}`.toLowerCase().replaceAll(/[^a-z0-9]/g, "").slice(0, maxStorage - hash.length);

  return `${prefix}${hash}`;
}

/** The Preview group: in production's subscription, by its name and its resource ID. */
export type PreviewGroup = { subscription: string; name: string; id: string };

/** The Preview group's name: `linked`, else `<group>-preview`. */
function previewGroupName(productionGroup: string, linked: string | undefined): string {
  return linked ?? `${productionGroup}-preview`;
}

/**
 * The Project's Preview group: in production's subscription, named
 * `linked` (azine.json's `stages.preview.resourceGroup`, or
 * `--preview-group` on the deploy that first makes or finds it), else
 * `<group>-preview`.
 */
export function previewGroup(production: { subscription: string; resourceGroup: string }, linked?: string): PreviewGroup {
  const name = previewGroupName(production.resourceGroup, linked);

  return { subscription: production.subscription, name, id: `/subscriptions/${production.subscription}/resourceGroups/${name}` };
}

/** The resource group a Stage's own resources are in: production's, or the Preview group (`stages.preview.resourceGroup` when linked, else `<group>-preview`). */
export function stageGroup(stage: Stage, productionGroup: string, linkedPreviewGroup?: string): string {
  return stage.kind === "production" ? productionGroup : previewGroupName(productionGroup, linkedPreviewGroup);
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

/** The Preview identity's name, one for all of a Project's Previews: `id-preview-<hash8>` of the Project ID. */
export async function previewIdentityName(projectId: string): Promise<string> {
  return `id-preview-${await projectHash(projectId)}`;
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
