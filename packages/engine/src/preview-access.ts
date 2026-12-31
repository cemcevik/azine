import { appPreviewsKey, previewsRegistrationKey } from "./easy-auth.ts";
import { type Access, type PreviewAccess, type PreviewRegistration, needsLogin } from "./login-plan.ts";
import { previewsRegistrationName, registrationName } from "./resource-names.ts";

import type { RegistrationNaming } from "./resource-names.ts";

/**
 * Who may open the Previews: `azine.json`'s `ci.previewAccess` and
 * `ci.previewRegistration`, each absent reading as `public` and
 * `separate`. A Project without CI, or with its Previews off, has none.
 */
export type PreviewSide = { previewAccess?: PreviewAccess | undefined; previewRegistration?: PreviewRegistration | undefined };

/** An App's login on its Previews: its access there, and whether it signs in with a registration of the Previews' own. */
type PreviewLogin = { access: Access; separate: boolean };

/**
 * An App's login on its Previews:
 * an App with a login in production keeps it, a Preview is never weaker
 * than production, and one only the other Apps reach has no public
 * address there either; one public in production takes `ci.previewAccess`.
 * `separate`: it signs in with a registration of the Previews' own, so no
 * Preview can receive a sign-in meant for production. Only `shared`, or a
 * Project whose Previews CI doesn't deploy (no `side`), uses production's.
 */
export function previewLoginOf(production: Access, side: PreviewSide | undefined): PreviewLogin {
  const access = production === "public" ? (side?.previewAccess ?? "public") : production;

  return { access, separate: side !== undefined && side.previewRegistration !== "shared" && needsLogin(access) };
}

/**
 * One App as the Previews' login sees it: its name, its access in
 * production, whether it serves requests (a job takes no login), the client
 * ID of its own registration (brought, else made), and that of its
 * Previews' own while they are limited to people.
 */
export type PreviewAccessApp = { app: string; access: Access; web: boolean; clientId?: string | undefined; previewsClientId?: string | undefined };

/** Whether "Who may open the Previews?" is asked: an App serving requests is public in production. */
export function asksPreviewAccess(apps: PreviewAccessApp[]): boolean {
  return apps.some((app) => app.web && app.access === "public");
}

/**
 * A registration the Previews sign in with: the Project's
 * (`project`), an App's own (its name), the Previews' own for `tenant`
 * (`previewsRegistrationKey`), or one App's Previews' own for `people`
 * (`appPreviewsKey`); its client ID when `azine.json` has it.
 */
export type PreviewRegistrationWanted = { key: string; name: string; access: "tenant" | "people"; clientId?: string | undefined; apps: string[] };

/**
 * The registrations the Previews sign in with: under `shared`, the one
 * production would use at that access (the Project's for `tenant`, the
 * App's own for `people`); under `separate`, the Previews' own, one for
 * every App anyone in the tenant may open and one per App limited to
 * people, whose list is then that App's alone. Each with the client ID `azine.json` records, none
 * for one still to be made, at the terminal.
 */
export function previewRegistrationsWanted(project: RegistrationsProject, apps: PreviewAccessApp[], side: PreviewSide | undefined): PreviewRegistrationWanted[] {
  const wanted = new Map<string, PreviewRegistrationWanted>();

  for (const app of apps.filter((entry) => entry.web)) {
    const login = previewLoginOf(app.access, side);

    const { access } = login;

    if (!needsLogin(access)) continue;

    const { key, name, clientId } = signsInWith({ access, separate: login.separate }, project, app);
    const had = wanted.get(key);

    wanted.set(key, had === undefined ? { key, name, access, ...(clientId !== undefined && { clientId }), apps: [app.app] } : { ...had, apps: [...had.apps, app.app] });
  }

  return [...wanted.values()];
}

/** The Project as the Previews' registrations are named from it: how it names them, and the client IDs `azine.json` records for the Project's registration and the Previews' own for `tenant`. */
type RegistrationsProject = { naming: RegistrationNaming; clientId?: string | undefined; previewsClientId?: string | undefined };

/** The registration an App's Previews sign in with, by their access and whether it is theirs alone: its key, its name and its recorded client ID. */
function signsInWith(login: { access: "tenant" | "people"; separate: boolean }, project: RegistrationsProject, app: PreviewAccessApp) {
  if (login.separate) {
    return login.access === "tenant"
      ? { key: previewsRegistrationKey, name: previewsRegistrationName(project.naming), clientId: project.previewsClientId }
      : { key: appPreviewsKey(app.app), name: previewsRegistrationName(project.naming, app.app), clientId: app.previewsClientId };
  }

  return login.access === "tenant" ? { key: "project", name: registrationName(project.naming), clientId: project.clientId } : { key: app.app, name: registrationName(project.naming, app.app), clientId: app.clientId };
}
