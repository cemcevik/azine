import { useEffect, useState } from "react";

import { AzineError } from "@azine/engine";
import { Box, Text, useInput } from "ink";

import { findCommand } from "../command.ts";
import { hyperlink, showsLinks } from "../tui/links.ts";
import { answerLabelWidth, confirmOrBack } from "../tui/questions.tsx";
import { ask, Cancelled, ChoiceRows, Dim, Hints, Line, Pick, printLines, Styled, Type, useCancel, useHighlight, Waiting } from "../tui/look.tsx";
import { azSource } from "./az.ts";
import { azdSource } from "./azd.ts";
import { checkLogins, isTool, keep, listLogins, signIn, signOut, toolCommands, useLogin } from "./logins.ts";
import { managedIdentitySource, onAzureCompute } from "./managed-identity.ts";
import { savedLogins } from "./saved.ts";
import { servicePrincipalSource } from "./service-principal.ts";
import { browserAvailable, browserWaitMs, deviceCodeWaitMs, openBrowser, signInWithBrowser, signInWithDeviceCode } from "./user.ts";

import type { Invocation } from "../cli.ts";
import type { Choice, Finish } from "../tui/look.tsx";
import type { CheckedLogin, Listed, Login } from "./logins.ts";
import type { CredentialSource } from "./service-principal.ts";
import type { DeviceCode, SignedInUser } from "./user.ts";
import type { ReactNode } from "react";

/** How a login signed in, as its line names it: the command a person ran, or what the login is. */
const signInMethods: Record<Login["source"], string> = {
  "service-principal": "service principal",
  az: "az login",
  azd: "azd auth login",
  browser: "azine login",
  "managed-identity": "managed identity",
  "github-actions": "GitHub Actions OIDC",
};

/**
 * `✓ Signed in  <account> · <method>`, with `· not you? azine login` for a
 * reused az or azd; short enough that a service principal's client ID
 * fits 80 columns.
 */
export function signedInLine(login: Login, note?: string): ReactNode {
  const shown = note ?? (login.source === "az" || login.source === "azd" ? "not you? azine login" : undefined);
  // A managed identity without a client ID is the machine's own.
  const account = login.source === "managed-identity" && login.account === "managed identity" ? "this Azure machine" : login.account;

  return (
    <Line mark="ok">
      <Dim>{"Signed in".padEnd(answerLabelWidth)}</Dim>
      {account}
      <Dim>{` · ${signInMethods[login.source]}`}</Dim>
      {shown === undefined ? "" : <Dim>{` · ${shown}`}</Dim>}
    </Line>
  );
}

/** az and azd signed in as different people: which one azine reuses, asked once on this machine. */
export async function askAzOrAzd(invocation: Invocation, azd: Login, az: Login): Promise<"az" | "azd" | "another"> {
  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line mark="notice">Two Azure logins on this machine.</Line>
      <Line> </Line>
    </Box>,
  );

  const choices: Choice<"az" | "azd" | "another">[] = [
    { value: "azd", label: azd.account, detail: "via azd", note: "used first (azd comes before az)" },
    { value: "az", label: az.account, detail: "via az" },
    { value: "another", label: "Another account…", detail: "sign in with the browser" },
  ];

  const choice = await ask<"az" | "azd" | "another">(invocation.io, (finish) => <Pick title="Which one should azine use?" choices={choices} finish={finish} />);

  if (choice !== "another") printLines(invocation.io, <Line>{<Dim>remembered for this machine · change with azine login</Dim>}</Line>);

  return choice;
}

/**
 * Whether a sign-in becomes the login in use on this machine: yes, except
 * a login picked for one Project, which the Project remembers once it deploys.
 */
export type SignInFor = { becomesInUse: boolean };

const machineWide: SignInFor = { becomesInUse: true };

/** Saves a person's sign-in as one of azine's logins, makes it the one in use (unless it is for a Project), and shows it. */
async function settle(invocation: Invocation, user: SignedInUser, via: string, signInFor: SignInFor): Promise<Login> {
  await keep(invocation, { ...user.login, toSave: { login: user.saved } });

  if (signInFor.becomesInUse) await useLogin(invocation, user.login);

  if (invocation.interactive) printLines(invocation.io, signedInLine({ ...user.login, source: "browser" }, `${via} · saved on this machine`));

  return user.login;
}

/** How a waiting screen ends: signed in, switched to a code, failed, or left with ctrl+c. */
type WaitFinish<T> = Finish<T> & { fail: (error: Error) => void };

/**
 * Starts a sign-in when the screen shows, with the seconds it has waited;
 * leaving the screen (done, ctrl+c, a switch) stops the sign-in with it.
 */
function useSignIn<T>(start: (signal: AbortSignal) => Promise<T>, finish: WaitFinish<T>) {
  const [seconds, setSeconds] = useState(0);
  const [stop] = useState(() => new AbortController());

  useCancel(finish.cancel);

  useEffect(() => {
    const timer = setInterval(() => setSeconds((current) => current + 1), 1_000);

    start(stop.signal).then(finish.done, finish.fail);

    return () => {
      clearInterval(timer);
      stop.abort();
    };
  }, []);

  return { seconds, stop };
}

/**
 * The sign-in link after `lead`, as one line that wraps at the terminal's
 * full width, not under itself as a Line's text does: copied, its pieces
 * join back into the link with no spaces between them.
 */
function LinkLine({ lead, url }: { lead: string; url: string | null }) {
  return (
    <Text>
      {"    "}
      <Dim>{lead}</Dim>
      <Styled hue="cyan">{url}</Styled>
    </Text>
  );
}

/**
 * The browser sign-in at a terminal: the browser opens only once the
 * person presses Enter, so they know to look for it; the link is shown
 * alongside, and is the way in where no browser can open. Enter while
 * waiting opens it again, for a page closed by mistake; where the terminal
 * shows links, the link is one however it wraps, so a click opens all of it.
 */
function BrowserWait({ invocation, finish }: { invocation: Invocation; finish: WaitFinish<SignedInUser | "device-code"> }) {
  const { env } = invocation.io;
  const [url, setUrl] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const { seconds, stop } = useSignIn((signal) => signInWithBrowser(invocation.cloud, invocation.io, setUrl, signal), finish);
  const canOpen = browserAvailable(env);
  const shownUrl = url !== null && showsLinks(invocation.io) ? hyperlink(url, url) : url;

  useInput((input, key) => {
    if (key.return && url !== null && canOpen) {
      openBrowser(url, env);
      setOpened(true);

      return;
    }

    if (input.toLowerCase() !== "d") return;

    stop.abort();
    finish.done("device-code");
  });

  if (url === null) return <Waiting>Getting the sign-in page ready…</Waiting>;

  const host = new URL(url).host;

  if (canOpen && !opened) {
    return (
      <Box flexDirection="column">
        <Line mark="ask">
          <Styled bold>Sign in with your browser</Styled>
        </Line>
        <Line>
          {"Press Enter to open "}
          <Styled bold>{host}</Styled>
          {" in your browser"}
        </Line>
        <LinkLine lead="or open this link yourself: " url={shownUrl} />
        <Hints>⏎ open the browser · d use a code on another device instead · ctrl+c cancel</Hints>
      </Box>
    );
  }

  return (
    <Box flexDirection="column">
      {canOpen ? (
        <Line mark="ok">
          {"Opened "}
          <Styled bold>{host}</Styled>
          {" in your browser: finish signing in there"}
        </Line>
      ) : null}
      <Waiting>
        {"Waiting for you to finish in the browser… "}
        <Dim>{`${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`}</Dim>
      </Waiting>
      <LinkLine lead={canOpen ? "Didn't open? Open this link: " : "Open this link in a browser: "} url={shownUrl} />
      <Hints>{`${canOpen ? "⏎ open the browser again · " : ""}d use a code on another device instead · ctrl+c cancel`}</Hints>
    </Box>
  );
}

function DeviceCodeWait({ invocation, finish }: { invocation: Invocation; finish: WaitFinish<SignedInUser> }) {
  const [code, setCode] = useState<DeviceCode | null>(null);
  const { seconds } = useSignIn((signal) => signInWithDeviceCode(invocation.cloud, invocation.io, setCode, signal), finish);

  if (code === null) return <Waiting>Asking Microsoft Entra for a code…</Waiting>;

  const left = Math.max(0, code.expiresInSeconds - seconds);

  return (
    <Box flexDirection="column">
      <Line mark="step">
        {"On any device, open "}
        <Styled hue="cyan">{code.verificationUri}</Styled>
        {" and enter"}
      </Line>
      <Line> </Line>
      <Line>
        {"    "}
        <Styled bold>{` ${code.userCode} `}</Styled>
      </Line>
      <Line> </Line>
      <Waiting>
        {"Waiting for approval… "}
        <Dim>{`code expires in ${Math.floor(left / 60)}m ${String(left % 60).padStart(2, "0")}s`}</Dim>
      </Waiting>
    </Box>
  );
}

/** Runs a waiting screen whose sign-in can also fail. */
function waitFor<T>(invocation: Invocation, Screen: (props: { invocation: Invocation; finish: WaitFinish<T> }) => ReactNode): Promise<T> {
  let failure: Error | null = null;

  return ask<T>(invocation.io, (finish) => (
    <Screen
      invocation={invocation}
      finish={{
        ...finish,
        fail: (error) => {
          failure = error;
          finish.cancel();
        },
      }}
    />
  )).catch((error: Error) => Promise.reject(failure ?? error));
}

/**
 * azine's own sign-in of a person, on a terminal: why it is needed (when
 * there is a reason), then the browser sign-in, which opens nothing until
 * the person presses Enter. Without a browser here (SSH, no display) it
 * goes straight to a device code.
 */
export async function askToSignIn(invocation: Invocation, reason: { title: string; why: string; aside?: string } | null, signInFor = machineWide): Promise<Login> {
  const { io } = invocation;

  if (reason !== null) {
    printLines(
      io,
      <Box flexDirection="column">
        <Line mark="notice">
          {reason.title}
          <Dim>{reason.why}</Dim>
        </Line>
        {reason.aside === undefined ? null : (
          <Line>
            <Dim>{reason.aside}</Dim>
          </Line>
        )}
        <Line> </Line>
      </Box>,
    );
  }

  if (!browserAvailable(io.env)) {
    printLines(io, <Line mark="notice">{<Dim>This session can't open a browser (SSH, no display): sign in with a code instead.</Dim>}</Line>);

    return signInHere(invocation, "device-code", signInFor);
  }

  return signInHere(invocation, "browser", signInFor);
}

/** The browser wait, which d switches to a code, or the code wait; the sign-in is saved and, unless it is for a Project, made the one in use. */
async function signInHere(invocation: Invocation, how: "browser" | "device-code", signInFor: SignInFor): Promise<Login> {
  if (how === "browser") {
    const user = await waitFor(invocation, BrowserWait);

    if (user !== "device-code") return settle(invocation, user, "browser", signInFor);
  }

  return settle(invocation, await waitFor(invocation, DeviceCodeWait), "device code", signInFor);
}

/**
 * An explicit `azine login` with no terminal (an agent's): the browser
 * opens anyway, or a device code where none can, with the link and a line
 * for the agent on stderr, waiting 5 minutes (15 for a device code).
 */
export async function signInForAgent(invocation: Invocation): Promise<Login> {
  const { io, cloud, values } = invocation;
  const useCode = values["device-code"] === true || !browserAvailable(io.env);

  const user = useCode
    ? await signInWithDeviceCode(cloud, io, (code) => {
        io.stderr(`To sign in, open ${code.verificationUri} and enter ${code.userCode} (expires in ${Math.round(code.expiresInSeconds / 60)} minutes).\n`);
        io.stderr(`Agent: ask your user to enter the code above on any device; azine waits up to ${deviceCodeWaitMs / 60_000} minutes.\n`);
      })
    : await signInWithBrowser(cloud, io, (url) => {
        openBrowser(url, io.env);
        io.stderr(`Sign in in the browser that opened, or at:\n${url}\n`);
        io.stderr(`Agent: ask your user to finish signing in in their browser; azine waits up to ${browserWaitMs / 60_000} minutes.\n`);
      });

  return settle(invocation, user, useCode ? "device code" : "browser", machineWide);
}

/** A remembered login is gone: the person picks another, or signs in another way. */
export async function pickAnother(invocation: Invocation, message: string, listed: Listed[], becomesInUse: boolean): Promise<Login> {
  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line mark="failed">{message}</Line>
      <Line> </Line>
    </Box>,
  );

  return pickFrom(invocation, "Which login should azine use?", listed, { becomesInUse });
}

/** A picker over usable logins plus "+ sign in another way"; the pick is returned, not yet remembered. */
export async function pickFrom(invocation: Invocation, title: string, listed: Listed[], signInFor: SignInFor): Promise<Login> {
  const usable = listed.flatMap((entry) => (entry.login === null ? [] : [{ entry, login: entry.login }]));

  const choices: Choice<Login | null>[] = [
    ...usable.map(({ entry, login }) => ({ value: login, label: entry.account, detail: entry.detail })),
    { value: null, label: "sign in another way", detail: "browser, code, service principal", bullet: "add" },
  ];

  const picked = await ask<Login | null>(invocation.io, (finish) => <Pick title={title} choices={choices} finish={finish} />);

  return picked ?? signInPicker(invocation, signInFor);
}

type ListAction = { use: Listed } | { replace: Listed } | "another" | "leave";

function LoginList({ invocation, rows: initial, finish }: { invocation: Invocation; rows: CheckedLogin[]; finish: WaitFinish<ListAction> }) {
  const [rows, setRows] = useState(initial);
  const [message, setMessage] = useState<ReactNode>(null);
  const count = rows.length + 1;
  const [at] = useHighlight(count);
  const row = rows[at];

  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === "c")) {
      finish.done("leave");

      return;
    }

    if (key.return) {
      if (row === undefined) finish.done("another");
      else if (row.deleted) setMessage(<Line mark="notice">{`${row.account} was deleted in Entra: x to remove it here`}</Line>);
      else if (row.expired || row.login === null) setMessage(<Line mark="notice">{`${row.account} can't sign in: ${row.source === "service-principal" ? "e to give it a new credential, or x to remove it" : "x to remove it, then sign in again with + sign in another way"}`}</Line>);
      else finish.done({ use: row });

      return;
    }

    // A deleted app registration has no credential to replace: only x is offered.
    if (input === "e" && row?.source === "service-principal" && !row.deleted) {
      finish.done({ replace: row });

      return;
    }

    if (input === "x" && row !== undefined && row.source !== "managed-identity") {
      void signOut(invocation, row, row.inUse).then(() => {
        setRows((current) => current.filter((entry) => entry.id !== row.id));

        const tool = isTool(row.source) ? row.source : null;

        setMessage(
          <Line mark="ok">
            {tool === null ? `Signed out of ${row.account} ` : `azine no longer reuses ${tool}'s sign-in `}
            <Dim>{tool !== null ? `· ${tool} itself stays signed in (${toolCommands[tool].logout} signs it out)` : row.source === "service-principal" ? "· removed here; its app stays in Entra" : "· removed from this machine"}</Dim>
          </Line>,
        );
      }, finish.fail);
    }
  });

  const choices: Choice<string>[] = [
    ...rows.map((entry): Choice<string> => {
      const note = entry.inUse ? "in use" : entry.expired ? (entry.problem ?? "expired") : entry.note;

      return {
        value: entry.id,
        label: entry.account,
        detail: entry.detail,
        note,
        bullet: entry.inUse ? "in-use" : entry.expired ? "expired" : undefined,
        noteHue: entry.inUse ? "green" : entry.expired ? "red" : undefined,
      };
    }),
    { value: "", label: "sign in another way", detail: "browser, code, service principal", bullet: "add" },
  ];

  const signOutHint = row === undefined || row.source === "managed-identity" ? "" : " · x sign out";
  const replaceHint = row?.source === "service-principal" && !row.deleted ? " · e new secret or certificate" : "";

  return (
    <Box flexDirection="column">
      <Line mark="ask">
        <Styled bold>Logins on this machine</Styled>
      </Line>
      <ChoiceRows choices={choices} at={at} />
      <Hints>{`↑↓ move · ⏎ use${replaceHint}${signOutHint} · ctrl+c leave`}</Hints>
      {message === null ? null : (
        <Box flexDirection="column">
          <Line> </Line>
          {message}
        </Box>
      )}
    </Box>
  );
}

/**
 * `azine login` on a terminal: the logins azine already has, `●` in use,
 * with "+ sign in another way" at the foot; with none, the sign-in picker
 * straight away. The login picked becomes the one in use.
 */
export async function loginScreens(invocation: Invocation): Promise<void> {
  const listed = await listLogins(invocation);

  if (listed.length === 0) {
    await signInPicker(invocation);

    return;
  }

  const rows = await checkLogins(invocation, listed);
  const action = await waitFor<ListAction>(invocation, ({ finish }) => <LoginList invocation={invocation} rows={rows} finish={finish} />);

  if (action === "leave") return;

  if (action === "another") {
    await signInPicker(invocation);

    return;
  }

  if ("replace" in action) {
    await replaceCredential(invocation, action.replace);

    return;
  }

  const { use } = action;

  await useLogin(invocation, use);
  printLines(
    invocation.io,
    <Line mark="ok">
      {"Using "}
      <Styled bold>{use.account}</Styled>
      <Dim>{` (${use.source}) on this machine, except Projects that remember their own login`}</Dim>
    </Line>,
  );
}

type Way = "az" | "azd" | "service-principal" | "managed-identity" | "browser";

/** What an installed az or azd holds: who it is signed in as, or null when signed out. */
async function toolState(invocation: Invocation, tool: "az" | "azd"): Promise<Login | null | "absent"> {
  if (findCommand(tool, invocation.io.env) === null) return "absent";

  const source = tool === "az" ? azSource(invocation.io) : azdSource(invocation.cloud, invocation.io);

  return source.find().catch(() => null);
}

/**
 * The sign-in picker: az and azd only when installed, with whether they
 * are signed in; a service principal; a managed identity only on Azure
 * compute; the browser. azine never runs another tool's login.
 */
async function signInPicker(invocation: Invocation, signInFor = machineWide): Promise<Login> {
  for (;;) {
    const login = await pickedSignIn(invocation, signInFor);

    if (login !== null) return login;
  }
}

/** One asking of the sign-in picker; null for az or azd picked while signed out, said on the screen, to be asked again with what they hold then. */
async function pickedSignIn(invocation: Invocation, signInFor: SignInFor): Promise<Login | null> {
  const { io } = invocation;
  const [az, azd, azure] = await Promise.all([toolState(invocation, "az"), toolState(invocation, "azd"), onAzureCompute(io)]);

  const tool = (name: "az" | "azd", state: Login | null | "absent"): Choice<Way>[] =>
    state === "absent" ? [] : [{ value: name, label: name, detail: state === null ? "signed out" : `signed in as ${state.account}` }];

  const choices: Choice<Way>[] = [
    ...tool("az", az),
    ...tool("azd", azd),
    { value: "service-principal", label: "service principal", detail: "tenant, client ID and a certificate, secret or token file" },
    ...(azure ? [{ value: "managed-identity" as const, label: "managed identity", detail: "this Azure machine's identity" }] : []),
    { value: "browser", label: "browser", detail: "azine's own sign-in · or a code on another device" },
  ];

  const way = await ask<Way>(io, (finish) => <Pick title="How should azine sign in?" choices={choices} finish={finish} />);

  if (way === "az" || way === "azd") {
    const state = way === "az" ? az : azd;

    if (state === null || state === "absent") {
      printLines(io, <Line mark="failed">{`${way} is not signed in: run ${toolCommands[way].login} in another terminal, then pick it again`}</Line>);

      return null;
    }

    if (signInFor.becomesInUse) await useLogin(invocation, state);

    printLines(io, signedInLine(state, signInFor.becomesInUse ? "in use on this machine" : "for this Project"));

    return state;
  }

  if (way === "browser") return askToSignIn(invocation, null, signInFor);

  const login = way === "service-principal" ? await servicePrincipalForm(invocation) : await managedIdentityForm(invocation);

  if (signInFor.becomesInUse) await useLogin(invocation, login);

  const kept = login.source === "service-principal" ? "saved on this machine" : "nothing saved: Azure hands out its tokens";

  printLines(io, signedInLine(login, signInFor.becomesInUse ? `${kept} · in use` : kept));

  return login;
}

function question(invocation: Invocation, label: string, options: { secret?: boolean; hint?: string; initial?: string } = {}): Promise<string> {
  return ask<string>(invocation.io, (finish) => <Type label={label} finish={finish} {...options} />);
}

/** What the answers typed into a sign-in can get wrong: a file that can't be used, or an ID or credential that is turned down. Anything else ends the command. */
const turnedDown = new Set(["INVALID_ARGUMENTS", "AUTH_FAILED", "AUTH_REQUIRED"]);

/** Says why a sign-in with what was typed failed, so it is asked again; what no other answer puts right is thrown. */
function sayTurnedDown(invocation: Invocation, cause: unknown): void {
  if (!(cause instanceof AzineError) || !turnedDown.has(cause.code)) throw cause;

  printLines(invocation.io, <Line mark="failed">{cause.message}</Line>);
}

/**
 * A service principal's credential: a certificate (recommended), a secret
 * typed here, a file holding the secret as it was handed over, or a
 * federated token file. Only a typed secret is kept by azine; of a file,
 * only its path.
 */
async function credentialQuestion(invocation: Invocation): Promise<CredentialSource> {
  const kind = await ask<"certificate" | "secret" | "secret-file" | "federated-token">(invocation.io, (finish) => (
    <Pick
      title="Credential"
      finish={finish}
      choices={[
        { value: "certificate", label: "certificate", detail: "a PEM file with the private key", note: "recommended", noteHue: "green" },
        { value: "secret", label: "secret", detail: "typed here, kept in an owner-only file" },
        { value: "secret-file", label: "secret file", detail: "a file holding the secret; azine keeps its path" },
        { value: "federated-token", label: "federated token file", detail: "GitHub OIDC, workload identity" },
      ]}
    />
  ));

  if (kind === "secret") return { kind: "secret", from: "given", value: await question(invocation, "Client secret", { secret: true, hint: "never shown; paste it and press ⏎" }) };

  if (kind === "secret-file") return { kind: "secret", from: "file", path: await question(invocation, "Secret file"), flag: "the secret file" };

  if (kind === "certificate") return { kind: "certificate", path: await question(invocation, "Certificate file"), flag: "the certificate file" };

  return { kind: "federated-token", path: await question(invocation, "Token file"), flag: "the token file" };
}

/** Signs a service principal in with its credential, checked with Entra before it is saved. */
function checkServicePrincipal(invocation: Invocation, principal: { tenant: string; clientId: string; credential: CredentialSource }): Promise<Login> {
  printLines(invocation.io, <Line mark="step">Checking with Microsoft Entra…</Line>);

  return signIn(invocation, servicePrincipalSource(invocation, principal));
}

/** Tenant, client ID, then the credential; turned down, they are asked again, the IDs filled in. */
async function servicePrincipalForm(invocation: Invocation): Promise<Login> {
  let typed = { tenant: "", clientId: "" };

  for (;;) {
    const tenant = await question(invocation, "Tenant ID", { initial: typed.tenant });
    const clientId = await question(invocation, "Client ID", { initial: typed.clientId });

    typed = { tenant, clientId };

    try {
      return await checkServicePrincipal(invocation, { ...typed, credential: await credentialQuestion(invocation) });
    } catch (cause) {
      sayTurnedDown(invocation, cause);
    }
  }
}

/** A saved service principal's new credential, asked again until Entra takes one. */
async function newCredential(invocation: Invocation, principal: { tenant: string; clientId: string }): Promise<Login> {
  for (;;) {
    try {
      return await checkServicePrincipal(invocation, { ...principal, credential: await credentialQuestion(invocation) });
    } catch (cause) {
      sayTurnedDown(invocation, cause);
    }
  }
}

/**
 * `e` in the login list: a saved service principal gets a new credential
 * (its secret rotated, a new certificate), checked with Entra and saved in
 * place of the old one. Whatever used the login uses it again.
 */
async function replaceCredential(invocation: Invocation, entry: Listed): Promise<void> {
  const saved = (await savedLogins(invocation.io.configFolder)).find((login) => login.id === entry.id);

  if (saved?.kind !== "service-principal") throw new AzineError("INTERNAL_ERROR", `${entry.account} is not one of azine's saved service principals`);

  printLines(invocation.io, <Line mark="step">{`New credential for ${saved.clientId}`}</Line>);

  const login = await newCredential(invocation, { tenant: saved.tenant, clientId: saved.clientId });

  printLines(
    invocation.io,
    <Line mark="ok">
      {`${login.account} works again `}
      <Dim>· its new credential is saved on this machine</Dim>
    </Line>,
  );
}

/** System-assigned, or a user-assigned identity's client ID. */
async function managedIdentityForm(invocation: Invocation): Promise<Login> {
  const which = await ask<"system" | "user">(invocation.io, (finish) => (
    <Pick
      title="Which identity?"
      finish={finish}
      choices={[
        { value: "system", label: "system-assigned", detail: "this machine's own identity" },
        { value: "user", label: "user-assigned", detail: "by its client ID" },
      ]}
    />
  ));

  if (which === "system") return signIn(invocation, managedIdentitySource(invocation.cloud, undefined, invocation.io));

  let typed = "";

  // An identity this machine doesn't have is asked for again.
  for (;;) {
    typed = await question(invocation, "Client ID", { initial: typed });

    try {
      return await signIn(invocation, managedIdentitySource(invocation.cloud, typed, invocation.io));
    } catch (cause) {
      sayTurnedDown(invocation, cause);
    }
  }
}

/** Why a Project's login can't go on: shown before the logins that can. */
export function explainTurnedDown(invocation: Invocation, why: string, others: boolean): void {
  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line mark="failed">{why}</Line>
      <Line>{<Dim>{others ? "Only the logins that can see it are offered." : "No other login on this machine can see it: sign in another way."}</Dim>}</Line>
      <Line> </Line>
    </Box>,
  );
}

/**
 * Whether to make `login`, another of az's sign-ins, az's default with
 * `command`: asked each time, since every tool that uses az follows it.
 * No and esc go back to the logins.
 */
export async function askToSwitchAz(invocation: Invocation, login: Login, command: string): Promise<boolean> {
  printLines(
    invocation.io,
    <Box flexDirection="column">
      <Line mark="notice">{`${login.account} isn't the sign-in az uses by default. azine can switch az to it:`}</Line>
      <Line>{<Dim>{command}</Dim>}</Line>
      <Line>{<Dim>Everything on this machine that uses az then runs as this sign-in.</Dim>}</Line>
    </Box>,
  );

  return confirmOrBack(invocation.io, `Switch az to ${login.account}?`, new Cancelled("Cancelled.", "az wasn't switched."));
}

/** `azine login --device-code` on a terminal: straight to a code on another device, without asking first. */
export async function signInWithCode(invocation: Invocation): Promise<Login> {
  return signInHere(invocation, "device-code", machineWide);
}
