// A Function App's env: its app settings, azine's own left out (the keyless
// storage's `AzureWebJobsStorage__*`, the Functions host's `FUNCTIONS_*` and
// the record `AZINE_ENV_STATE`), with azine's record of what it wrote in that
// last one. Read with their values by `POST
// config/appsettings/list` and written back whole by `PUT
// config/appsettings`, which replaces every setting (Learn, "Web Apps
// - List Application Settings" and "Web Apps - Update Application
// Settings", read 2026-11-20). The Functions Target reads it here
// (`readFunctionAppEnv`); env-change.ts sees only the keys, the record and
// the change, as for a Container App.

import { z } from "zod";

import { checkAppSettingNames, envRecordSetting, isAzinesSetting, recordedKey, recordOf, recordOver } from "./env-record.ts";
import { AzineError } from "./errors.ts";
import { readOwnApp } from "./settled-names.ts";
import { apiVersions } from "./api-versions.ts";

import type { ArmClient } from "./arm/client.ts";
import type { AzureEnv, AzureKey, EnvChange, EnvChangeSummary, EnvEdit } from "./env-change.ts";
import type { EnvValue } from "./env-files.ts";
import type { EnvRecord, Written } from "./env-record.ts";
import type { EnvApp, EnvRead } from "./target.ts";

/**
 * The right a login needs to read a Function App's app settings, names
 * and all: Learn, "Azure permissions for Web and Mobile" (read 2026-11-20),
 * "List Web App's security sensitive settings, such as publishing
 * credentials, app settings and connection strings"; Reader's `*\/read`
 * doesn't include it (Learn, "Configure an App Service app": the Reader
 * role alone can't open the app settings).
 */
export const appSettingsListAction = "Microsoft.Web/sites/config/list/action";

/** `POST config/appsettings/list`'s answer: a StringDictionary, the settings in `properties` (Learn, "Web Apps - List Application Settings"). */
const appSettingsList = z.object({ properties: z.record(z.string(), z.string().nullable()).nullish() });

/** What azine reads of the site itself for env: that it exists, and its tags. */
const siteTags = z.object({ id: z.string(), tags: z.record(z.string(), z.string()).nullish() });

/** The Function App's app settings with their values; a login refused them is PERMISSION_DENIED naming the action. */
export async function listFunctionAppSettings(arm: ArmClient, id: string): Promise<Record<string, string>> {
  const listed = await arm.post(`${id}/config/appsettings/list`, apiVersions.web, null, appSettingsList).catch((error: Error) => {
    if (!(error instanceof AzineError) || error.code !== "PERMISSION_DENIED") throw error;

    throw new AzineError("PERMISSION_DENIED", `This login can't do ${appSettingsListAction} on ${id}: azine sends the Function App's app settings back with every change to it, so without them it sent nothing`, {
      hint: `ask the subscription's owner for a role on the Function App that includes ${appSettingsListAction} (Contributor has it), then run the same command again`,
      details: { ...error.details, action: appSettingsListAction, scope: id },
      cause: error,
    });
  });

  return Object.fromEntries(Object.entries(listed.properties ?? {}).map(([name, value]) => [name, value ?? ""]));
}

/** The record among the settings, whatever the case of its name. */
function recordSettingOf(settings: Record<string, string>): string | undefined {
  return Object.entries(settings).find(([name]) => name.toLowerCase() === envRecordSetting.toLowerCase())?.[1];
}

/** The Function App's env as Azure has it: its app settings but azine's own, and the record in `AZINE_ENV_STATE`. */
export function appSettingsEnv(settings: Record<string, string>, resource: string): AzureEnv {
  const keys = Object.entries(settings).flatMap(([name, value]): AzureKey[] => (isAzinesSetting(name) ? [] : [{ name, value, secret: null }]));
  const record = recordOf(recordSettingOf(settings), resource);

  return { store: "app-settings", keys, record, image: null, change: (edit, written) => appSettingsChange({ settings, keys, record }, edit, written) };
}

/**
 * The Function App's env (`app.id`): null when it doesn't exist
 * or isn't the Project's (`readOwnApp`). A
 * Function App's names come only with their values (`config/appsettings/list`),
 * so a login refused them is PERMISSION_DENIED here, before any names:
 * `env list` and the env view refuse too.
 */
export async function readFunctionAppEnv(arm: ArmClient, app: EnvApp): Promise<EnvRead | null> {
  // Before its settings are listed, as their values come with them.
  const found = await readOwnApp(arm, app, apiVersions.web, siteTags);

  if (found === null) return null;

  const azure = appSettingsEnv(await listFunctionAppSettings(arm, app.id), app.id);

  return { names: azure.keys.map((key) => key.name), tags: found.tags ?? {}, values: () => Promise.resolve(azure) };
}

type HeldSettings = { settings: Record<string, string>; keys: AzureKey[]; record: EnvRecord | null };

/**
 * What an edit sends: every app setting as Azure has it (azine's own
 * kept as they are), each key set given its value and each key removed
 * taken out, with the record of what azine wrote in `AZINE_ENV_STATE`, all
 * in one `PUT config/appsettings`. A key set to the value it has changes
 * nothing. Refused before anything is sent: a name the app-settings rule
 * refuses. Null when nothing changes. Never a new revision: Azure
 * restarts the Function App for any change (Learn, "Configure an App
 * Service app": "App Service triggers an app restart").
 */
async function appSettingsChange(azure: HeldSettings, edit: EnvEdit, written: Written): Promise<EnvChange | null> {
  checkAppSettingNames(edit.set, "same");

  const summary: EnvChangeSummary = { add: [], change: [], remove: [...edit.remove] };
  const record = recordOver(azure.record);
  const next = { ...azure.settings };

  for (const key of edit.set) {
    const has = azure.keys.find((entry) => entry.name === key.name);

    if (has !== undefined && has.value === key.value) continue;

    (has === undefined ? summary.add : summary.change).push(key.name);
    record.keys[key.name] = await recordedKey(null, key.value, written);
    next[key.name] = key.value;
  }

  if (summary.add.length + summary.change.length + summary.remove.length === 0) return null;

  for (const name of edit.remove) {
    delete next[name];
    delete record.keys[name];
  }

  for (const name of Object.keys(next)) if (name.toLowerCase() === envRecordSetting.toLowerCase()) delete next[name];

  next[envRecordSetting] = JSON.stringify(record);

  return { ...summary, templateChanged: false, body: { properties: next } };
}

/** A new Function App's app settings for its env keys, with the record of them in `AZINE_ENV_STATE`, written at `written.at` by `written.by`. None without keys. */
export async function firstAppSettings(keys: EnvValue[], written: Written): Promise<EnvValue[]> {
  if (keys.length === 0) return [];

  const record = recordOver(null);

  for (const { name, value } of keys) record.keys[name] = await recordedKey(null, value, written);

  return [...keys.map(({ name, value }) => ({ name, value })), { name: envRecordSetting, value: JSON.stringify(record) }];
}
