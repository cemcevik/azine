import { previewsRegistrationKey, registrationName } from "./easy-auth.ts";
import { type Access, type PreviewRegistration, needsLogin } from "./login-plan.ts";

/**
 * Who may open the Previews: `azine.json`'s
 * `ci.previewAccess` and `ci.previewRegistration`, each absent reading as
 * `public` and `shared`.
 */
export type PreviewSide = { previewAccess?: Access | undefined; previewRegistration?: PreviewRegistration | undefined };

/** An App's login on its Previews: its access there, and whether it signs in with the Previews' own registration. */
type PreviewLogin = { access: Access; separate: boolean };

/**
 * An App's login on its Previews:
 * an App with a login in production keeps it, a Preview is never weaker
 * than production; one public in production takes `ci.previewAccess`.
 * `separate`: it signs in with the Previews' own registration, which
 * covers every App whose Previews have the Previews' access.
 */
export function previewLoginOf(production: Access, side: PreviewSide | undefined): PreviewLogin {
  const previews = side?.previewAccess ?? "public";
  const access = needsLogin(production) ? production : previews;

  return { access, separate: side?.previewRegistration === "separate" && needsLogin(access) && access === previews };
}

/** One App as the Previews' login sees it: its name, its access in production, whether it serves requests (a job takes no login), and the client ID of its own registration (brought, else made). */
export type PreviewAccessApp = { app: string; access: Access; web: boolean; clientId?: string | undefined };

/** Whether "Who may open the Previews?" is asked: an App serving requests is public in production. */
export function asksPreviewAccess(apps: PreviewAccessApp[]): boolean {
  return apps.some((app) => app.web && app.access === "public");
}

/** Whether "Should production and Previews share one app registration?" is asked: Previews have a login, and an App has the same one in production. */
export function asksPreviewRegistration(apps: PreviewAccessApp[], previewAccess: Access): boolean {
  return asksPreviewAccess(apps) && needsLogin(previewAccess) && apps.some((app) => app.web && app.access === previewAccess);
}

/**
 * A registration the Previews sign in with: the Project's
 * (`project`), an App's own (its name), or the Previews' own
 * (`previewsRegistrationKey`); its client ID when `azine.json` has it.
 */
export type PreviewRegistrationWanted = { key: string; name: string; access: "tenant" | "people"; clientId?: string | undefined; apps: string[] };

/**
 * The registrations the Previews sign in with: under `shared`, the one
 * production would use at that access (the Project's for `tenant`, the
 * App's own for `people`); under `separate`, the Previews' own, one for
 * every App it covers. Each with the client ID `azine.json` records, none
 * for one still to be made, at the terminal.
 */
export function previewRegistrationsWanted(project: RegistrationsProject, apps: PreviewAccessApp[], side: PreviewSide | undefined): PreviewRegistrationWanted[] {
  const wanted = new Map<string, PreviewRegistrationWanted>();

  for (const app of apps.filter((entry) => entry.web)) {
    const login = previewLoginOf(app.access, side);

    if (login.access === "public") continue;

    const access = login.access;
    const { key, name, clientId } = signsInWith(login.separate ? "previews" : access === "tenant" ? "project" : "app", project, app);
    const had = wanted.get(key);

    wanted.set(key, had === undefined ? { key, name, access, ...(clientId !== undefined && { clientId }), apps: [app.app] } : { ...had, apps: [...had.apps, app.app] });
  }

  return [...wanted.values()];
}

/** The Project as the Previews' registrations are named from it: its name, and the client IDs `azine.json` records for the Project's and the Previews' own registration. */
type RegistrationsProject = { name: string; clientId?: string | undefined; previewsClientId?: string | undefined };

/** A registration's key, name and recorded client ID, by its kind: the Previews' own, the Project's, or the App's own. */
function signsInWith(kind: "previews" | "project" | "app", project: RegistrationsProject, app: PreviewAccessApp) {
  switch (kind) {
    case "previews":
      return { key: previewsRegistrationKey, name: previewsRegistrationName(project.name), clientId: project.previewsClientId };
    case "project":
      return { key: "project", name: registrationName(project.name), clientId: project.clientId };
    case "app":
      return { key: app.app, name: registrationName(project.name, app.app), clientId: app.clientId };
  }
}

/** The name of the Previews' own registration: `azine-<project>-previews`. */
export function previewsRegistrationName(project: string): string {
  return `azine-${project}-previews`;
}
