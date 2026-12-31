// What a deploy does with the env keys that stand for another App's address
// (app-addresses.ts), on its Plan and in its write.

import { z } from "zod";

import { sha256 } from "./names.ts";

import type { AzureEnv } from "./env-change.ts";
import type { EnvValue } from "./env-files.ts";

/** A path as `addresses` keeps it: from its first `/`, with no query or fragment, as those may hold a secret and azine.json never does. */
export const addressPath = /^\/[^\s?#]*$/;

/** A key with the App it stands for and that App's address on one Stage. */
export type AddressValue = { name: string; app: string; address: string };

/**
 * A key of the Plan's App that stands for another App's address, and what
 * the deploy does: `add` or `change` writes it, `keep` finds it there, and
 * `changed-in-azure` leaves a value someone else gave it, as a deploy
 * overwrites no env changed in Azure.
 */
export const plannedAddressSchema = z.object({ name: z.string(), app: z.string(), address: z.string(), action: z.enum(["add", "change", "keep", "changed-in-azure"]) });

export type PlannedAddress = z.infer<typeof plannedAddressSchema>;

/** What a deploy does with each address, against the App's env as Azure has it (null for a new App). */
export async function planAddresses(azure: AzureEnv | null, values: readonly AddressValue[]): Promise<PlannedAddress[]> {
  return Promise.all(
    values.map(async (value): Promise<PlannedAddress> => {
      const has = azure?.keys.find((key) => key.name === value.name);

      if (has === undefined) return { ...value, action: "add" };

      if (has.value === value.address) return { ...value, action: "keep" };

      const recorded = azure?.record?.keys[value.name];
      const azines = recorded !== undefined && has.value !== null && (await sha256(has.value)) === recorded.hash;

      return { ...value, action: azines ? "change" : "changed-in-azure" };
    }),
  );
}

/** An address as an env write takes it: a plain env var. */
export function plainValue({ name, address }: Pick<AddressValue, "name" | "address">): EnvValue {
  return { name, value: address, plain: true };
}

/** The addresses a deploy writes: those it adds or changes. */
export function addressesToWrite(planned: readonly PlannedAddress[] | undefined): EnvValue[] {
  return (planned ?? []).flatMap((entry) => (entry.action === "add" || entry.action === "change" ? [plainValue(entry)] : []));
}

/** An App's env once the deploy wrote its addresses: `values` with them over it, as a new App is made with and a build gets. */
export function withAddresses(values: readonly EnvValue[], planned: readonly PlannedAddress[] | undefined): EnvValue[] {
  const written = addressesToWrite(planned);

  return written.length === 0 ? [...values] : [...values.filter((value) => !written.some((entry) => entry.name === value.name)), ...written];
}

/** The Plan's reason for updating an App for its addresses alone: `DOTNET_ACTIONS_URL set to api's address`; undefined when it writes none. */
export function addressReason(planned: readonly PlannedAddress[] | undefined): string | undefined {
  const written = (planned ?? []).filter((entry) => entry.action === "add" || entry.action === "change");

  return written.length === 0 ? undefined : written.map((entry) => `${entry.name} set to ${entry.app}'s address`).join(", ");
}
