import { accessValues, AzineError, mayCreateRegistrations, broughtOwnership, broughtRow, countAssigned, findAppRegistration, findProjectRegistration, findRegistration, graphClient, isRequestDenied, makeRegistration, needsLogin, planLogins, readTenant, targetNamed, whenRefused, withRegistrations } from "@azine/engine";

import { armDeps } from "./deps.ts";
import { stringValue } from "./flag-values.ts";
import { tokenIdentity } from "./login/token.ts";
import { nothingCreated, readingPlanLine } from "./deploy-screens.tsx";
import { Line, printLines } from "./tui/look.tsx";
import { isGuid, plain } from "@azine/engine";
import { AnswerLine, askQuestions, WentBack } from "./tui/questions.tsx";

import type { Invocation } from "./cli.ts";
import type { AppRegistrationResult } from "./deploy-state.ts";
import type { Login } from "./login/logins.ts";
import type { Cancelled } from "./tui/look.tsx";
import type { NamePrompt, Prompt, Question } from "./tui/questions.tsx";
import type { Access, AppEntry, ArmClient, GraphClient, Link, Plan, RegistrationItem, SignIn, TargetName, Tenant } from "@azine/engine";

// A login in front of an App:
// `--access`, the two questions a first deploy asks per App at a
// terminal, the Plan's registration rows, and the registration made right
// after the Plan's confirm, before any ARM write, or brought when the
// tenant refuses to let the login make one.

/** A registration someone else made, its client ID given in the flow: its registration as Graph read it, null when Graph refuses the login that read. */
export type GivenRegistration = { clientId: string; registration: NonNullable<Awaited<ReturnType<typeof findRegistration>>> | null };

/** Each App's access, and the registration given for it in the flow where the login may not create one, by the App's folder. */
export type LoginAnswers = { access?: Record<string, Access>; registrations?: Record<string, GivenRegistration> };

/** Where the login may not create an app registration (`mayCreateRegistrations` false): the Graph client the client ID is checked with, and the tenant the question names; null where it may, or it can't tell. */
type CreateRefused = (login: Login) => Promise<{ graph: GraphClient; tenant: Tenant } | null>;

/**
 * `--access`, checked with the other arguments before a login: `public`,
 * `tenant` or `people` ("Only people I add"). Undefined when absent.
 */
export function accessFlagOf(invocation: Invocation): Access | undefined {
  const flag = stringValue(invocation.values, "access");

  if (flag === undefined) return undefined;

  const access = accessValues.find((value) => value === flag);

  if (access === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--access ${flag} is not an access: it is public, tenant or people`, { hint: "run azine deploy again with --access public, --access tenant or --access people" });
  }

  return access;
}

/** `--app-registration`, checked with the other arguments before a login: a client ID (a GUID), lower-cased as Entra gives it. Undefined when absent. */
export function appRegistrationFlagOf(invocation: Invocation): string | undefined {
  const flag = stringValue(invocation.values, "app-registration");

  if (flag === undefined) return undefined;

  if (!isGuid(flag.trim())) {
    throw new AzineError("INVALID_ARGUMENTS", `--app-registration ${flag} is not a client ID`, {
      hint: "a client ID looks like 00000000-0000-0000-0000-000000000000: copy it from the registration's page in Entra, then run azine deploy again",
    });
  }

  return flag.trim().toLowerCase();
}

/** Where `--app-registration` goes: the Project's, for its `tenant` Apps, or one `people` App's own. */
type FlaggedRegistration = { project?: string; app?: { name: string; clientId: string } };

/**
 * Where `--app-registration` goes, by the access of the Apps the deploy
 * names: `tenant` Apps → the Project's; exactly one
 * `people` App → that App's. INVALID_ARGUMENTS when none has a login, when
 * they mix `tenant` and `people` (a `people` App has a registration of its
 * own), or when several are `people`.
 */
export function flaggedRegistration(clientId: string | undefined, access: Map<string, Access>): FlaggedRegistration {
  if (clientId === undefined) return {};

  const tenant = [...access].flatMap(([name, value]) => (value === "tenant" ? [name] : []));
  const people = [...access].flatMap(([name, value]) => (value === "people" ? [name] : []));

  if (tenant.length === 0 && people.length === 0) {
    throw new AzineError("INVALID_ARGUMENTS", "--app-registration names a registration for a login, and no App this deploy names has one", { hint: "run azine deploy again with --access tenant or --access people" });
  }

  if (tenant.length > 0 && people.length > 0) {
    throw new AzineError("INVALID_ARGUMENTS", `--app-registration names one registration, and this deploy's Apps sign in two ways: ${tenant.join(", ")} anyone in the tenant, ${people.join(", ")} only people you add`, {
      hint: "an App set to people has a registration of its own: run azine deploy --app <app> --app-registration <client-id> for each App on its own",
    });
  }

  if (people.length > 1) {
    throw new AzineError("INVALID_ARGUMENTS", `--app-registration names one registration, and ${people.join(", ")} are each set to only people you add`, {
      hint: "an App set to people has a registration of its own: run azine deploy --app <app> --app-registration <client-id> for each App on its own",
    });
  }

  const [own] = people;

  return own === undefined ? { project: clientId } : { app: { name: own, clientId } };
}

/** The login's tenant ID, from its ARM token: the tenant its Graph token is asked in too. */
export async function tenantIdOf(invocation: Invocation, login: Login): Promise<string> {
  const token = await login.credential.getToken(invocation.cloud.armScope);

  return tokenIdentity(token?.token ?? "").tenant ?? login.tenants[0] ?? "";
}

/** A Graph client with the login's credential: the same login and tenant as its ARM token. */
export function graphOf(invocation: Invocation, login: Login, logger?: ReturnType<typeof armDeps>["logger"]): GraphClient {
  const deps = armDeps(invocation, login.credential);

  return graphClient(logger === undefined ? deps : { ...deps, logger }, invocation.cloud);
}

/** One App the login questions are about: its folder, and its name as the answers so far give it. */
export type LoginAsked = { path: string; name: (answers: LoginAnswers) => string; asked: () => boolean };

/** What "Who can visit" reads: the login's tenant, its name and default domain, once per login. */
type TenantRead = (login: Login) => Promise<Tenant>;

/**
 * The login questions for each App: `? Add a login (Easy
 * Auth) to <app>?` No (preselected) / Yes; on Yes, where the login may not
 * create an app registration (`refused`), `? Client ID of an existing
 * registration` right there, before the Plan (esc
 * goes back to the login question); then `? Who can visit
 * <app>?` Anyone in <tenant> / Only people I add. An App not `asked` (it
 * exists, or `--access` answers it) gets none.
 */
export function loginQuestions<T extends LoginAnswers>(apps: LoginAsked[], tenant: (answers: T) => Promise<Tenant>, named: boolean, refused: (answers: T) => ReturnType<CreateRefused>): Question<T>[] {
  // The answer line names the App only when the deploy works on several: `api: no`, else `no`.
  const loginValue = (name: string, value: string) => (named ? `${name}: ${value}` : value);

  return apps.flatMap((app): Question<T>[] => {
    const access = (answers: T, value: Access): T => ({ ...answers, access: { ...answers.access, [app.path]: value } });

    return [
      {
        id: `login:${app.path}`,
        reading: readingPlanLine,
        ask(answers) {
          if (!app.asked()) return Promise.resolve({ auto: { answers, line: null } });

          const name = plain(app.name(answers));

          return Promise.resolve({
            choose: {
              title: `Add a login (Easy Auth) to ${name}?`,
              options: [
                { key: "no", label: "No", detail: "anyone with the URL can open it", answer: () => ({ answers: access(answers, "public"), line: <AnswerLine label="Login (Easy Auth)" value={loginValue(name, "no")} /> }) },
                { key: "yes", label: "Yes", detail: "visitors sign in with their Microsoft work account", answer: () => ({ answers: access(answers, "tenant"), line: null }) },
              ],
              start: "no",
            },
          } satisfies Prompt<T>);
        },
      },
      {
        id: `login-registration:${app.path}`,
        reading: "Reading what your login may do in Entra…",
        async ask(answers) {
          const { [app.path]: _given, ...others } = answers.registrations ?? {};
          const without: T = { ...answers, registrations: others };
          const answered = answers.access?.[app.path];
          const asked = !app.asked() || answered === undefined || !needsLogin(answered) ? null : await refused(answers);

          if (asked === null) return { auto: { answers: without, line: null } };

          // Another App's answer to start from: the Apps that sign in alike share one registration.
          const earlier = Object.values(others)[0]?.clientId;
          const prompt = clientIdPrompt<T>(asked.graph, asked.tenant, (given) => ({ ...without, registrations: { ...others, [app.path]: given } }), `${plain(asked.tenant.name)} doesn't let your login create app registrations · ask your platform team for one`);

          return { name: earlier === undefined ? prompt : { ...prompt, initial: earlier } };
        },
      },
      {
        id: `login-who:${app.path}`,
        reading: "Reading your tenant…",
        async ask(answers) {
          const answered = answers.access?.[app.path];

          // Not after the first question's No.
          if (!app.asked() || (answered !== undefined && !needsLogin(answered))) return { auto: { answers, line: null } };

          const name = plain(app.name(answers));
          const read = await tenant(answers);
          const tenantName = plain(read.name);

          return {
            choose: {
              title: `Who can visit ${name}?`,
              options: [
                {
                  key: "tenant",
                  label: `Anyone in ${tenantName}`,
                  detail: `everyone who can sign in to ${plain(read.domain ?? read.id)}`,
                  answer: () => ({ answers: access(answers, "tenant"), line: <AnswerLine label="Login (Easy Auth)" value={loginValue(name, `Anyone in ${tenantName}`)} /> }),
                },
                {
                  key: "people",
                  label: "Only people I add",
                  detail: "you first; add others with azine access add",
                  answer: () => ({ answers: access(answers, "people"), line: <AnswerLine label="Login (Easy Auth)" value={loginValue(name, "Only people I add")} /> }),
                },
              ],
            },
          } satisfies Prompt<T>;
        },
      },
    ];
  });
}

/** The login questions on their own (a later deploy's new App, or flags that answered every other question): each App's access, and a registration given where the login may not create one, by its folder. */
export async function askLoginsAlone(invocation: Invocation, login: Login, apps: LoginAsked[], named: boolean, cancelled: Cancelled, refused: CreateRefused): Promise<LoginAnswers> {
  const tenant = tenantReader(invocation);

  return askQuestions<LoginAnswers>(invocation.io, {}, loginQuestions<LoginAnswers>(apps, () => tenant(login), named, () => refused(login)), cancelled);
}

/** One App of the Plan, for its login's row: its name, the access it ends with, whether it had a login before, its Target, its own resource's ID once it exists, and the registration it brought as its own (`people`). */
type AppAccess = {
  app: string;
  access: Access;
  had: Access;
  target: TargetName;
  appId: string | null;
  brought?: string | undefined;
  replaced?: string | undefined;
  flagged?: boolean | undefined;
  /** The client ID of its own registration azine made (`madeAppRegistration`), for a login Graph refuses. */
  made?: string | undefined;
  newHost?: (() => Promise<string | null>) | undefined;
};

/**
 * The Plan with its login rows: when Entra is read is the engine's
 * rule (`planLogins`). Returns the tenant too, for the end of the
 * deploy's `login:` line.
 */
export async function withLogins(
  invocation: Invocation,
  arm: ArmClient,
  login: Login,
  plan: Plan,
  project: { projectId: string; name: string; brought: string | undefined; replaced?: string | undefined; flagged?: boolean | undefined; made?: string | undefined; preview?: boolean | undefined; signIn?: SignIn | undefined },
  apps: AppAccess[],
): Promise<{ plan: Plan; tenant: Tenant | null }> {
  const graph = graphOf(invocation, login);
  const read = await planLogins(arm, graph, { ...project, tenantId: await tenantIdOf(invocation, login) }, apps.map(({ target, ...app }) => ({ ...app, target: targetNamed(target) })));

  return { plan: withRegistrations(plan, read.registrations), tenant: read.tenant };
}

/** The tenant a Plan's login rows name, for the end of the deploy's `login:` line. */
export function tenantOf(plan: Plan): Tenant | null {
  return plan.registrations?.[0]?.tenant ?? null;
}

/** Whether the Plan makes or deletes a registration, which a person confirms (the login's `+` row, a `people` App's own `-` row). */
export function makesRegistration(plan: Plan): boolean {
  return (plan.registrations ?? []).some((row) => row.action === "create" || row.action === "delete");
}

/**
 * The Plan's registrations made, right after its confirm and before any
 * ARM write. A tenant that refuses the login
 * (`Authorization_RequestDenied`): at a terminal, the client ID of a
 * registration someone else made is asked, and the row comes back
 * brought, for the Plan to be shown and confirmed again (`brought`); with
 * no terminal, APP_REGISTRATION_REFUSED.
 */
export async function makeRegistrations(invocation: Invocation, login: Login, plan: Plan): Promise<{ plan: Plan; brought: RegistrationItem | null } | "back"> {
  const rows = plan.registrations ?? [];

  if (!rows.some((row) => row.action === "create")) return { plan, brought: null };

  const graph = graphOf(invocation, login);
  const made: RegistrationItem[] = [];
  let brought: RegistrationItem | null = null;

  // Each row in turn: the shared one and each `people` App's own; a tenant that refuses one is asked for each it refuses.
  for (const row of rows) {
    try {
      made.push(await makeRegistration(graph, plan.projectId, row));
    } catch (error) {
      const refused = error instanceof AzineError && error.code === "APP_REGISTRATION_REFUSED";

      if (!refused || !invocation.interactive) throw error;

      const given = await askClientId(invocation, graph, row.tenant);

      // Esc at the client ID: back to the Plan's question.
      if (given === null) return "back";

      const asBrought = broughtRow(row, given.clientId, given.registration);

      brought ??= asBrought;
      made.push(asBrought);
    }
  }

  return { plan: { ...plan, registrations: made }, brought };
}

/** At a terminal: the tenant refused, then `? Client ID of an existing registration` (`clientIdPrompt`); null at esc. */
export async function askClientId(invocation: Invocation, graph: GraphClient, tenant: Tenant): Promise<GivenRegistration | null> {
  printLines(
    invocation.io,
    <Line mark="notice">{`${plain(tenant.name)} doesn't let your login create app registrations.`}</Line>,
  );

  const prompt = clientIdPrompt<{ given?: GivenRegistration }>(graph, tenant, (given) => ({ given }));

  const answered = await askQuestions<{ given?: GivenRegistration }>(invocation.io, {}, [{ id: "client-id", reading: "", ask: () => Promise.resolve({ name: prompt }) }], nothingCreated(), undefined, new WentBack()).catch((error: Error) => {
    if (error instanceof WentBack) return null;

    throw error;
  });

  if (answered === null) return null;

  if (answered.given === undefined) throw new AzineError("INTERNAL_ERROR", "The client ID was answered without its registration");

  return answered.given;
}

/**
 * `? Client ID of an existing registration`, checked against Entra
 * as it is typed: a GUID, a registration there, one the login owns; one
 * Graph refuses the login the read of is taken as typed, its
 * redirect URI left to its owner. `subtitle` says why
 * it is asked where the tenant's refusal wasn't said before it.
 */
export function clientIdPrompt<T>(graph: GraphClient, tenant: Tenant, settle: (given: GivenRegistration) => T, subtitle = "ask your platform team for one"): NamePrompt<T> {
  const found = new Map<string, NonNullable<Awaited<ReturnType<typeof findRegistration>>>>();
  const unread = new Set<string>();

  return {
    title: "Client ID of an existing registration",
    subtitle,
    enter: "continue",
    keepMessageLine: true,
    async check(typed) {
      const clientId = typed.trim();

      if (!isGuid(clientId)) return { ok: false, message: "a client ID looks like 00000000-0000-0000-0000-000000000000" };

      // Graph refuses the login the read (a service principal with no Graph permission): the client ID is taken as typed, and its redirect URI is left to its owner (notice `redirect-uri-needed`).
      const registration = await findRegistration(graph, clientId).catch((error: Error) => {
        if (isRequestDenied(error)) return "unread" as const;

        throw error;
      });

      if (registration === "unread") {
        unread.add(clientId);

        return { ok: true, message: "your login can't read it: its owner adds the redirect URI" };
      }

      if (registration === null) return { ok: false, message: `no app registration in ${plain(tenant.name)} has this client ID` };

      // Owned with its enterprise app before it is used; not yet: the prompt stays open for another client ID or esc.
      if ((await broughtOwnership(graph, registration.appId)).length > 0) return { ok: false, message: "you don't own this registration yet" };

      found.set(clientId, registration);

      return { ok: true, message: plain(registration.displayName ?? clientId) };
    },
    answer: (typed) => {
      const clientId = typed.trim();

      return {
        answers: settle({ clientId, registration: found.get(clientId) ?? null }),
        line: <AnswerLine label="Registration" value={plain(found.get(clientId)?.displayName ?? clientId)} note={unread.has(clientId) ? "not read" : "yours"} />,
      };
    },
  };
}

/** What a `people` App's list holds, as its login line says it: a count, or for a list the deploy just made, the person deploying or nobody. */
type Assigned = number | "you" | "nobody yet";

/**
 * What an App's login is, as `status` and the end of a deploy name it:
 * `Anyone in <tenant>`, or `only people you add (<n>)`, `(you)`
 * on the list azine just made with the person deploying on it, `(nobody
 * yet)` on one a service principal's deploy made; null for an App without a login. `assigned` undefined: the
 * list isn't known.
 */
function loginWords(access: Access | undefined, tenant: Tenant | null, assigned?: Assigned): string | null {
  if (!needsLogin(access)) return null;

  if (access === "tenant") return `Anyone in ${plain(tenant?.name ?? "your tenant")}`;

  return assigned === undefined ? "only people you add" : `only people you add (${String(assigned)})`;
}

/** The end of a deploy's `login:` line under an App's URL, or null for an App without a login: a `people` App's names how to add someone. */
export function loginLine(access: Access | undefined, tenant: Tenant | null, people?: { app: string; assigned: Assigned | undefined }): string | null {
  const words = loginWords(access, tenant, people?.assigned);

  if (words === null) return null;

  return access === "people" && people !== undefined ? `login (Easy Auth): ${words} · azine access add <email> --app ${plain(people.app)}` : `login (Easy Auth): ${words}`;
}

/** Reads a login's tenant once: "Who can visit" names it. */
export function tenantReader(invocation: Invocation): TenantRead {
  const reads = new Map<string, Promise<Tenant>>();

  return (login) => {
    const read = reads.get(login.id) ?? (async () => readTenant(graphOf(invocation, login), await tenantIdOf(invocation, login)))();

    reads.set(login.id, read);

    return read;
  };
}

/** Whether each login may create app registrations (`mayCreateRegistrations`), read once per login at the first yes to a login question that needs it. */
export function createRefusedReader(invocation: Invocation, tenant: TenantRead): CreateRefused {
  const reads = new Map<string, ReturnType<CreateRefused>>();

  return (login) => {
    const read =
      reads.get(login.id) ??
      (async () => {
        const graph = graphOf(invocation, login);

        return (await mayCreateRegistrations(graph)) === false ? { graph, tenant: await tenant(login) } : null;
      })();

    reads.set(login.id, read);

    return read;
  };
}

/**
 * What `status` shows of the Project's logins: the tenant, the
 * registration its `tenant` Apps sign in with, and each `people` App's own
 * with how many its list holds (null when Entra has none, or the login may
 * not read it).
 */
export type LoginStatus = { tenant: Tenant; registration: AppRegistrationResult | null; people: Record<string, { registration: AppRegistrationResult; assigned: number | null } | null> };

/** The Project's logins for `status`: read from Entra only when an App has one. */
export async function readLoginStatus(invocation: Invocation, login: Login, link: Link): Promise<LoginStatus | null> {
  if (!link.apps.some((app) => needsLogin(app.access))) return null;

  const graph = graphOf(invocation, login);
  const peopleApps = link.apps.filter((app) => app.access === "people");

  const [tenant, found, own] = await Promise.all([
    readTenant(graph, await tenantIdOf(invocation, login)),
    link.apps.some((app) => app.access === "tenant") ? whenRefused(link.appRegistration === undefined ? findProjectRegistration(graph, link.projectId) : findRegistration(graph, link.appRegistration), null) : null,
    Promise.all(
      peopleApps.map(async (app) => {
        const registration = await whenRefused(findAppRegistration(graph, link.projectId, app.name, app.appRegistration), null);

        if (registration === null) return [app.name, null] as const;

        const assigned = await whenRefused(countAssigned(graph, registration.appId), null);

        return [app.name, { registration: { clientId: registration.appId, madeByAzine: app.appRegistration === undefined }, assigned }] as const;
      }),
    ),
  ]);

  return { tenant, registration: found === null ? null : { clientId: found.appId, madeByAzine: link.appRegistration === undefined }, people: Object.fromEntries(own) };
}

/** An App's login as `status --json` gives it. */
type AppLoginStatus = { access: Access; appRegistration?: AppRegistrationResult };

/** An App's login in `status --json`: its access, and the registration when it has a login (a `people` App's own). */
export function loginStatusOf(app: AppEntry, logins: LoginStatus | null): AppLoginStatus {
  const access = app.access ?? "public";
  const registration = !needsLogin(access) ? null : access === "people" ? (logins?.people[app.name]?.registration ?? null) : (logins?.registration ?? null);

  return { access, ...(registration !== null && { appRegistration: registration }) };
}

/** An App's `login (Easy Auth):` cell in `status`: `login (Easy Auth): Anyone in <tenant>` or `login (Easy Auth): only people you add (<n>)`; null for an App without a login. */
export function loginCell(app: AppEntry, logins: LoginStatus | null): string | null {
  const words = loginWords(app.access, logins?.tenant ?? null, logins?.people[app.name]?.assigned ?? undefined);

  return words === null ? null : `login (Easy Auth): ${words}`;
}
