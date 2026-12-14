import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { z } from "zod";

import { writeAtomically } from "../files.ts";

// azine's own logins, kept as az keeps its sign-in: where there
// is no keychain, in owner-only files in ~/.azine/. logins.json says
// what each login is; a secret azine was given (typed, or on stdin) is in a
// file of its own under secrets/. A certificate, a secret file or a
// federated token file is never copied: only its path is kept.

const servicePrincipalCredential = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("certificate"), path: z.string() }),
  z.object({ kind: z.literal("secret-file"), path: z.string() }),
  /** A secret azine keeps itself, under secrets/. */
  z.object({ kind: z.literal("secret") }),
  z.object({ kind: z.literal("federated-token"), path: z.string() }),
]);

export type SavedCredential = z.infer<typeof servicePrincipalCredential>;

const savedServicePrincipal = z.object({
  kind: z.literal("service-principal"),
  id: z.string(),
  tenant: z.string(),
  clientId: z.string(),
  credential: servicePrincipalCredential,
  savedAt: z.string(),
});

/** A person's browser or device-code sign-in; MSAL's token cache holds its refresh token. */
const savedUser = z.object({
  kind: z.literal("user"),
  id: z.string(),
  account: z.string(),
  tenant: z.string(),
  homeAccountId: z.string(),
  savedAt: z.string(),
});

const savedLogin = z.discriminatedUnion("kind", [savedServicePrincipal, savedUser]);

export type SavedLogin = z.infer<typeof savedLogin>;

export type SavedServicePrincipal = z.infer<typeof savedServicePrincipal>;

export type SavedUser = z.infer<typeof savedUser>;

// Kept whole when a login is saved or removed: an entry this azine can't
// read (a newer azine's kind or shape), a field it doesn't know, and the
// file's other keys stay as written, as machine.json's do.
const loginsFile = z.looseObject({ logins: z.array(z.unknown()) });

type LoginsFile = z.infer<typeof loginsFile>;

/** An entry's id, read or not: an unreadable entry with a saved or removed login's id goes with it. */
const entryId = z.object({ id: z.string() });

const listFile = (config: string) => join(config, "logins.json");

/** The file holding a saved login's secret: named by a hash of the login's id, which holds a tenant and client ID. */
function secretFile(config: string, id: string): string {
  return join(config, "secrets", createHash("sha256").update(id).digest("hex").slice(0, 32));
}

/** MSAL's token cache for azine's own user sign-ins. */
export function userTokenCacheFile(config: string): string {
  return join(config, "msal-token-cache.json");
}

/** azine's own logins on this machine, the newest first; an entry this version can't read is left out. */
export async function savedLogins(config: string): Promise<SavedLogin[]> {
  const entries = (await loginsOnFile(config)).logins.flatMap((entry) => savedLogin.safeParse(entry).data ?? []);

  return entries.toSorted((a, b) => b.savedAt.localeCompare(a.savedAt));
}

/** logins.json as written, every entry and key; no logins when the file is missing or isn't one. */
async function loginsOnFile(config: string): Promise<LoginsFile> {
  return loginsFile.safeParse(await Bun.file(listFile(config)).json().catch(() => null)).data ?? { logins: [] };
}

/** Writes logins.json without the entries whose id is `id`, read or not, and with `login` first when given; the rest as written. */
async function writeLogins(config: string, id: string, login?: SavedLogin): Promise<void> {
  const file = await loginsOnFile(config);
  const others = file.logins.filter((entry) => entryId.safeParse(entry).data?.id !== id);

  await writeAtomically(listFile(config), `${JSON.stringify({ ...file, logins: login === undefined ? others : [login, ...others] }, null, 2)}\n`, 0o600);
}

/** Saves a login, replacing an earlier one with the same id, and its secret when azine keeps it. */
export async function saveLogin(config: string, login: SavedLogin, secret?: string): Promise<void> {
  if (secret !== undefined) await writeAtomically(secretFile(config, login.id), secret, 0o600);

  await writeLogins(config, login.id, login);

  // A credential replaced by one azine doesn't keep leaves no secret behind.
  if (secret === undefined) await rm(secretFile(config, login.id), { force: true });
}

/** Deletes a saved login and its secret. */
export async function removeSavedLogin(config: string, id: string): Promise<void> {
  await rm(secretFile(config, id), { force: true });
  await writeLogins(config, id);
}

/** The secret azine keeps for a saved login, or null when its file is gone. */
export async function savedSecret(config: string, id: string): Promise<string | null> {
  return Bun.file(secretFile(config, id))
    .text()
    .catch(() => null);
}
