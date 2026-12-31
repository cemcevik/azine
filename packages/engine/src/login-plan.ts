import { z } from "zod";

// The login rows of a deploy's Plan and of a destroy's: the Entra
// registration an App's login signs in with, and what the deploy or
// destroy does to it. Plain data like the rest of the Plan, so it is
// shown, confirmed and handed to the driver as it is. A registration is no ARM resource: it lives beside the Plan's
// items, not among them.

/** Who may visit an App (`azine.json`'s `access`; `--access`): anyone with the URL, anyone in the tenant, only people added, or nobody but the Project's other Apps (`internal`: no public address). */
export const accessValues = ["public", "tenant", "people", "internal"] as const;

export type Access = (typeof accessValues)[number];

/** Who may open the Previews of an App public in production (`ci.previewAccess`; `--preview-access`). */
export const previewAccessValues = ["public", "tenant", "people"] as const;

export type PreviewAccess = (typeof previewAccessValues)[number];

/**
 * Whether an App with this access has a login: `tenant` and `people`.
 * Undefined is `azine.json`'s absent `access`, which reads as `public`.
 * The one rule for it, for every caller.
 */
export function needsLogin(access: Access | undefined): access is Exclude<Access, "public" | "internal"> {
  return access === "tenant" || access === "people";
}

/**
 * How a Project's Previews sign in (`azine.json`'s `ci.signIn`, which `ci
 * init` asks for): `wildcard`, the Environment's wildcard callback added once by the registration's
 * owner; `production`, Previews get no redirect URI; `per-preview`, each
 * Preview's own callback added and taken off. Absent reads as `wildcard`.
 */
export const signInModes = ["wildcard", "production", "per-preview"] as const;

export type SignIn = (typeof signInModes)[number];

/**
 * Whether the Previews CI deploys sign in with production's app
 * registration or with ones of their own (`azine.json`'s
 * `ci.previewRegistration`, `--preview-registration`). Absent reads as
 * `separate`.
 */
export const previewRegistrationModes = ["shared", "separate"] as const;

export type PreviewRegistration = (typeof previewRegistrationModes)[number];

/** A destroy's row removing the Previews' CI identity's `per-preview` sign-in grant: its ID the Graph path deleted. */
export const signInGrantDestroySchema = z.object({
  kind: z.enum(["graph-permission", "registration-owner", "role-assignment"]),
  id: z.string(),
  name: z.string(),
  registration: z.string().exactOptional(),
  symbol: z.literal("-"),
});

export type SignInGrantDestroy = z.infer<typeof signInGrantDestroySchema>;

/** The tenant a login signs in to: its ID, its display name and its default domain (null when the login can't read them). */
export const tenantSchema = z.object({ id: z.string(), name: z.string(), domain: z.string().nullable() });

export type Tenant = z.infer<typeof tenantSchema>;

/**
 * One registration as the deploy's Plan shows it. `create`: azine makes
 * it after the Plan's confirm, before any ARM write; `update`: an App's
 * login is added (`add`) or removed (`remove`), its redirect URI and its
 * Easy Auth config with it; `keep`: nothing changes; `delete`: a `people`
 * App's own registration azine made, deleted and purged once the App signs
 * in otherwise (it went `tenant` or `public`; `remove` names it).
 * `madeByAzine` false: a registration the Project or App brought
 * (`appRegistration`), never deleted. A `people` row is one App's own
 * (`apps` and `add`/`remove` name only it).
 */
export const registrationItemSchema = z.object({
  /** Stable across plans: `entra:<projectId>` for the Project's own, `entra:<clientId>` for one brought. */
  id: z.string(),
  name: z.string(),
  madeByAzine: z.boolean(),
  action: z.enum(["create", "update", "keep", "delete"]),
  symbol: z.enum(["+", "~", "=", "-"]),
  /** The access its Apps have: `tenant` for the Project's shared one, `people` for an App's own (its enterprise app requires assignment). */
  access: z.enum(["tenant", "people"]),
  /** How many people and groups a `people` row's list holds, as the deploy found it; absent before the registration exists. */
  assigned: z.number().exactOptional(),
  /** A `people` row azine makes: the deploy puts the signed-in login on its list, a person's; a service principal's goes on no list. */
  assignsLogin: z.literal(true).exactOptional(),
  /**
   * A row azine makes: the signed-in login, which azine adds as owner of the
   * registration and of its enterprise app once it made them, so a later
   * change goes by ownership, not by directory-wide rights. Its object ID
   * (`--json`'s `owner`), and whether it is a person (`you as owner`) or a
   * service principal. Absent when the login's token names no object ID.
   */
  owner: z.object({ objectId: z.string(), kind: z.enum(["user", "service-principal"]) }).exactOptional(),
  /** Known once it exists: set on a `create` row when azine has made it. */
  clientId: z.string().exactOptional(),
  objectId: z.string().exactOptional(),
  /** The Apps whose login this deploy adds, and removes. */
  add: z.array(z.string()),
  remove: z.array(z.string()),
  /** The Apps this deploy works on that sign in with it once it is done. */
  apps: z.array(z.string()),
  /** Among `apps`, those whose Easy Auth config changed in Azure: written again as azine writes it, a Forced setting. */
  reset: z.array(z.string()).exactOptional(),
  tenant: tenantSchema,
  /** Its ID tokens are off, and the deploy turns them on: Easy Auth's callback answers 401 without them. */
  idTokensOff: z.literal(true).exactOptional(),
  /**
   * Graph refused the login the read of the registration (a service
   * principal or managed identity with no Graph permission, which owning
   * the registration doesn't change): its redirect URIs are
   * unknown, so nothing is sent to Graph (a PATCH replaces the whole list);
   * the client ID comes from `azine.json` or the App's Easy Auth config.
   * Each App whose login this deploy first sets up (`add`) gets its Easy
   * Auth config and ends in notice `redirect-uri-needed`.
   */
  unread: z.literal(true).exactOptional(),
  /** The Project's `ci.signIn` the deploy follows; absent, `wildcard`. A Preview's deploy under `production` adds no callback and gives no notice. */
  signIn: z.enum(signInModes).exactOptional(),
  /** The line asked of the registration's owner is the Environment's wildcard, as Previews sign in with it; absent, the App's own callback. */
  wildcardLine: z.literal(true).exactOptional(),
  /**
   * A row whose people can't approve its sign-in themselves, and the tenant
   * hasn't approved it: `grant`, the
   * deploy approves it for everyone by the login's right, a person's or a
   * service principal's (`as` null where azine can't read whether it may, and
   * tries as the sign-in is set up); `needed`, an administrator has to. Absent when it
   * is approved, or the login may not read it.
   */
  approval: z.discriminatedUnion("action", [z.object({ action: z.literal("grant"), as: z.enum(["user", "service-principal"]).nullable() }), z.object({ action: z.literal("needed") })]).exactOptional(),
});

export type RegistrationItem = z.infer<typeof registrationItemSchema>;

/**
 * One registration as a destroy's Plan shows it: `delete` (made by
 * azine: deleted and purged from deleted items), or `update` (its
 * redirect URIs for the Apps removed, `remove`; a registration brought,
 * or the shared one when `destroy --app` removes one App of several).
 */
export const registrationDestroySchema = z.object({
  id: z.string(),
  name: z.string(),
  madeByAzine: z.boolean(),
  action: z.enum(["delete", "update"]),
  symbol: z.enum(["-", "~"]),
  objectId: z.string(),
  /** A brought registration's client ID, which the owners check and a wait for Entra name it by. */
  clientId: z.string().exactOptional(),
  /** The Apps whose redirect URIs go (`update`). */
  remove: z.array(z.string()),
  /** The redirect URIs that go: every one of the Project's Apps (`update`). */
  redirectUris: z.array(z.string()),
  /** A brought registration the login doesn't own (any more): nothing is written to it, and the Plan says azine's redirect URIs stay. */
  notOwned: z.literal(true).exactOptional(),
  /** With `notOwned`: Graph wouldn't let the login read the registration (a platform team's service principal), so its name is its client ID and nothing is written to it. */
  unread: z.literal(true).exactOptional(),
  /** With `notOwned`: addresses named as the Project's Previews' that stay, as nothing in Azure shows any more that azine added them. */
  unproven: z.array(z.string()).exactOptional(),
  /** A Preview's removal: a write Graph refuses keeps the URIs, ending in notice `redirect-uri-kept`, instead of stopping the removal. */
  keepIfRefused: z.literal(true).exactOptional(),
  /** Among `redirectUris`, those whose Preview is gone: left by a removal whose login couldn't change the registration. */
  gone: z.array(z.string()).exactOptional(),
});

/** A redirect URI a Preview's removal left on its registration, which an owner's later `preview prune` or `destroy` takes off. */
export const keptUriSchema = z.object({ uri: z.string(), registration: z.string() });

export type KeptUri = z.infer<typeof keptUriSchema>;

export type RegistrationDestroy = z.infer<typeof registrationDestroySchema>;
