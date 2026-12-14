// The secret store: a Container App's secrets, read with their values and
// written back with the whole App. Its rules are Azure's, as observed on
// real Azure (2026-11-04). A named module with no interface until Key
// Vault is its second implementation.

import { containerAppSecrets, microsoftAppApiVersion } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

import type { ArmClient } from "./arm/client.ts";
import type { ContainerAppSecret } from "./arm/resources.ts";

/**
 * Where a resource's secrets are listed: the api-version its `listSecrets`
 * takes, the right a login needs for it (which every write to the
 * resource needs too, as it sends them back), and the resource as a
 * message names it.
 */
export type SecretsAt = { apiVersion: string; action: string; resource: string };

/** A Container App's. */
export const containerAppSecretsAt: SecretsAt = { apiVersion: microsoftAppApiVersion, action: "Microsoft.App/containerApps/listSecrets/action", resource: "Container App" };

/** Azure's rule for a secret's name: lowercase letters, digits and `-`, starting and ending with a letter or digit, at most 253 characters. */
const validSecretName = /^[a-z0-9](?:[a-z0-9-]{0,251}[a-z0-9])?$/;

/** The most one secret's value may hold: 256 KiB round-trips on Azure, 1 MiB hangs the App for 20 minutes, then fails it. */
export const maxSecretBytes = 64 * 1024;

/** The most all of a Container App's secrets may hold together. */
export const maxSecretsBytes = 512 * 1024;

/** A value's size as Azure stores it: its UTF-8 bytes. */
export function bytesOf(value: string): number {
  return new TextEncoder().encode(value).length;
}

/** The secret name for an env key (lowercase, `_` and `.` as `-`, leading and trailing `-` trimmed), or null when that is still no valid name. */
export function secretNameOf(key: string): string | null {
  const name = key.toLowerCase().replace(/[_.]/g, "-").replace(/^-+|-+$/g, "");

  return validSecretName.test(name) ? name : null;
}

/**
 * The Container App's secrets with their values. A login refused
 * `listSecrets` is PERMISSION_DENIED naming the action: a write without
 * them would delete every secret, so none is sent.
 */
export async function readSecrets(arm: ArmClient, id: string, at: SecretsAt = containerAppSecretsAt): Promise<ContainerAppSecret[]> {
  const listSecretsAction = at.action;

  const listed = await arm.post(`${id}/listSecrets`, at.apiVersion, null, containerAppSecrets).catch((error: Error) => {
    if (!(error instanceof AzineError) || error.code !== "PERMISSION_DENIED") throw error;

    throw new AzineError("PERMISSION_DENIED", `This login can't do ${listSecretsAction} on ${id}: azine sends the App's secrets back with every change to it, so without them it sent nothing`, {
      hint: `ask the subscription's owner for a role on the ${at.resource} that includes ${listSecretsAction} (Contributor has it), then run the same command again`,
      details: { ...error.details, action: listSecretsAction, scope: id },
      cause: error,
    });
  });

  return listed.value;
}

/** The secrets to send: those the App has, each of `set` added or given its new value. */
export function withSecrets(current: ContainerAppSecret[], set: ContainerAppSecret[]): ContainerAppSecret[] {
  const names = new Set(set.map((secret) => secret.name));

  return [...current.filter((secret) => !names.has(secret.name)), ...set];
}
