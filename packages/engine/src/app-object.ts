// The App as every `--json` names it: one Target-neutral object, whatever the
// App runs on, with its Target beside it. Nothing here imports anything, so a
// Target's own module can make one.

/** What an App is, as `azine.json` gives it (its `kind`, absent read as `web`): `web` serves requests; `job` runs to completion, on a schedule or when started. */
export const appSorts = ["web", "job"] as const;

export type AppSort = (typeof appSorts)[number];

/**
 * Whether an App is a job, in either of the two shapes that say it: an
 * `azine.json` entry (or one made from it) with `kind: "job"`, or the
 * Plan's side (its choices, the Handover's App) carrying the job's `job`.
 * No shape carries both. No App at all is not a job.
 */
export function isJob(app: { kind?: AppSort | undefined; job?: object | undefined } | undefined): boolean {
  return app !== undefined && (app.kind === "job" || app.job !== undefined);
}

/** An App in `--json`: its name in `azine.json`, the ID of its own resource (a Container App, a Function App), and its kind. */
export type AppObject = { name: string; id: string; kind: AppSort };

/**
 * The App object of the App named `name` in `azine.json` whose own resource
 * is `id`; its kind, unless given, as that resource says: a Container Apps
 * Job is a job's.
 */
export function appObject(name: string, id: string, kind: AppSort = /\/providers\/Microsoft\.App\/jobs\//i.test(id) ? "job" : "web"): AppObject {
  return { name, id, kind };
}
