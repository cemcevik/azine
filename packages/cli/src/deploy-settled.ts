// The types the deploy's stages share: what a deploy knows once settled, and
// each App it works on. They live below deploy.ts and its stages so a stage
// imports them without importing the deploy back.

import type { BuildDecision } from "./build/choice.ts";
import type { CiBump } from "./ci-pin.tsx";
import type { DetectedBuild, LoginChoice, NetworkFlags } from "./deploy-screens.tsx";
import type { RailpackCommands } from "./build/detect.ts";
import type { AppsKept, AppsPicked } from "./apps-question.tsx";
import type { WorkspaceBuild } from "./build/route.ts";
import type { Answers } from "./deploy-answers.ts";
import type { SkippedKeys } from "./deploy-env-values.tsx";
import type { DeployLog } from "./deploy-log.ts";
import type { NetworkAnswers } from "./deploy-network.ts";
import type { SettledRoute } from "./deploy-route.ts";
import type { Continues, DeployNotice } from "./deploy-state.ts";
import type { EnvChoice, FoundEnvFiles } from "./env-files.ts";
import type { Login } from "./login/logins.ts";
import type { PrComment } from "./pr-comment.ts";
import type { Visibility } from "./public-repo.tsx";
import type { Access, AppEntry, AppWorkspace, EnvFileText, Link, ProjectTags, Stage, TemplateSettings } from "@azine/engine";

/**
 * What the deploy knows of an App's env files: the env flags' choice (null
 * for none), the files found, the folder they are in and that folder from
 * the Project's root (`from`: the App's own, or `.` when its folder has
 * none and the root's are offered), and the files chosen
 * (null until chosen), which `--env-file` names from `cwd`. `recorded`:
 * the choice is the files azine.json's `envFiles` names (`app add
 * --env-file`), not a flag, with those no longer there.
 */
export type EnvFilesState = { choice: EnvChoice | null; found: FoundEnvFiles; folder: string; from: string; files: EnvFileText[] | null; cwd: string; recorded?: { app: string; missing: string[] } };

/** What the deploy knows once its arguments, login and build are settled. */
export type Settled = {
  link: Link | null;
  /** A Template's azine.json whose local file isn't here: `link` is null, and the first deploy starts from what it says. Null for any other Project. */
  template: TemplateSettings | null;
  /** Who can read the folder's GitHub repository, asked as the deploy began; null for a deploy whose azine.json can't newly publish anything: any but a first one, a Template's, a Preview's. */
  seen: Promise<Visibility> | null;
  /** The Apps azine.json lists: the Link's, or the Template's; none on any other first deploy. */
  listed: readonly AppEntry[];
  /** The Stage the deploy deploys. */
  stage: Stage;
  /** The Preview group azine.json links, else the one `--preview-group` names. */
  previewGroup: string | undefined;
  /** Every App runs on Functions: the Plan has no Environment or registry, and nothing asks where to build. */
  functionsOnly: boolean;
  answers: Answers;
  /** The network asked for by flags or the Link. */
  network: NetworkAnswers;
  /** The network flags, for the first-deploy questions they answer. */
  networkFlags: NetworkFlags;
  /** The Project's own tags: azine.json's, with the `--tag` flags'; undefined for none. */
  tags: ProjectTags | undefined;
  regionFlag: string | undefined;
  linkedRegion: string | undefined;
  projectIdFlag: string | undefined;
  /** `--project-name`: a new Project's name; undefined without it, and in a linked Project, whose azine.json has it. */
  projectName: string | undefined;
  /** null while a person still picks the login among several (the Account question). */
  login: Login | null;
  loginChoice: LoginChoice;
  /** The Project's root: where azine.json is, or goes. */
  root: string;
  /** The first App's, which a deploy of one App shows and asks about; `detectedShown` once the lockfile question drew it above itself. */
  detectedShown: boolean;
  detected: DetectedBuild;
  env: EnvFilesState;
  /** Every App the deploy works on, the first among them. */
  apps: DeployApp[];
  /** The deploy's log: written to its file once the deploy has an ID, everything before that kept for it. */
  log: DeployLog;
  /** Where the Project's last deploy stopped, when it was interrupted or cancelled. */
  continues: Continues | null;
  /** Where the image is built and why there, or the build question a person is asked. */
  build: BuildDecision;
  /** The same for a first deploy whose questions send an App to Container Apps. */
  containerAppsBuild: BuildDecision;
  /** A first deploy's lockfile questions: each App's other lockfile, by its folder from the root. */
  lockfiles: ReadonlyMap<string, string>;
  /** Runs Railpack here for each Railpack App once its build is placed here, once for the commands "Change…" left it with; nothing for any other. */
  recipeHere: (picked?: AppsPicked) => Promise<void>;
  /** What the Apps question was left with, kept while the deploy asks. */
  appsKept: AppsKept;
  /** The keys `--skip-env` deploys without a value, by App. */
  skippedEnv: SkippedKeys;
  /** The folders azine.json doesn't list that this deploy leaves out, named under the Plan. */
  notices: DeployNotice[];
  /** `--access`: who may visit the Apps this deploy names. */
  accessFlag: Access | undefined;
  /** In CI, the pull request comment the deploy's end writes; null elsewhere. */
  comment?: PrComment | null;
  /** The workflow's version bump the CI-pin question answered: a row of the Plan's CI section, written beside azine.json after the yes; null where it wasn't asked. */
  ciBump?: CiBump | null;
};

/** One App the deploy works on: the name its questions and their answers are kept by (`askedAs`: its own before any question renames it, so two Apps of one folder never share an answer), what was detected (its name, Route, recipe and folder from the root), its folder, its env files, its azine.json entry, and its Route as settled with that entry as this deploy writes it back (null on a first deploy). */
export type DeployApp = {
  askedAs: string;
  detected: DetectedBuild;
  folder: string;
  env: EnvFilesState;
  linked: AppEntry | undefined;
  /** Whether it looks like a web server: one that doesn't starts unticked in the Apps question. */
  web: boolean;
  /** The JS workspace root detection found it a package of: the Apps question names it, and never takes one azine writes no commands for. */
  workspace: AppWorkspace | null;
  /** How it builds as a package of a JS workspace: from the workspace's root, with azine's commands; null for none. */
  inWorkspace: WorkspaceBuild | null;
  /** The azine.json entry of the App this one is made beside, on the other Target: its env, access, env files and commands are copied. */
  movedFrom?: AppEntry;
  /** A job a first deploy's Change… made of the folder: its schedule or trigger and its command, as `job add` writes them; absent for a web App, and for an App azine.json lists, whose entry says. */
  job?: Pick<AppEntry, "schedule" | "trigger" | "command">;
  routed: SettledRoute & { entry: AppEntry | null };
  /** Runs Railpack here for the App with these commands, once for each set; nothing for a Dockerfile App. */
  recipeHere: (commands: RailpackCommands) => Promise<void>;
};

