import { accessValues, AzineError, mayCreateRegistrations, broughtOwnership, broughtRow, countAssigned, findAppRegistration, findProjectRegistration, findRegistration, graphClient, isRequestDenied, makeRegistration, needsLogin, planApprovals, planLogins, readTenant, targetNamed, whenRefused } from "@azine/engine";

import { armDeps } from "./deps.ts";
import { stringValue } from "./flag-values.ts";
import { tokenIdentity } from "./login/token.ts";
import { nothingCreated, readingPlanLine } from "./deploy-screens.tsx";
import { Line, printLines } from "./tui/look.tsx";
import { isGuid, plain } from "@azine/engine";
import { AnswerLine, askQuestions, WentBack } from "./tui/questions.tsx";

import type { Invocation } from "./cli.ts";
import type { AppRegistrationResult } from "./deploy-state.ts";
import type { OtherApps } from "./internal-access.ts";
import type { Login } from "./login/logins.ts";
import { Cancelled } from "./tui/look.tsx";
import type { NamePrompt, Prompt, Question } from "./tui/questions.tsx";
import type { Access, AppEntry, ArmClient, GraphClient, Link, Plan, RegistrationItem, RegistrationNaming, SignIn, TargetName, Tenant } from "@azine/engine";

// A login in front of an App:
// `--access`, the two questions a first deploy asks per App at a
// terminal, the Plan's registration rows, and the registration made right
// after the Plan's confirm, before any ARM write, or brought when the
// tenant refuses to let the login make one.

/** A registration someone else made, its client ID given in the flow: its registration as Graph read it, null when Graph refuses the login that read. */
export type GivenRegistration = { clientId: string; registration: NonNullable<Awaited<ReturnType<typeof findRegistration>>> | null };

/** Each App's access, and the registration given for it in the flow where the login may not create one, by what the App is asked as (`askedAs`). */
export type LoginAnswers = { access?: Record<string, Access>; registrations?: Record<string, GivenRegistration> };

/** Where the login may not create an app registration (`mayCreateRegistrations` false): the Graph client the client ID is checked with, and the tenant the question names; null where it may, or it can't tell. */
type CreateRefused = (login: Login) => Promise<{ graph: GraphClient; tenant: Tenant } | null>;

/**
 * `--access`, checked with the other arguments before a login: `public`,
 * `tenant`, `people` ("Only people I add") or `internal` ("Only my other
 * apps"). Undefined when absent.
 */
export function accessFlagOf(invocation: Invocation): Access | undefined {
  const flag = stringValue(invocation.values, "access");

  if (flag === undefined) return undefined;

  const access = accessValues.find((value) => value === flag);

  if (access === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--access ${flag} is not an access: it is public, tenant, people or internal`, { hint: "run azine deploy again with --access public, --access tenant, --access people or --access internal" });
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

/** One App the login questions are about: what its answers are kept by, its name as the answers so far give it, and the Project's other Apps that could call it, null for none (`otherAppsOf`). */
export type LoginAsked = { askedAs: string; name: (answers: LoginAnswers) => string; asked: () => boolean; others: () => Promise<OtherApps | null> };

/** What "Who can visit" reads: the login's tenant, its name and default domain, once per login. */
type TenantRead = (login: Login) => Promise<Tenant>;

/**
 * The login questions for each App: `? Add a login (Easy
 * Auth) to <app>?` No (preselected) / Yes, or where the Project's other Apps
 * could call it, `? Who can open <app>?` with "Only my other apps" beside
 * the two; on Yes, where the login may not
 * create an app registration (`refused`), `? Client ID of an existing
 * registration` right there, before the Plan (esc
 * goes back to the login question); then `? Who can visit
 * <app>?` Anyone in <tenant> / Only people I add. An App not `asked` (it
 * exists, or `--access` answers it) gets none. `tenant` gives null where
 * nobody is signed in to Azure.
 */
export function loginQuestions<T extends LoginAnswers>(apps: LoginAsked[], tenant: (answers: T) => Promise<Tenant | null>, named: boolean, refused: (answers: T) => ReturnType<CreateRefused>): Question<T>[] {
  // The answer line names the App only when the deploy works on several: `api: no`, else `no`.
  const loginValue = (name: string, value: string) => (named ? `${name}: ${value}` : value);

  return apps.flatMap((app): Question<T>[] => {
    const access = (answers: T, value: Access): T => ({ ...answers, access: { ...answers.access, [app.askedAs]: value } });

    return [
      {
        id: `login:${app.askedAs}`,
        reading: readingPlanLine,
        async ask(answers) {
          if (!app.asked()) return { auto: { answers, line: null } };

          const name = plain(app.name(answers));
          const others = await app.others();

          if (others !== null) {
            const { address, caller } = others;
            const reach = `no public address; they call it at ${plain(address)}`;

            return {
              choose: {
                title: `Who can open ${name}?`,
                options: [
                  { key: "public", label: "Anyone with the URL", answer: () => ({ answers: access(answers, "public"), line: <AnswerLine label="Access" value={loginValue(name, "anyone with the URL")} /> }) },
                  { key: "login", label: "People who sign in", detail: "with their Microsoft work account", answer: () => ({ answers: access(answers, "tenant"), line: null }) },
                  {
                    key: "internal",
                    label: "Only my other apps",
                    detail: caller === null ? reach : `${reach} · suggested: ${plain(caller)} can call it from its server`,
                    answer: () => ({ answers: access(answers, "internal"), line: <AnswerLine label="Access" value={loginValue(name, "only my other apps")} /> }),
                  },
                ],
                start: caller === null ? "public" : "internal",
              },
            } satisfies Prompt<T>;
          }

          return {
            choose: {
              title: `Add a login (Easy Auth) to ${name}?`,
              options: [
                { key: "no", label: "No", detail: "anyone with the URL can open it", answer: () => ({ answers: access(answers, "public"), line: <AnswerLine label="Login (Easy Auth)" value={loginValue(name, "no")} /> }) },
                { key: "yes", label: "Yes", detail: "visitors sign in with their Microsoft work account", answer: () => ({ answers: access(answers, "tenant"), line: null }) },
              ],
              start: "no",
            },
          } satisfies Prompt<T>;
        },
      },
      {
        id: `login-registration:${app.askedAs}`,
        reading: "Reading what your login may do in Entra…",
        async ask(answers) {
          const { [app.askedAs]: _given, ...others } = answers.registrations ?? {};
          const without: T = { ...answers, registrations: others };
          const answered = answers.access?.[app.askedAs];
          const asked = !app.asked() || answered === undefined || !needsLogin(answered) ? null : await refused(answers);

          if (asked === null) return { auto: { answers: without, line: null } };

          // Another App's answer to start from: the Apps that sign in alike share one registration.
          const earlier = Object.values(others)[0]?.clientId;
          const prompt = clientIdPrompt<T>(asked.graph, asked.tenant, (given) => ({ ...without, registrations: { ...others, [app.askedAs]: given } }), `${plain(asked.tenant.name)} doesn't let your login create app registrations · ask your platform team for one`);

          return { name: earlier === undefined ? prompt : { ...prompt, initial: earlier } };
        },
      },
      {
        id: `login-who:${app.askedAs}`,
        reading: "Reading your tenant…",
        async ask(answers) {
          const answered = answers.access?.[app.askedAs];

          // Not after a first answer with no login.
          if (!app.asked() || (answered !== undefined && !needsLogin(answered))) return { auto: { answers, line: null } };

          const name = plain(app.name(answers));
          const { anyone, who, peopleStart } = tenantWords(await tenant(answers));

          return {
            choose: {
              title: `Who can visit ${name}?`,
              options: [
                {
                  key: "tenant",
                  label: anyone,
                  detail: who,
                  answer: () => ({ answers: access(answers, "tenant"), line: <AnswerLine label="Login (Easy Auth)" value={loginValue(name, anyone)} /> }),
                },
                {
                  key: "people",
                  label: "Only people I add",
                  detail: peopleStart,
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

/** The words of a question on sign-in: who anyone is, who that lets in, and who a list of people starts with. */
type TenantWords = { anyone: string; who: string; peopleStart: string };

/** What a question on sign-in calls the tenant, and who can sign in there; where nobody is signed in (null), the one a copy is deployed in. */
export function tenantWords(tenant: Tenant | null): TenantWords {
  if (tenant === null) return { anyone: "Anyone in the tenant", who: "everyone who can sign in to the tenant a copy is deployed in", peopleStart: "whoever deploys a copy first; others with azine access add" };

  return { anyone: `Anyone in ${plain(tenant.name)}`, who: `everyone who can sign in to ${plain(tenant.domain ?? tenant.id)}`, peopleStart: "you first; add others with azine access add" };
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

/** The login rows of a Plan's Apps: when Entra is read is the engine's rule (`planLogins`). */
export async function loginRows(
  invocation: Invocation,
  arm: ArmClient,
  login: Login,
  project: { projectId: string; naming: RegistrationNaming; brought: string | undefined; replaced?: string | undefined; flagged?: boolean | undefined; made?: string | undefined; preview?: boolean | undefined; signIn?: SignIn | undefined; wildcardLine?: boolean | undefined },
  apps: AppAccess[],
): Promise<RegistrationItem[]> {
  const graph = graphOf(invocation, login);
  const read = await planLogins(arm, graph, { ...project, tenantId: await tenantIdOf(invocation, login) }, apps.map(({ target, ...app }) => ({ ...app, target: targetNamed(target) })));

  return read.registrations;
}

/** The tenant a Plan's login rows name, for the end of the deploy's `login:` line. */
export function tenantOf(plan: Plan): Tenant | null {
  return plan.registrations?.[0]?.tenant ?? null;
}

/** Whether the Plan makes or deletes a registration, or approves one for the tenant, which a person confirms (the login's `+` row, a `people` App's own `-` row, `+ Sign-in approval`). */
export function makesRegistration(plan: Plan): boolean {
  return (plan.registrations ?? []).some((row) => row.action === "create" || row.action === "delete" || row.approval?.action === "grant");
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

      const bare = broughtRow(row, given.clientId, given.registration);
      const [asBrought = bare] = await planApprovals(graph, [bare], () => true);

      brought ??= asBrought;
      made.push(asBrought);
    }
  }

  return { plan: { ...plan, registrations: made }, brought };
}

/** The line above the client ID's question: the tenant refuses the login. */
function refusedLine(tenant: Tenant) {
  return <Line mark="notice">{`${plain(tenant.name)} doesn't let your login create app registrations.`}</Line>;
}

/** The answer's line: the registration's name as Graph gives it, else the client ID given; `not read` where Graph refused the login. */
function registrationLine(given: GivenRegistration, wanted: RegistrationFor | undefined) {
  return <AnswerLine label="Registration" value={`${wanted === undefined ? "" : `${wanted.words}: `}${plain(given.registration?.displayName ?? given.clientId)}`} note={given.registration === null ? "not read" : "yours"} />;
}


/** The registrations given by their client IDs and found fit to use, each with what Graph says of it. */
export type KnownRegistrations = Map<string, NonNullable<GivenRegistration["registration"]>>;

/** What a registration asked for by its client ID is for: the words the question names it by, whether its list limits who may sign in, and the client IDs it may not be, each with why. */
export type RegistrationFor = { words: string; limited: boolean; taken: ReadonlyMap<string, string> };

/** At a terminal: the tenant refused, then `? Client ID of an existing registration` (`clientIdPrompt`). `leave`: what esc rejects with; without it there is nothing to go back to, and the keys don't offer esc. */
async function askGiven(invocation: Invocation, graph: GraphClient, tenant: Tenant, wanted: RegistrationFor | undefined, cancelled: Cancelled, leave?: WentBack): Promise<GivenRegistration> {
  printLines(invocation.io, refusedLine(tenant));

  const prompt = clientIdPrompt<{ given?: GivenRegistration }>(graph, tenant, (given) => ({ given }), "ask your platform team for one", wanted);
  const { given } = await askQuestions<{ given?: GivenRegistration }>(invocation.io, {}, [{ id: "client-id", reading: "", ask: () => Promise.resolve({ name: prompt }) }], cancelled, undefined, leave);

  if (given === undefined) throw new AzineError("INTERNAL_ERROR", "The client ID was answered without its registration");

  return given;
}

/** The client ID of a registration for an App's login, asked after the Plan; null at esc, which goes back to the Plan's question. */
function askClientId(invocation: Invocation, graph: GraphClient, tenant: Tenant): Promise<GivenRegistration | null> {
  return askGiven(invocation, graph, tenant, undefined, nothingCreated(), new WentBack()).catch((error: Error) => {
    if (error instanceof WentBack) return null;

    throw error;
  });
}

/** The client ID of a registration for the Previews that Entra refused to make once the Plan was confirmed: there is nothing to go back to, only ctrl+c leaves. */
export function askPreviewsClientId(invocation: Invocation, graph: GraphClient, tenant: Tenant, wanted: RegistrationFor): Promise<GivenRegistration> {
  return askGiven(invocation, graph, tenant, wanted, new Cancelled("Aborted.", "Nothing was changed."));
}

/**
 * `? Client ID of an existing registration`, checked against Entra
 * as it is typed: a GUID, a registration there, one the login owns; one
 * Graph refuses the login the read of is taken as typed, its
 * redirect URI left to its owner. `subtitle` says why
 * it is asked where the tenant's refusal wasn't said before it; `wanted`,
 * for the Previews, which of their registrations it is: one limited to
 * people must be readable, as nothing else shows that it lets in only them.
 * `known`: those found fit before, which aren't read again.
 */
export function clientIdPrompt<T>(graph: GraphClient, tenant: Tenant, settle: (given: GivenRegistration) => T, subtitle = "ask your platform team for one", wanted?: RegistrationFor, known: KnownRegistrations = new Map()): NamePrompt<T> {
  return {
    title: "Client ID of an existing registration",
    subtitle: wanted === undefined ? subtitle : `for ${wanted.words} · ${subtitle}`,
    enter: "continue",
    keepMessageLine: true,
    async check(typed) {
      const clientId = typed.trim();

      if (!isGuid(clientId)) return { ok: false, message: "a client ID looks like 00000000-0000-0000-0000-000000000000" };

      const taken = wanted?.taken.get(clientId.toLowerCase());

      if (taken !== undefined) return { ok: false, message: taken };

      const before = known.get(clientId);

      if (before !== undefined) return { ok: true, message: plain(before.displayName ?? clientId) };

      // Graph refuses the login the read (a service principal with no Graph permission): the client ID is taken as typed, and its redirect URI is left to its owner (notice `redirect-uri-needed`).
      const registration = await findRegistration(graph, clientId).catch((error: Error) => {
        if (isRequestDenied(error)) return "unread" as const;

        throw error;
      });

      if (registration === "unread" && wanted?.limited === true) return { ok: false, message: "your login can't read it, so azine can't make sure that it lets in only the people you add" };

      if (registration === "unread") {
        return { ok: true, message: "your login can't read it: its owner adds the redirect URI" };
      }

      if (registration === null) return { ok: false, message: `no app registration in ${plain(tenant.name)} has this client ID` };

      // Owned with its enterprise app before it is used; not yet: the prompt stays open for another client ID or esc.
      if ((await broughtOwnership(graph, registration.appId)).length > 0) return { ok: false, message: "you don't own this registration yet" };

      known.set(clientId, registration);

      return { ok: true, message: plain(registration.displayName ?? clientId) };
    },
    answer: (typed) => {
      const clientId = typed.trim();
      const given = { clientId, registration: known.get(clientId) ?? null };

      return { answers: settle(given), line: registrationLine(given, wanted) };
    },
  };
}

/** What a `people` App's list holds, as its login line says it: a count, or for a list the deploy just made, the person deploying or nobody. */
type Assigned = number | "you" | "nobody yet";

/**
 * What an App's login is, as `status` and the end of a deploy name it:
 * `Anyone in <tenant>`, or `only people you add (<n>)`, `(you)`
 * on the list azine just made with the person deploying on it, `(nobody
 * yet)` on an empty one; null for an App without a login. `assigned` undefined: the
 * list isn't known.
 */
function loginWords(access: Access | undefined, tenant: Tenant | null, assigned?: Assigned): string | null {
  if (!needsLogin(access)) return null;

  if (access === "tenant") return `Anyone in ${plain(tenant?.name ?? "your tenant")}`;

  return assigned === undefined ? "only people you add" : `only people you add (${assigned === 0 ? "nobody yet" : String(assigned)})`;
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
