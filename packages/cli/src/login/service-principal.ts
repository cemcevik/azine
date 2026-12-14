import { createHash, createPrivateKey, sign, X509Certificate } from "node:crypto";
import { resolve } from "node:path";

import { AzineError } from "@azine/engine";

import { savedSecretGoneHint } from "../commands/shared.ts";
import { stringValue } from "../flag-values.ts";
import { requestToken, tokenEndpoint } from "./entra.ts";
import { savedSecret } from "./saved.ts";
import { cachedCredential } from "./token.ts";

import type { HostClock, Invocation, Io } from "../cli.ts";
import type { Login, LoginSource } from "./logins.ts";
import type { SavedCredential, SavedServicePrincipal } from "./saved.ts";
import type { CloudProfile } from "@azine/engine";
import type { KeyObject } from "node:crypto";

/** Where the service principal's credential comes from, before anything is read. */
export type CredentialSource =
  | { kind: "secret"; from: "file"; path: string; flag: string }
  | { kind: "secret"; from: "stdin" }
  /** Typed into the picker. */
  | { kind: "secret"; from: "given"; value: string }
  /** AZURE_CLIENT_SECRET with --from-env: used, never kept. */
  | { kind: "secret"; from: "env"; value: string }
  /** A secret azine kept when this login was saved. */
  | { kind: "secret"; from: "saved"; id: string }
  | { kind: "certificate"; path: string; flag: string }
  | { kind: "federated-token"; path: string; flag: string };

/** A service principal as given: its tenant, client ID and credential. */
export type ServicePrincipal = { tenant: string; clientId: string; credential: CredentialSource };

/** How a token request proves it is the client: a secret, or an assertion made fresh for each request. */
type ClientProof = { secret: string } | { assertion: () => Promise<string> };

const hintFor = (command: string) => `check --tenant, --client-id and the credential, then run azine ${command} again`;

/** The id a service principal is saved and found again under: one entry per tenant and client ID. */
export function servicePrincipalId(tenant: string, clientId: string): string {
  return `service-principal:${tenant.toLowerCase()}:${clientId.toLowerCase()}`;
}

/**
 * The service principal `--tenant`, `--client-id` and exactly one
 * credential flag name, or the AZURE_* variables with `--from-env`. A
 * secret is only ever read from a file or stdin, never taken as a flag's value.
 */
export function servicePrincipalFromFlags(invocation: Invocation): ServicePrincipal {
  const { values, command } = invocation;
  const env = values["from-env"] === true ? invocation.io.env : {};
  const usage = `run azine ${command.name} --help for the service principal flags`;
  const tenant = stringValue(values, "tenant") ?? setting(env.AZURE_TENANT_ID);
  const clientId = stringValue(values, "client-id") ?? setting(env.AZURE_CLIENT_ID);
  const secretFlag = stringValue(values, "client-secret");

  if (secretFlag !== undefined && secretFlag !== "-") {
    // The value is never echoed: it may be the secret itself.
    throw new AzineError("INVALID_ARGUMENTS", "--client-secret takes only -, to read the secret from stdin; azine never takes a secret as a flag value", {
      hint: `pass the secret with --client-secret-file <file> or --client-secret - (stdin), then run azine ${command.name} again`,
    });
  }

  const given: CredentialSource[] = [
    ...fileFlag(invocation, "client-secret-file", (path, flag) => ({ kind: "secret", from: "file", path, flag })),
    ...(secretFlag === "-" ? [{ kind: "secret", from: "stdin" } as const] : []),
    ...fileFlag(invocation, "certificate", (path, flag) => ({ kind: "certificate", path, flag })),
    ...fileFlag(invocation, "federated-token-file", (path, flag) => ({ kind: "federated-token", path, flag })),
  ];

  if (given.length > 1) {
    throw new AzineError("INVALID_ARGUMENTS", "Give the service principal one credential: --certificate, --client-secret-file, --client-secret - or --federated-token-file", { hint: usage });
  }

  const credential = given[0] ?? fromEnv(invocation.io.cwd, env);
  // With --from-env, what's missing could come from either place, so both are named.
  const or = (flag: string, variable: string) => (values["from-env"] === true ? `${flag} or ${variable}` : flag);

  const missing = [
    tenant === undefined ? or("--tenant", "AZURE_TENANT_ID") : null,
    clientId === undefined ? or("--client-id", "AZURE_CLIENT_ID") : null,
    credential === undefined ? or("a credential flag", "AZURE_CLIENT_SECRET, AZURE_CLIENT_CERTIFICATE_PATH or AZURE_FEDERATED_TOKEN_FILE") : null,
  ].filter((name) => name !== null);

  if (tenant === undefined || clientId === undefined || credential === undefined) {
    throw new AzineError("INVALID_ARGUMENTS", `--service-principal needs ${missing.join(", ")}`, { hint: usage });
  }

  return { tenant, clientId, credential };
}

/** A saved service principal, its credential read again from where it was kept. */
export function servicePrincipalFromSaved(saved: SavedServicePrincipal): ServicePrincipal {
  const flag = "the saved login's";
  const { credential } = saved;

  const source: CredentialSource =
    credential.kind === "secret"
      ? { kind: "secret", from: "saved", id: saved.id }
      : credential.kind === "secret-file"
        ? { kind: "secret", from: "file", path: credential.path, flag: `${flag} secret file` }
        : credential.kind === "certificate"
          ? { kind: "certificate", path: credential.path, flag: `${flag} certificate` }
          : { kind: "federated-token", path: credential.path, flag: `${flag} federated token file` };

  return { tenant: saved.tenant, clientId: saved.clientId, credential: source };
}

/** What the login list says about a service principal's credential, with a certificate's expiry when it is near. */
export async function credentialDetail(credential: SavedCredential, clock: Pick<HostClock, "now" | "timeZone">): Promise<{ detail: string; note?: string }> {
  if (credential.kind === "federated-token") return { detail: "service principal · federated token" };

  if (credential.kind !== "certificate") return { detail: "service principal · secret" };

  const pem = await Bun.file(credential.path)
    .text()
    .catch(() => "");

  try {
    const expires = new Date(new X509Certificate(pem).validTo);
    const days = (expires.getTime() - clock.now()) / 86_400_000;
    const date = expires.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: clock.timeZone });

    if (days < 0) return { detail: "service principal · certificate", note: `certificate expired ${date}` };

    return days < 30 ? { detail: "service principal · certificate", note: `certificate expires ${date}` } : { detail: "service principal · certificate" };
  } catch {
    return { detail: "service principal · certificate", note: "certificate file unreadable" };
  }
}

/**
 * The login `principal` signs in as, checked with Entra by `find()` with
 * its first token. Its `toSave` keeps it as one of azine's logins: the
 * paths of its files, or a secret azine was given.
 */
export function servicePrincipalSource(invocation: Invocation, principal: ServicePrincipal): LoginSource {
  const { cloud, command, io } = invocation;
  const { tenant, clientId, credential } = principal;

  return {
    name: "service-principal",
    async find() {
      const proof = await readProof(invocation, credential, tokenEndpoint(cloud, tenant), clientId);
      const path = (file: string) => resolve(io.cwd, file);
      const login = { ...servicePrincipalLogin(io, cloud, principal, proof, hintFor(command.name)), handover: { tenant, clientId, credential: handedOver(credential, proof, path) } };
      const id = servicePrincipalId(tenant, clientId);
      const saved = { kind: "service-principal" as const, id, tenant, clientId, savedAt: new Date(io.clock.now()).toISOString() };

      if (credential.kind === "certificate") return { ...login, toSave: { login: { ...saved, credential: { kind: "certificate", path: path(credential.path) } } } };

      if (credential.kind === "federated-token") return { ...login, toSave: { login: { ...saved, credential: { kind: "federated-token", path: path(credential.path) } } } };

      if (credential.from === "file") return { ...login, toSave: { login: { ...saved, credential: { kind: "secret-file", path: path(credential.path) } } } };

      // A saved login is already saved as it is; a secret from the environment stays there.
      if (credential.from === "saved" || credential.from === "env" || !("secret" in proof)) return login;

      return { ...login, toSave: { login: { ...saved, credential: { kind: "secret" } }, secret: proof.secret } };
    },
  };
}

/**
 * The credential as a deploy's background driver gets it: a secret read
 * from stdin, typed or from the environment as the value itself (which
 * only ever travels over the driver's stdin pipe), anything else as where
 * the parent read it, so the driver reads it the same way.
 */
function handedOver(credential: CredentialSource, proof: ClientProof, path: (file: string) => string): HandedCredential {
  if (credential.kind === "secret") {
    if (credential.from === "file") return { ...credential, path: path(credential.path) };

    if (credential.from === "saved") return credential;

    return { kind: "secret", from: "given", value: "secret" in proof ? proof.secret : "" };
  }

  return { ...credential, path: path(credential.path) };
}

/** A credential as the parent hands it to the driver: never one to read from stdin or the environment again. */
export type HandedCredential = Exclude<CredentialSource, { from: "stdin" } | { from: "env" }>;

/** A service principal as handed to the driver. */
export type HandedServicePrincipal = { tenant: string; clientId: string; credential: HandedCredential };

function servicePrincipalLogin(host: Pick<Io, "fetch" | "clock">, cloud: CloudProfile, principal: ServicePrincipal, proof: ClientProof, hint: string): Login {
  const { tenant, clientId } = principal;

  const fetchToken = async (scope: string) =>
    requestToken(
      host,
      cloud,
      tenant,
      "secret" in proof
        ? { client_id: clientId, scope, client_secret: proof.secret }
        : {
            client_id: clientId,
            scope,
            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: await proof.assertion(),
          },
      hint,
    );

  return { id: servicePrincipalId(tenant, clientId), source: "service-principal", account: clientId, tenants: [tenant], credential: cachedCredential(host.clock, fetchToken) };
}

function setting(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}

function fileFlag(invocation: Invocation, name: string, make: (path: string, flag: string) => CredentialSource): CredentialSource[] {
  const path = stringValue(invocation.values, name);

  return path === undefined ? [] : [make(path, `--${name}`)];
}

/** The credential the AZURE_* variables name, in the order Azure's EnvironmentCredential reads them. */
function fromEnv(cwd: string, env: Record<string, string | undefined>): CredentialSource | undefined {
  const secret = setting(env.AZURE_CLIENT_SECRET);
  const certificate = setting(env.AZURE_CLIENT_CERTIFICATE_PATH);
  const federatedToken = setting(env.AZURE_FEDERATED_TOKEN_FILE);

  if (secret !== undefined) return { kind: "secret", from: "env", value: secret };

  if (certificate !== undefined) return { kind: "certificate", path: resolve(cwd, certificate), flag: "AZURE_CLIENT_CERTIFICATE_PATH" };

  if (federatedToken !== undefined) return { kind: "federated-token", path: resolve(cwd, federatedToken), flag: "AZURE_FEDERATED_TOKEN_FILE" };

  return undefined;
}

/** A file's text, trimmed; a missing, unreadable or empty file is INVALID_ARGUMENTS naming the flag. */
async function readCredentialFile(path: string, flag: string, command: string): Promise<string> {
  const text = await Bun.file(path)
    .text()
    .catch((cause: Error) => {
      throw new AzineError("INVALID_ARGUMENTS", `Can't read ${flag} ${path}: ${cause.message}`, { hint: `check the path, then run azine ${command} again`, cause });
    });

  if (text.trim() === "") throw new AzineError("INVALID_ARGUMENTS", `${flag} ${path} is empty`, { hint: `check the file, then run azine ${command} again` });

  return text.trim();
}

async function readProof(invocation: Invocation, credential: CredentialSource, audience: string, clientId: string): Promise<ClientProof> {
  const command = invocation.command.name;

  if (credential.kind === "secret") {
    if (credential.from === "given" || credential.from === "env") return { secret: credential.value };

    if (credential.from === "file") return { secret: await readCredentialFile(credential.path, credential.flag, command) };

    if (credential.from === "saved") {
      const secret = await savedSecret(invocation.io.configFolder, credential.id);

      if (secret === null) {
        throw new AzineError("AUTH_REQUIRED", `The secret azine saved for ${clientId} is gone from this machine`, {
          hint: savedSecretGoneHint,
        });
      }

      return { secret };
    }

    const secret = (await invocation.io.stdin()).trim();

    if (secret === "") {
      throw new AzineError("INVALID_ARGUMENTS", "--client-secret - read an empty stdin", { hint: `pipe the secret in, as in azine ${command} … --client-secret - < secret.txt` });
    }

    return { secret };
  }

  // A federated token is read anew for each request: whoever writes the file replaces it before it expires.
  if (credential.kind === "federated-token") return { assertion: () => readCredentialFile(credential.path, credential.flag, command) };

  const signer = certificateSigner(await readCredentialFile(credential.path, credential.flag, command), credential, command, invocation.io.clock);

  return { assertion: () => Promise.resolve(signer(clientId, audience)) };
}

/**
 * Signs client assertions with a PEM holding the certificate and its RSA
 * private key: an RS256 JWT naming the certificate by its SHA-1 thumbprint
 * (`x5t`), as Entra's certificate credentials expect.
 */
function certificateSigner(pem: string, credential: { path: string; flag: string }, command: string, clock: Pick<HostClock, "now">): (clientId: string, audience: string) => string {
  const refuse = (problem: string, cause?: unknown) =>
    new AzineError("INVALID_ARGUMENTS", `${credential.flag} ${credential.path} ${problem}`, {
      hint: `give a PEM file with the certificate and its RSA private key, then run azine ${command} again`,
      cause,
    });

  let key: KeyObject;
  let certificate: X509Certificate;

  try {
    key = createPrivateKey(pem);
    certificate = new X509Certificate(pem);
  } catch (cause) {
    throw refuse("holds no certificate and private key azine can read", cause);
  }

  if (key.asymmetricKeyType !== "rsa") throw refuse(`holds a ${key.asymmetricKeyType ?? "non-RSA"} key; Entra takes RSA certificates`);

  if (!certificate.checkPrivateKey(key)) throw refuse("holds a private key that isn't its certificate's");

  const x5t = createHash("sha1").update(certificate.raw).digest("base64url");
  const encode = (part: Record<string, string | number>) => Buffer.from(JSON.stringify(part)).toString("base64url");

  return (clientId, audience) => {
    const now = Math.floor(clock.now() / 1_000);
    const unsigned = `${encode({ alg: "RS256", typ: "JWT", x5t })}.${encode({ aud: audience, iss: clientId, sub: clientId, jti: crypto.randomUUID(), nbf: now, iat: now, exp: now + 600 })}`;

    return `${unsigned}.${sign("sha256", Buffer.from(unsigned), key).toString("base64url")}`;
  };
}
