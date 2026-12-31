// What a CI run of a Template shows. Anyone can read the logs and the pull
// request comments of a public repository, so they name the Apps, their
// addresses and what changed, and `***` for every ID and every name of a
// resource in Azure.
//
// Everything azine writes there goes through one `CiHiding`: `run` (cli.ts)
// puts it around stdout and stderr before a command starts, and what goes
// elsewhere (the pull request comment, a step's outputs) takes it from
// `io.hiding`. It knows the values of the local file from the start and
// learns the others as they come: from each request to Azure and its answer,
// from the deploy's log, and from the text it is given. A command prints as
// always and knows nothing of it.
//
// Each value is also registered with GitHub (`::add-mask::`), for what other
// steps of the job print. GitHub's masking isn't enough by itself: it misses
// a value in another case, and text on stderr can be shown before a mask
// sent on stdout (both observed 2026-12-31). The masks go to stderr, so
// that `--json` on stdout stays one JSON value.

import { appendFile } from "node:fs/promises";

import { appResourceName, hiddenLocalValues, isJob, namingOf, needsLogin, previewResourceName, previewsRegistrationName, previewStage, registrationName } from "@azine/engine";
import { z } from "zod";

import { templateInCi } from "./link.ts";

import type { Host, Io } from "./cli.ts";
import type { DestroyPlan, Json, Link, Plan } from "@azine/engine";

/** What a hidden value reads as: GitHub's own mask. */
const hidden = "***";

const guid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

const addressRange = /\b\d{1,3}(?:\.\d{1,3}){3}\/\d{1,2}\b/g;

/** A `/`, as it is or URL-encoded. */
const slash = "(?:/|%2F)";

/** A resource's name as an ID or a message holds it. */
const name = String.raw`([\p{L}\p{N}_().-]+)`;

/** A resource group in an ID, after its subscription: an action's name (`Microsoft.Resources/subscriptions/resourceGroups/delete`) has none. */
const groupInId = new RegExp(`subscriptions${slash}[^/%\\s]+${slash}resourceGroups${slash}${name}`, "giu");

const groupInMessage = /resource group ['"]([^'"]+)['"]/gi;

/** A resource in an ID, or as Azure's messages name one (`The Resource 'Microsoft.App/jobs/x' under …`). An action's name (`Microsoft.App/jobs/write`) has neither before it. */
const resourceInId = new RegExp(String.raw`(?:${slash}providers${slash}|resource ['"])(Microsoft\.[a-z.]+)${slash}([a-z]+)${slash}${name}(?:${slash}(subnets)${slash}${name})?`, "giu");

/** A registry, vault or storage account by its address, which starts with its name. */
const resourceHost = /([a-z0-9-]+)(?:\.[a-z0-9-]+)*\.(?:azurecr\.io|vault\.azure\.net|core\.windows\.net)/gi;

/** The kinds whose name is part of an App's address. */
const appTypes = new Set(["microsoft.app/containerapps", "microsoft.web/sites"]);

/** Names that Azure or azine give to every such resource: words of their own, which say nothing of this deployment. */
const commonNames = new Set(["default", "environment", "endpoints", "azine-functions", "azine-endpoints", "privatelink"]);

/** Fields of azine's JSON that hold a word of its own (`"kind": "production"`), which a script reads. */
const wordFields = new Set(["code", "kind", "state", "status", "operation", "outcome", "action", "symbol", "ownership"]);

const word = /^[A-Za-z_-]+$/;

/** Fields that hold an App's or its Environment's address. */
const addressFields = new Set(["url", "internalUrl", "fqdn", "latestRevisionFqdn", "defaultDomain", "defaultHostName"]);

/** Something in Entra ID or Azure that an ID and a display name describe: a registration, a CI identity, a subscription. */
const described = z.union([
  z.object({ clientId: z.string(), name: z.string() }).transform((it) => ({ id: it.clientId, name: it.name })),
  z.object({ appId: z.string(), displayName: z.string() }).transform((it) => ({ id: it.appId, name: it.displayName })),
  z.object({ subscriptionId: z.string(), displayName: z.string() }).transform((it) => ({ id: it.subscriptionId, name: it.displayName })),
]);

/** An app registration's row in a Plan, whose ID may be the Project's or the App's while azine can't read its client ID: `entra:<ID>`. */
const registrationRow = z.object({ id: z.string().startsWith("entra:"), name: z.string() });

/** Microsoft's own applications (Microsoft Graph), whose names are no secret. */
const microsoftsOwn = /-0000-0000-c000-000000000000$/i;

/** Text that may be base64: a hidden value inside it is found once decoded. */
const base64Text = /[A-Za-z0-9+/_-]{16,}={0,2}/g;

/** The shortest name looked for in decoded text: a shorter one turns up in any random bytes. */
const shortestDecoded = 6;

/** A JSON value one level at a time: what it holds is JSON too, as the whole was parsed. */
const inside = z.custom<Json>();
const jsonText = z.string();
const jsonList = z.array(inside);
const jsonObject = z.record(z.string(), inside);

/** `text` as JSON, or undefined when it is something else. */
function parsedJson(text: string): Json | undefined {
  if (!/^\s*[[{]/.test(text)) return undefined;

  try {
    return z.json().parse(JSON.parse(text));
  } catch {
    return undefined;
  }
}

const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);

/** A workflow command's value as the runner reads it back (https://github.com/actions/toolkit, packages/core/src/command.ts, `escapeData`). */
const commandValue = (text: string) => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

export class CiHiding {
  /** Every ID and name learned, lowercase. */
  readonly #values = new Set<string>();
  /** The Apps' names and addresses, lowercase: a value that is part of one stays, or the address would be lost. */
  readonly #shown = new Set<string>(["https://", ".azurecontainerapps.io", ".azurewebsites.net"]);
  /** Text that stays whole: the run's own page, which GitHub gives. */
  readonly #kept: string[];
  /** IDs of azine's own that a person types: a deploy's. */
  readonly #ownIds = new Set<string>();
  readonly #registered = new Set<string>();
  readonly #register: (line: string) => void;
  #pattern: RegExp | null = null;
  #stale = true;
  #hid = false;

  constructor(register: (line: string) => void, kept: string[] = []) {
    this.#register = register;
    this.#kept = kept;
  }

  /** Whether anything was hidden so far. */
  get hid(): boolean {
    return this.#hid;
  }

  /** Shows `text` from now on, and any value that is a part of it: an App's name or address. */
  show(text: string): void {
    if (text === "") return;

    this.#shown.add(text.toLowerCase());
    this.#stale = true;
  }

  /** Shows the ID of a deploy, which azine made and `azine status` takes. */
  showDeploy(deployId: string): void {
    this.#ownIds.add(deployId.toLowerCase());
  }

  /** Hides `value`, an ID or a name in Azure, and registers it with GitHub, unless it is part of an App's name or address. */
  hide(value: string): void {
    const text = value.trim();
    const key = text.toLowerCase();

    if (key === "" || commonNames.has(key) || this.#ownIds.has(key)) return;

    if (!this.#values.has(key)) {
      this.#values.add(key);
      this.#stale = true;
    }

    // GitHub masks the case it is given alone (observed 2026-12-31).
    if (this.#registered.has(text) || this.#isShown(key)) return;

    this.#registered.add(text);
    this.#register(`::add-mask::${commandValue(text)}\n`);
  }

  /** Learns the IDs and names that `value` holds: a JSON value, or text. */
  learn(value: Json): void {
    const text = jsonText.safeParse(value);

    if (text.success) {
      this.#learnText(text.data);

      return;
    }

    const list = jsonList.safeParse(value);

    if (list.success) {
      for (const item of list.data) this.learn(item);

      return;
    }

    const object = jsonObject.safeParse(value);

    if (!object.success) return;

    const fields = Object.entries(object.data);

    // Addresses first: a name beside one may be part of it.
    for (const [key, held] of fields) {
      const { data = "" } = jsonText.safeParse(held);

      if (addressFields.has(key)) this.#learnAddress(data);

      if (key === "deployId") this.showDeploy(data);
    }

    const it = described.safeParse(value);

    if (it.success && !microsoftsOwn.test(it.data.id)) this.hide(it.data.name);

    const row = registrationRow.safeParse(value);

    if (row.success) this.hide(row.data.name);

    for (const [key, held] of fields) {
      this.#learnText(key);
      this.learn(held);
    }
  }

  /** Learns the names of a Plan's resources, before they are shown without their IDs. */
  learnPlan(plan: Plan | DestroyPlan): void {
    this.learn(z.json().parse(JSON.parse(JSON.stringify(plan))));
  }

  /** `text` with every ID and name of a resource in it as `***`; a line that is JSON stays JSON. */
  text(text: string): string {
    return text
      .split("\n")
      .map((line) => {
        const json = parsedJson(line);

        if (json === undefined) {
          this.#learnText(line);

          return this.#hidden(line);
        }

        this.learn(json);

        return JSON.stringify(this.#json(json));
      })
      .join("\n");
  }

  /** A JSON value with every ID and name of a resource in its texts as `***`. */
  json(value: Json): Json {
    this.learn(value);

    return this.#json(value);
  }

  #json(value: Json, field = ""): Json {
    const text = jsonText.safeParse(value);

    if (text.success) return wordFields.has(field) && word.test(text.data) ? value : this.#hidden(text.data);

    const list = jsonList.safeParse(value);

    if (list.success) return list.data.map((item) => this.#json(item, field));

    const object = jsonObject.safeParse(value);

    if (!object.success) return value;

    // A field's name is azine's own word; a key that is a value has a digit or another sign in it.
    return Object.fromEntries(Object.entries(object.data).map(([key, held]) => [/^[A-Za-z]+$/.test(key) ? key : this.#hidden(key), this.#json(held, key)]));
  }

  #isShown(key: string): boolean {
    return [...this.#shown].some((shown) => shown.includes(key));
  }

  #learnAddress(address: string): void {
    const host = /^(?:https?:\/\/)?([^/\s]+)/i.exec(address)?.[1] ?? "";

    // A link to the portal or a management address names resources and is no App's.
    if (/subscriptions(?:\/|%2F)/i.test(address) || new RegExp(resourceHost.source, "i").test(host)) return;

    this.show(host);
  }

  #learnText(text: string): void {
    const names: string[] = [];

    for (const [, type = "", kind = "", resource = "", , subnet] of text.matchAll(resourceInId)) {
      if (kind.toLowerCase() === "locations") continue;

      if (appTypes.has(`${type}/${kind}`.toLowerCase())) this.show(nameIn(resource));

      names.push(nameIn(resource), ...(subnet === undefined ? [] : [nameIn(subnet)]));
    }

    for (const pattern of [groupInId, groupInMessage, resourceHost]) for (const [, found = ""] of text.matchAll(pattern)) names.push(nameIn(found));

    for (const pattern of [guid, addressRange]) for (const [found] of text.matchAll(pattern)) names.push(found);

    for (const found of names) this.hide(found);
  }

  #hidden(text: string): string {
    const kept = this.#kept.find((part) => part !== "" && text.includes(part));

    if (kept !== undefined) return text.split(kept).map((part) => this.#hidden(part)).join(kept);

    const pattern = this.#valuesPattern();
    const plain = pattern === null ? text : text.replaceAll(pattern, hidden);

    const shown = plain
      .replaceAll(guid, (id) => (this.#ownIds.has(id.toLowerCase()) ? id : hidden))
      .replaceAll(addressRange, hidden)
      .replaceAll(base64Text, (encoded) => (this.#holdsHidden(encoded) ? hidden : encoded));

    if (shown !== text) this.#hid = true;

    return shown;
  }

  /** Every hidden name, the longest first so that one inside another leaves nothing of it; null when there is none. */
  #valuesPattern(): RegExp | null {
    if (!this.#stale) return this.#pattern;

    const values = [...this.#values].filter((value) => !this.#isShown(value)).flatMap((value) => [...new Set([value, encodeURIComponent(value)])]);

    this.#pattern = values.length === 0 ? null : new RegExp(values.toSorted((one, other) => other.length - one.length).map(escaped).join("|"), "giu");
    this.#stale = false;

    return this.#pattern;
  }

  /** Whether base64 text holds a hidden value, wherever in a longer text it was cut. */
  #holdsHidden(encoded: string): boolean {
    const values = [...this.#values].filter((value) => value.length >= shortestDecoded && !this.#isShown(value));

    return [0, 1, 2, 3].some((from) => {
      const decoded = Buffer.from(encoded.slice(from), "base64").toString("utf8").toLowerCase();

      return values.some((value) => decoded.includes(value));
    });
  }
}

/** A name without the punctuation of the sentence around it: no resource's name ends in a period, and a bracket belongs to one that opened it. */
function nameIn(found: string): string {
  const text = found.replace(/\.+$/, "");

  return text.endsWith(")") && !text.includes("(") ? nameIn(text.slice(0, -1)) : text;
}

/** The branch a command line or GitHub's run names, for the names of its Preview. */
function branchOf(argv: readonly string[], env: Io["env"]): string {
  const given = argv.flatMap((arg, index) => (arg === "--branch" || arg === "--preview" ? [argv[index + 1] ?? ""] : (/^--(?:branch|preview)=(.+)$/.exec(arg)?.slice(1) ?? [])));

  return given.find((branch) => branch !== "" && !branch.startsWith("-")) ?? env.GITHUB_HEAD_REF ?? "";
}

/** Shows each App's name and address as far as they are known before Azure is asked: the address starts with its resource's name. */
async function showApps(hiding: CiHiding, link: Link, branch: string): Promise<void> {
  const naming = namingOf(link);
  const stage = branch === "" ? null : await previewStage(link.projectId, branch);

  hiding.show(`.${link.stages.production.region}.azurecontainerapps.io`);

  for (const app of link.apps) {
    hiding.show(app.name);

    if (isJob(app)) continue;

    hiding.show(await appResourceName(naming, app));

    if (stage !== null) hiding.show(await previewResourceName(naming, stage, app.name));
  }
}

/** Hides the names azine gives the registrations the Apps sign people in with: it names one it can't read in Entra ID too. */
function hideRegistrations(hiding: CiHiding, link: Link): void {
  const naming = namingOf(link);

  for (const { name: app, access = "public" } of link.apps) {
    if (!needsLogin(access)) continue;

    const own = access === "tenant" ? undefined : app;

    hiding.hide(registrationName(naming, own));
    hiding.hide(previewsRegistrationName(naming, own));
  }
}

/** The page of the run on GitHub, whose address has the repository's name in it. */
function runPages(env: Io["env"]): string[] {
  const { GITHUB_SERVER_URL: server = "https://github.com", GITHUB_REPOSITORY: repository = "" } = env;

  return repository === "" ? [] : [`${server.replace(/\/+$/, "")}/${repository}/`];
}

const listed = z.object({ value: z.array(z.json()) });

const tagged = z.object({ tags: z.record(z.string(), z.string()) });

/** What an answer from Azure tells of this deployment. A list of a whole subscription is mostly other people's: there, only what carries azine's tags. */
function toLearn(path: string, answer: Json): Json {
  const list = listed.safeParse(answer);

  if (!list.success || !/^\/subscriptions\/[^/]+\/(?!resourceGroups\/)/i.test(path)) return answer;

  return list.data.value.filter((item) => {
    const { data } = tagged.safeParse(item);

    return data !== undefined && Object.keys(data.tags).some((tag) => tag.toLowerCase().startsWith("azine"));
  });
}

/** `fetch`, each request to Azure and its answer learned from before azine reads the answer. */
function learningFetch(hiding: CiHiding, fetch: Io["fetch"]): Io["fetch"] {
  return async (request) => {
    const url = new URL(request.url);
    const azures = /^\/subscriptions(?:\/|$)/i.test(url.pathname) || url.hostname.startsWith("graph.");

    if (azures) hiding.learn(url.pathname);

    const answer = await fetch(request);

    if (!azures || answer.headers.get("content-type")?.includes("json") !== true) return answer;

    // An answer cut short is the caller's to report, as it reads its own copy.
    const json = parsedJson(await answer.clone().text().catch(() => ""));

    if (json !== undefined) hiding.learn(toLearn(url.pathname, json));

    return answer;
  };
}

/**
 * The host a command runs on: `host` itself, or in a CI run of a Template
 * one whose stdout and stderr go through a `CiHiding`, with each value the
 * run knows of registered with GitHub first.
 */
export async function hidingHost(argv: readonly string[], host: Host): Promise<Host> {
  const template = await templateInCi(host.cwd, host);

  if (template === null) return host;

  const { env } = host;
  const hiding = new CiHiding(host.stderr, runPages(env));

  if (template.link !== null) {
    await showApps(hiding, template.link, branchOf(argv, env));
    hideRegistrations(hiding, template.link);
  }

  for (const id of [env.AZINE_TENANT_ID, env.AZINE_CLIENT_ID]) hiding.hide(id ?? "");

  for (const value of hiddenLocalValues(template.local)) {
    if (value.includes("/")) hiding.learn(value);
    else hiding.hide(value);
  }

  const stdout = (text: string) => host.stdout(hiding.text(text));
  const stderr = (text: string) => host.stderr(hiding.text(text));

  // A fault nothing caught is printed by the runtime, past stdout and stderr above.
  host.onCrash?.((fault) => stderr(`${fault}\n`));

  // No terminal: a screen draws on its streams itself.
  return { ...host, stdout, stderr, tty: false, columns: undefined, rows: undefined, fetch: learningFetch(hiding, host.fetch), hiding };
}

/** What a failed run says of the names it hid. */
export const hiddenNote = "CI hides the names and IDs of your Azure resources (***). To see them, run the same command on a computer.";

/** Appends `line` to the file the runner gives a step for `variable` (its outputs, its summary), which goes on to other jobs and pages; nothing without one. */
export async function writeRunnerFile(io: Pick<Io, "env" | "hiding">, variable: "GITHUB_OUTPUT" | "GITHUB_STEP_SUMMARY", line: string): Promise<void> {
  const file = io.env[variable] ?? "";

  if (file === "") return;

  await appendFile(file, `${io.hiding === undefined ? line : io.hiding.text(line)}\n`);
}
