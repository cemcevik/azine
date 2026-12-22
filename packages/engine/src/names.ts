import { nameOf } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

/** The choices a deploy needs, in the order they are asked. */
export const choiceNames = ["subscription", "resource-group", "environment", "registry"] as const;

export type ChoiceName = (typeof choiceNames)[number];

/** What a new resource's name must look like, as Azure checks it. */
export type NameRules = {
  pattern: string;
  minLength: number;
  maxLength: number;
  description: string;
};

/** A Container App's or an Environment's name, as Azure checks it: lowercase letters, digits and single hyphens, starting with a letter and ending with a letter or digit. */
const lowercaseNamePattern = "^[a-z](?!.*--)[a-z0-9-]*[a-z0-9]$";

/** The rules for each choice whose new resource the user names. */
export const nameRules: Record<Exclude<ChoiceName, "subscription">, NameRules> = {
  "resource-group": {
    pattern: "^[-\\w._()]*[-\\w_()]$",
    minLength: 1,
    maxLength: 90,
    description: "1–90 letters, digits, underscores, hyphens, periods and parentheses; not ending in a period",
  },
  environment: {
    pattern: lowercaseNamePattern,
    minLength: 2,
    maxLength: 60,
    description: "2–60 lowercase letters, digits and single hyphens, starting with a letter and ending with a letter or digit",
  },
  registry: {
    pattern: "^[a-zA-Z0-9]+$",
    minLength: 5,
    maxLength: 50,
    description: "5–50 letters and digits, unique across Azure",
  },
};

// Parts of resource IDs, as regular-expression source used with the `iu`
// flags. Each holds only the characters Azure allows for its kind, so a
// hand-edited value (`..`, `\`, `%2e`) can't reach another ARM path: the
// URL parser reads `\` as `/` and resolves `..`.
const uuidSource = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";

// Never dots alone (`.`, `..`), as a bare name or as a group inside an ID.
// Letters and digits are Unicode's: "letters or digits as defined by the Char.IsLetterOrDigit
// function", the categories UppercaseLetter, LowercaseLetter, TitlecaseLetter, ModifierLetter,
// OtherLetter (`\p{L}`) and DecimalDigitNumber (`\p{Nd}`, not every number), 1-90 characters
// (Learn, "Naming rules and restrictions for Azure resources", Microsoft.Resources/resourcegroups,
// read 2026-12-06). The same row: "Can't end with period" (read 2026-12-06), so the last
// character is any but `.`, which also refuses `.` and `..`.
const groupSource = String.raw`[\p{L}\p{Nd}_.()-]{0,89}[\p{L}\p{Nd}_()-]`;

// A registry's name: 5–50 letters and digits, as `nameRules.registry` checks a new one.
const registryNameSource = "[A-Za-z0-9]{5,50}";

// VNet and subnet names start with a letter, digit or underscore, so never `..`.
const networkNameSource = "[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}";

/** Regular-expression source (flags `iu`) for a subscription ID or Project ID, a resource group's name, a registry's name, and a subnet's full resource ID: `azine.json` and `--subnet` alike. */
export const idSources = {
  uuid: uuidSource,
  group: groupSource,
  registryName: registryNameSource,
  subnetId: `/subscriptions/${uuidSource}/resourceGroups/${groupSource}/providers/Microsoft\\.Network/virtualNetworks/${networkNameSource}/subnets/${networkNameSource}`,
} as const;

/** A full resource ID's parts: its subscription, its group and its name. */
type IdParts = { subscription: string; resourceGroup: string; name: string };

/** The parts `pattern` (with `subscription`, `resourceGroup` and `name` groups) reads from `value`; null for anything else. */
function idPartsOf(pattern: RegExp, value: string): IdParts | null {
  const groups = pattern.exec(value)?.groups;

  if (groups?.["subscription"] === undefined || groups["resourceGroup"] === undefined || groups["name"] === undefined) return null;

  return { subscription: groups["subscription"], resourceGroup: groups["resourceGroup"], name: groups["name"] };
}

/** A registry's full resource ID, as `--registry` and `azine.json`'s `registry` may give it. */
const registryIdPattern = new RegExp(String.raw`^/subscriptions/(?<subscription>${uuidSource})/resourceGroups/(?<resourceGroup>${groupSource})/providers/Microsoft\.ContainerRegistry/registries/(?<name>${registryNameSource})$`, "iu");

/** The parts of a registry's full resource ID; null for anything else (a bare name). */
export function registryIdParts(value: string): IdParts | null {
  return idPartsOf(registryIdPattern, value);
}

/** A region name as ARM writes it in a resource (`westeurope`), from either it or its display name (`West Europe`). */
export function regionKey(name: string): string {
  return name.toLowerCase().replaceAll(" ", "");
}

/** An Environment's full resource ID, as `--environment` may give it to share another group's Environment. */
const environmentIdPattern = new RegExp(String.raw`^/subscriptions/(?<subscription>${uuidSource})/resourceGroups/(?<resourceGroup>${groupSource})/providers/Microsoft\.App/managedEnvironments/(?<name>[a-z](?!.*--)[a-z0-9-]{0,58}[a-z0-9])$`, "iu");

/** The parts of an Environment's full resource ID; null for anything else (a bare name). */
export function environmentIdParts(value: string): IdParts | null {
  return idPartsOf(environmentIdPattern, value);
}

/** The Environment's resource ID for a deploy into `resourceGroup`: `environment` itself when it is an ID, else the Environment of that name in the group. */
export function environmentIdOf(subscription: string, resourceGroup: string, environment: string): string {
  return environmentIdParts(environment) === null ? `/subscriptions/${subscription}/resourceGroups/${resourceGroup}/providers/Microsoft.App/managedEnvironments/${environment}` : environment;
}

/**
 * An Environment named by its ID in another subscription than the
 * deploy's: INVALID_ARGUMENTS, as the name lookup and the deploy are the
 * subscription's own.
 */
export function checkEnvironmentSubscription(environment: string, subscription: string): void {
  const parts = environmentIdParts(environment);

  if (parts === null || parts.subscription.toLowerCase() === subscription.toLowerCase()) return;

  throw new AzineError("INVALID_ARGUMENTS", `--environment ${environment} is in subscription ${parts.subscription}, and the deploy is in ${subscription}`, {
    next: { kind: "environment-subscription", subscription: parts.subscription, deploySubscription: subscription },
  });
}

/**
 * The registry azine names for a Project that gets one without the registry
 * question (a Functions-only Project whose workspace Function App builds in
 * Azure): `azine` and the first 16 hex digits of its Project ID, which is
 * random, so the name is the Project's alone among Azure's registry names,
 * and the same on every deploy.
 */
export function projectRegistryName(projectId: string): string {
  return `azine${projectId.replaceAll("-", "").toLowerCase().slice(0, 16)}`;
}

/** A registry's name, from its name or its resource ID. */
export function registryName(value: string): string {
  return registryIdParts(value)?.name ?? nameOf(value);
}

/** Refuses a name Azure would refuse for a new resource of this choice, before anything is sent; a registry or an Environment may also be named by its full resource ID. */
export function checkName(choice: Exclude<ChoiceName, "subscription">, name: string): void {
  if (choice === "registry" && name.startsWith("/")) {
    if (registryIdParts(name) !== null) return;

    throw new AzineError("INVALID_ARGUMENTS", `--registry ${name} is neither a registry name nor a registry's resource ID`, {
      next: { kind: "registry-id-invalid" },
    });
  }

  if (choice === "environment" && name.startsWith("/")) {
    if (environmentIdParts(name) !== null) return;

    throw new AzineError("INVALID_ARGUMENTS", `--environment ${name} is neither an Environment name nor an Environment's resource ID`, {
      next: { kind: "environment-id-invalid" },
    });
  }

  const rules = nameRules[choice];

  if (name.length < rules.minLength || name.length > rules.maxLength || !new RegExp(rules.pattern).test(name)) {
    throw new AzineError("INVALID_ARGUMENTS", `--${choice} ${name} is not a valid name: ${rules.description}`, {
      next: { kind: "name-invalid", choice, rules: rules.description },
    });
  }
}

/** The longest name an App may have: its Container App's name is the App's (`appNameRule`). */
export const maxAppName = 32;

/**
 * An App's name from its package name or folder name, made a valid
 * Container App name: lowercase letters, digits and single hyphens,
 * starting with a letter, at most `maxAppName` characters.
 */
export function appName(source: string): string {
  const name = source
    .replace(/^@[^/]+\//, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, maxAppName)
    .replace(/-+$/, "");

  return name.length >= 2 ? name : "app";
}

/** What an App's name must look like, as a person reads it. */
export const appNameRule = `2–${maxAppName} lowercase letters, digits and single hyphens, starting with a letter and ending with a letter or digit`;

/** A name's problem as an App's (a Container App's) name, or null. */
export function appNameProblem(name: string): string | null {
  if (name.length < 2) return "at least 2 characters";

  if (name.length > maxAppName) return `up to ${maxAppName} characters`;

  if (!new RegExp(lowercaseNamePattern).test(name)) return appNameRule;

  return null;
}

/** The SHA-256 of `text`, as lowercase hex: what the env record keeps instead of a value, and what every hash azine writes is cut from. */
export async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The first `length` hex digits of the SHA-256 of `text`. */
export async function shortHash(text: string, length: number): Promise<string> {
  return (await sha256(text)).slice(0, length);
}

/** A GUID alone, in either case. */
const guidPattern = new RegExp(`^${uuidSource}$`, "u");

/** Whether `text` is a GUID, as Entra gives object, client and tenant IDs, in either case. */
export function isGuid(text: string): boolean {
  return guidPattern.test(text);
}

/** A GUID that is always the same for the same text, as ARM templates' guid() gives for a role assignment's name. */
export async function stableGuid(text: string): Promise<string> {
  const hex = await shortHash(text, 32);

  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/** How many hex digits of the SHA-256 a Project hash keeps in a computed name: 8, so two Projects sharing a group practically never compute the same name. */
const projectHashLength = 8;

/** A Project hash, as computed names carry it: the first 8 hex digits of the SHA-256 of `text` (the Project ID, or the Project ID and an App's name). */
export function projectHash(text: string): Promise<string> {
  return shortHash(text, projectHashLength);
}

/** An App's own resource's name when something else holds `<app>` in the group (a Container App, a Job): `<app>-<hash8>` of the Project ID, the App part cut so the whole keeps to `maxAppName`. */
export async function takenAppName(app: string, projectId: string): Promise<string> {
  return `${app.slice(0, maxAppName - 1 - projectHashLength).replace(/-+$/, "")}-${await projectHash(projectId)}`;
}
