// Each command's handler, by its name in the command table (commands.ts):
// a command registers here, and cli.ts runs whichever a line names.

import { template } from "./template.tsx";
import { accessAdd, accessList, accessRm, accessView } from "./access.tsx";
import { appAdd } from "./app-add.tsx";
import { appSet, appView } from "./app-set.ts";
import { cancel } from "./cancel.ts";
import { choices } from "./choices.ts";
import { ci, ciInit, ciUpdate } from "./ci-init.ts";
import { defaults, defaultsImport, defaultsReset, defaultsSet } from "./defaults.tsx";
import { deploy } from "./deploy.ts";
import { destroy } from "./destroy.ts";
import { envEdit, envList, envPull, envPush, envRm, envSet, envView } from "./env.tsx";
import { job, jobAdd, jobSet } from "./job.tsx";
import { jobRun } from "./job-run.tsx";
import { login } from "./login/command.ts";
import { previewLs } from "./preview-ls.ts";
import { previewPrune } from "./preview-prune.tsx";
import { preview, previewRm } from "./preview-rm.tsx";
import { settings, settingsBuild } from "./settings.tsx";
import { skill, skillInstall } from "./skill-install.tsx";
import { status } from "./status.ts";
import { telemetry, telemetryOff, telemetryOn, telemetryStatus } from "./telemetry.tsx";

import type { Invocation } from "./cli.ts";
import type { CommandName } from "./commands.ts";

/** A command; it may return its exit status, else 0. */
export type Handler = (invocation: Invocation) => Promise<number | void>;

export const handlers: Record<CommandName, Handler> = {
  login,
  deploy,
  status,
  cancel,
  destroy,
  choices,
  env: envView,
  "env list": envList,
  "env set": envSet,
  "env rm": envRm,
  "env push": envPush,
  "env edit": envEdit,
  "env pull": envPull,
  access: accessView,
  "access list": accessList,
  "access add": accessAdd,
  "access rm": accessRm,
  job,
  "job add": jobAdd,
  "job set": jobSet,
  "job run": jobRun,
  app: appView,
  "app add": appAdd,
  "app set": appSet,
  settings,
  "settings build": settingsBuild,
  defaults,
  "defaults set": defaultsSet,
  "defaults reset": defaultsReset,
  "defaults import": defaultsImport,
  preview,
  "preview ls": previewLs,
  "preview rm": previewRm,
  "preview prune": previewPrune,
  ci,
  "ci init": ciInit,
  "ci update": ciUpdate,
  template,
  telemetry,
  "telemetry status": telemetryStatus,
  "telemetry off": telemetryOff,
  "telemetry on": telemetryOn,
  skill,
  "skill install": skillInstall,
};
