// ASP.NET Core encrypts sign-in cookies with keys a container keeps in
// memory, so without keys kept elsewhere everyone is signed out by each
// deploy, restart and wake from zero
// (https://learn.microsoft.com/en-us/aspnet/core/security/data-protection/configuration/default-settings).
// Container Apps keeps them when `runtime.dotnet.autoConfigureDataProtection`
// is true, from ASP.NET Core 8.0.4 on
// (https://learn.microsoft.com/en-us/aspnet/core/host-and-deploy/scaling-aspnet-apps/scaling-aspnet-apps).
// Only preview API versions have the setting, and a write of the whole App
// in a stable one drops it (observed 2026-12-30): so an App with the setting
// is read and written here in a preview version, every other in the stable one.
//
// An App that stores its keys itself needs nothing turned off: ASP.NET Core
// then ignores the platform's
// (https://github.com/dotnet/aspnetcore/blob/release/10.0/src/DataProtection/DataProtection/src/Internal/KeyManagementOptionsPostSetup.cs).

import { z } from "zod";

import { apiVersions } from "./api-versions.ts";
import { AzineError } from "./errors.ts";
import { fingerprintLast } from "./fingerprint.ts";
import { keyOf, packedOf, packedTag } from "./plan.ts";

import type { ArmClient } from "./arm/client.ts";
import type { Json } from "./http/send.ts";
import type { PlanItem, PlanNotice, SignInKeys, Tags } from "./plan.ts";

/** The Plan's words, and its reason for a Container App written only to turn the setting on. */
export const signInKeysReason = "keeps people signed in across deploys";

/** The packed tag's part on a Container App whose setting azine looks after: a write that hasn't the App's folder at hand finds it there. */
const keysMark = "keys";

const jsonObject = z.record(z.string(), z.json());

type JsonObject = z.infer<typeof jsonObject>;

/** The App's language settings as the preview version gives them: null on an App without any (observed 2026-12-30). */
const runtimeRead = z.object({ properties: z.object({ configuration: z.object({ runtime: jsonObject.nullish() }).nullish() }).optional() });

const dotnetRead = z.object({ dotnet: jsonObject.nullish() });

const taggedBody = z.object({ tags: z.record(z.string(), z.string()).nullish() });

const refusalRead = z.object({ azureCode: z.string() });

/** The setting as Azure has it; null when nobody set it. */
function settingOf(runtime: JsonObject): boolean | null {
  return z.boolean().safeParse(dotnetRead.safeParse(runtime).data?.dotnet?.["autoConfigureDataProtection"]).data ?? null;
}

/**
 * Whether Azure refused the preview version or the setting, rather than the
 * App. ARM's codes for a version it doesn't take
 * (https://learn.microsoft.com/en-us/azure/azure-resource-manager/troubleshooting/common-deployment-errors);
 * no refusal of the setting was ever seen, so one is told by its name.
 */
function refusesKeys(error: Error): boolean {
  if (!(error instanceof AzineError)) return false;

  const code = refusalRead.safeParse(error.details).data?.azureCode ?? "";

  return /^(InvalidApiVersionParameter|NoRegisteredProviderFound|InvalidResourceType)$/i.test(code) || /autoConfigureDataProtection|configuration\.runtime|runtime\.dotnet/i.test(error.message);
}

/** The App's language settings, empty for one without any or not there; `refused` when Azure doesn't take the preview version. */
async function readRuntime(arm: ArmClient, id: string): Promise<JsonObject | "refused"> {
  return arm.get(id, apiVersions.containerAppKeys, runtimeRead).then(
    (found) => found?.properties?.configuration?.runtime ?? {},
    (error: Error) => {
      if (refusesKeys(error)) return "refused" as const;

      throw error;
    },
  );
}

/** What a deploy does about the keys of the ASP.NET Core App at `id`. `runs`: it is there and has run. */
export async function plannedSignInKeys(arm: ArmClient, id: string, runs: boolean): Promise<SignInKeys> {
  const runtime = await readRuntime(arm, id);

  if (runtime === "refused") return "refused";

  const setting = runs ? settingOf(runtime) : null;

  return setting === null ? "set" : setting ? "kept" : "off";
}

/** The item with its packed tag marked when azine looks after its App's setting. */
export function withSignInKeysMark(item: PlanItem): PlanItem {
  if (item.signInKeys === undefined || item.signInKeys === "refused" || item.tags === undefined) return item;

  const value = packedOf(item.tags);

  if (value === undefined) return item;

  const parts = value.split(";").filter((part) => part !== keysMark);

  return { ...item, tags: { ...item.tags, [keyOf(item.tags, packedTag)]: fingerprintLast([...parts, keysMark]).join(";") } };
}

function isMarked(tags: Tags): boolean {
  return (packedOf(tags) ?? "").split(";").includes(keysMark);
}

/** The body with the language settings `runtime` and the setting at `value`. */
function withSetting(body: Json, runtime: JsonObject, value: boolean): Json {
  const app = jsonObject.parse(body);
  const properties = jsonObject.parse(app["properties"]);
  const configuration = jsonObject.parse(properties["configuration"]);
  const dotnet = { ...dotnetRead.safeParse(runtime).data?.dotnet, autoConfigureDataProtection: value };

  return { ...app, properties: { ...properties, configuration: { ...configuration, runtime: { ...runtime, dotnet } } } };
}

/**
 * Sends the whole Container App `body` through `put`, in the preview version
 * with the setting for one that has it or is to get it (`wanted`), else in
 * the stable version as it is. The setting is sent as Azure has it: a
 * `false` someone set stays, and only `wanted` turns on one nobody set.
 * When Azure refuses the preview version or the setting, the App goes in
 * the stable version; returns false when it lost the keys that way.
 */
export async function putKeepingKeys(arm: ArmClient, id: string, body: Json, wanted: boolean, put: (apiVersion: string, body: Json) => Promise<void>): Promise<boolean> {
  if (!wanted && !isMarked(taggedBody.safeParse(body).data?.tags ?? {})) {
    await put(apiVersions.containerApp, body);

    return true;
  }

  const runtime = await readRuntime(arm, id);
  const setting = runtime === "refused" ? null : (settingOf(runtime) ?? (wanted ? true : null));

  if (runtime !== "refused" && setting !== null) {
    const refused = await put(apiVersions.containerAppKeys, withSetting(body, runtime, setting)).then(
      () => false,
      (error: Error) => {
        if (refusesKeys(error)) return true;

        throw error;
      },
    );

    if (!refused) return true;
  }

  await put(apiVersions.containerApp, body);

  // An App whose setting was off, or gone from Azure, lost nothing.
  return runtime !== "refused" && setting !== true;
}

/** Notice `sign-in-keys-refused`: the deploy went on without the setting. */
export function signInKeysRefused(app: string): PlanNotice {
  return {
    kind: "sign-in-keys-refused",
    message: `Azure refused the setting that keeps people signed in to ${app}, so they may have to sign in again after each deploy. The deploy went on without it.`,
    app,
  };
}
