// The Previews' login as azine.json has it: each App's access, the CI side
// it follows, and the registrations the Previews sign in with.

import { isJob } from "./app-object.ts";
import { appPreviewsKey, previewsRegistrationKey } from "./easy-auth.ts";
import { namingOf } from "./link.ts";
import { previewRegistrationsWanted } from "./preview-access.ts";

import type { AppEntry, Link } from "./link.ts";
import type { SignIn } from "./login-plan.ts";
import type { PreviewAccessApp, PreviewRegistrationWanted, PreviewSide } from "./preview-access.ts";

/** Each App as the Previews' login sees it: an App moved to another stays out, as a job (it serves no request). */
export function previewAccessApps(link: Link): PreviewAccessApp[] {
  return link.apps.flatMap((app) => (app.movedTo === undefined ? [{ app: app.name, access: app.access ?? "public", web: !isJob(app), clientId: app.appRegistration ?? app.madeAppRegistration, previewsClientId: appPreviewsClientId(app) }] : []));
}

/** The client ID of the registration a `people` App's Previews have to themselves: one brought, else the one azine made. */
export function appPreviewsClientId(app: AppEntry): string | undefined {
  return app.previewAppRegistration ?? app.madePreviewRegistration;
}

/** The client ID of the Previews' own registration for `tenant` Apps: one brought, else the one azine made. */
export function previewsClientId(link: Link): string | undefined {
  return link.ci?.previewAppRegistration ?? link.ci?.madePreviewRegistration;
}

/**
 * The registrations the Previews sign in with, each named as the
 * sign-in rows show it: a brought one by its client ID, one azine made by
 * the name it gives it. With Previews off, those of the Apps with a login.
 */
export function previewRegistrationsOf(link: Link): PreviewRegistrationWanted[] {
  const wanted = previewRegistrationsWanted({ naming: namingOf(link), clientId: link.appRegistration ?? link.madeAppRegistration, previewsClientId: previewsClientId(link) }, previewAccessApps(link), previewsSide(link));

  return wanted.map((entry) => {
    const brought = broughtFor(link, entry.key);

    return brought === undefined ? entry : { ...entry, name: brought };
  });
}

/** The client ID of the registration brought for `key`, as `previewRegistrationsWanted` gives keys; none for one azine makes. */
function broughtFor(link: Link, key: string): string | undefined {
  if (key === "project") return link.appRegistration;

  if (key === previewsRegistrationKey) return link.ci?.previewAppRegistration;

  return link.apps.find((app) => appPreviewsKey(app.name) === key)?.previewAppRegistration ?? link.apps.find((app) => app.name === key)?.appRegistration;
}

/** The CI side the Previews' logins follow: azine.json's `ci`, none while its Previews are off. */
export function previewsSide(link: Link): PreviewSide | undefined {
  return link.ci?.previews === "off" ? undefined : link.ci;
}

/** How Previews sign in, by azine.json's `ci`: through the wildcard line unless it says another way. */
export function previewsSignIn(ci: NonNullable<Link["ci"]>): SignIn {
  return ci.signIn ?? "wildcard";
}
