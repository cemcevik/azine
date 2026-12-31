import type { Json } from "./http/send.ts";
import type { NextStep } from "./next-step.ts";
import type { z } from "zod";

/**
 * Every error code azine returns, with whether running the same command
 * again is the fix. Codes are stable: agents branch on them. Each command
 * declares the codes it can return, with the hint that names the next
 * command (`packages/cli/src/commands.ts`).
 */
export const errorCodes = {
  AUTH_REQUIRED: { retryable: false, userActionRequired: true },
  AUTH_FAILED: { retryable: false },
  MFA_REQUIRED: { retryable: false },
  LOGIN_EXPIRED: { retryable: false },
  LOGIN_DELETED: { retryable: false },
  SUBSCRIPTION_NOT_ACCESSIBLE: { retryable: false },
  NETWORK_UNREACHABLE: { retryable: true },
  NOT_LINKED: { retryable: false },
  LOCAL_FILE_OUTDATED: { retryable: false },
  LOCAL_FILE_MISSING: { retryable: false },
  CHOICE_REQUIRED: { retryable: false },
  CONFIRM_REQUIRED: { retryable: false },
  DOCKER_REQUIRED: { retryable: false },
  DETECT_NONE: { retryable: false },
  APP_REQUIRED: { retryable: false },
  WORKSPACE_APP_UNSUPPORTED: { retryable: false },
  WORKSPACE_VERSION_MISSING: { retryable: false },
  PROVIDER_NOT_REGISTERED: { retryable: false },
  REGION_NOT_ALLOWED: { retryable: false },
  TAG_REQUIRED: { retryable: false },
  POLICY_DENIED: { retryable: false },
  RESOURCE_GROUP_NOT_FOUND: { retryable: false },
  RESOURCE_GROUP_DELETING: { retryable: false },
  ENVIRONMENT_NOT_FOUND: { retryable: false },
  ENVIRONMENT_EXPRESS: { retryable: false },
  ENVIRONMENT_NO_VNET: { retryable: false },
  ADDRESS_BAND_FULL: { retryable: false },
  REGISTRY_NOT_FOUND: { retryable: false },
  REGISTRY_NOT_PRIVATE: { retryable: false },
  DNS_ZONE_CONFLICT: { retryable: false },
  SUBNET_INVALID: { retryable: false },
  VNET_CUSTOM_DNS: { retryable: false },
  PRIVATE_ENDPOINT_PENDING: { retryable: false, userActionRequired: true },
  PRIVATE_ENDPOINT_REJECTED: { retryable: false },
  REGISTRY_UNREACHABLE: { retryable: false },
  CONTAINER_APP_TAKEN: { retryable: false },
  FUNCTION_APP_TAKEN: { retryable: false },
  BUILD_FAILED: { retryable: false },
  REMOTE_BUILD_UNSUPPORTED: { retryable: false },
  REMOTE_BUILD_FORBIDDEN: { retryable: false },
  BUILD_TOOLS_UNAVAILABLE: { retryable: true },
  RAILPACK_DOWNLOAD_FAILED: { retryable: false },
  TARGET_UNSUPPORTED: { retryable: false },
  FUNCTIONS_NOT_LOADED: { retryable: false },
  REVISION_UNHEALTHY: { retryable: false },
  URL_UNREACHABLE: { retryable: true },
  QUOTA_EXCEEDED: { retryable: false },
  PERMISSION_DENIED: { retryable: false },
  AZURE_OPERATION_FAILED: { retryable: false },
  DEPLOY_IN_PROGRESS: { retryable: false },
  DEPLOY_INTERRUPTED: { retryable: true },
  ENV_NAME_INVALID: { retryable: false },
  ENV_NAME_COLLISION: { retryable: false },
  ENV_NAME_RESERVED: { retryable: false },
  ENV_TOO_LARGE: { retryable: false },
  ENV_CONFLICT: { retryable: false },
  DRIFT_CONFLICT: { retryable: false },
  ENV_FILE_EXISTS: { retryable: false },
  ENV_FILE_NOT_IGNORED: { retryable: false },
  NOT_DEPLOYED: { retryable: false },
  GITHUB_CONSENT_REQUIRED: { retryable: false },
  GITHUB_LOGIN_REQUIRED: { retryable: false },
  GITHUB_REPO_NOT_FOUND: { retryable: false },
  GITHUB_PUSH_REQUIRED: { retryable: false },
  GITHUB_SECRETS_REFUSED: { retryable: false },
  GITHUB_SECRETS_IN_USE: { retryable: false },
  GITHUB_OIDC_UNAVAILABLE: { retryable: false },
  CI_ROLE_OUTDATED: { retryable: false },
  CI_NOT_SET_UP: { retryable: false },
  REGISTRY_PUSH_UNSCOPED: { retryable: false },
  PREVIEW_NEEDS_BRANCH: { retryable: false },
  PREVIEW_GROUP_MISSING: { retryable: false },
  APP_SKIPPED: { retryable: true },
  APP_REGISTRATION_REFUSED: { retryable: false },
  APP_REGISTRATION_NOT_OWNER: { retryable: false, userActionRequired: true },
  SCHEDULE_INVALID: { retryable: false },
  APP_KIND_UNKNOWN: { retryable: false },
  FORMAT_NEWER: { retryable: false },
  CI_VERSION_OLDER: { retryable: false },
  RESOURCE_TAKEN: { retryable: false },
  // Raised by the npm launcher (packages/cli/npm/azine.js) before the binary runs.
  PLATFORM_UNSUPPORTED: { retryable: false },
  BINARY_MISSING: { retryable: false },
  // Every command can return these two.
  INVALID_ARGUMENTS: { retryable: false },
  INTERNAL_ERROR: { retryable: false },
} satisfies Record<string, { retryable: boolean; userActionRequired?: true }>;

export type ErrorCode = keyof typeof errorCodes;

/** Extra facts an agent can act on, such as `host` or Azure's own `azureCode`. */
export type ErrorDetails = Record<string, Json>;

/** What an `AzineError` carries beside its code and message. */
export type ErrorExtra = { hint?: string; next?: NextStep; details?: ErrorDetails; retryable?: boolean; cause?: unknown };

/**
 * A failure azine reports to its caller. The CLI prints it as the error
 * envelope; `hint` overrides the command's hint for this code when the
 * failure knows a better next command, and `retryable` overrides the code's
 * when this failure is one that running the command again fixes. `next` is
 * the next step as facts, which each front end words; it is never part of
 * `details`, so `--json` doesn't carry it.
 */
export class AzineError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;
  readonly next: NextStep | undefined;
  readonly details: ErrorDetails | undefined;
  readonly retryable: boolean;

  constructor(code: ErrorCode, message: string, extra: ErrorExtra = {}) {
    super(message, { cause: extra.cause });
    this.name = "AzineError";
    this.code = code;
    this.hint = extra.hint;
    this.next = extra.next;
    this.details = extra.details;
    this.retryable = extra.retryable ?? errorCodes[code].retryable;
  }
}

/**
 * `error` raised again as `code` with `message`, keeping what it says to
 * do next: its hint and its next step, unless `extra` gives a hint of its
 * own. `extra` gives the rest (details, retryable, cause). Every rewrap of
 * an error goes through it, so none loses its next step.
 */
export function rebuilt(error: AzineError, code: ErrorCode, message: string, extra: ErrorExtra = {}): AzineError {
  const kept: ErrorExtra = {};

  if (error.hint !== undefined) kept.hint = error.hint;

  if (error.next !== undefined) kept.next = error.next;

  return new AzineError(code, message, { ...kept, ...extra });
}

export function isErrorCode(code: string): code is ErrorCode {
  return Object.hasOwn(errorCodes, code);
}

/**
 * `read`'s result, or `instead` when Azure refuses it for missing rights
 * (PERMISSION_DENIED); any other failure stays one. For a read whose
 * refusal means "this login can't see it", which the caller decides how to
 * treat.
 */
export function whenRefused<T, Instead>(read: Promise<T>, instead: Instead): Promise<T | Instead> {
  return read.catch((error: Error) => {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") return instead;

    throw error;
  });
}

/** A path key written as JavaScript would: `.name` for an identifier, `[0]` for an index, `["a.b"]` for anything else. */
function pathKey(key: PropertyKey): string {
  if (Number.isInteger(key)) return `[${String(key)}]`;

  const name = String(key);

  return /^[A-Za-z_$][\w$]*$/.test(name) ? `.${name}` : `[${JSON.stringify(name)}]`;
}

/** A field's path as `issuesText` writes it, or `the top level` for the whole value. */
function pathText(path: PropertyKey[]): string {
  return path.length === 0 ? "the top level" : path.map(pathKey).join("").replace(/^\./, "");
}

/** The kind of value a type check wanted, as azine names it (`must be …`). */
const kinds = new Map(Object.entries({ string: "a string", number: "a number", int: "a whole number", boolean: "true or false", array: "an array", object: "an object", null: "null" }));

/** What a format check wanted (zod's `invalid_format`), as azine names it. */
const formats = new Map(Object.entries({ uuid: "must be a UUID", guid: "must be a UUID", url: "must be a URL", email: "must be an email address", datetime: "must be a date and time, as 2026-12-06T09:00:00Z", date: "must be a date, as 2026-12-06", lowercase: "must be in lower case", uppercase: "must be in upper case" }));

function kindOf(expected: string): string {
  return kinds.get(expected) ?? expected;
}

/** A size limit: `at least 3 characters long`, `at most 1 entry`, `at least 1`. */
function sized(origin: string, bound: string, limit: number | bigint): string {
  if (origin === "string") return `must be ${bound} ${limit} character${limit === 1 ? "" : "s"} long`;

  if (origin === "array" || origin === "set") return `must hold ${bound} ${limit} entr${limit === 1 ? "y" : "ies"}`;

  return `must be ${bound} ${limit}`;
}

/** What the field must be, in azine's words, for a check that gave no message of its own. */
function reworded(issue: z.core.$ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      // zod names the value it got only in its message; `undefined` is a field that isn't there.
      return issue.message.endsWith("received undefined") ? "is missing" : `must be ${kindOf(issue.expected)}`;
    case "invalid_value":
      return issue.values.length === 1 ? `must be ${String(issue.values[0])}` : `must be one of: ${issue.values.map(String).join(", ")}`;
    case "too_small":
      if ((issue.origin === "string" || issue.origin === "array" || issue.origin === "set") && Number(issue.minimum) === 1) return "can't be empty";

      return sized(issue.origin, issue.inclusive === false ? "more than" : "at least", issue.minimum);
    case "too_big":
      return sized(issue.origin, issue.inclusive === false ? "less than" : "at most", issue.maximum);
    case "invalid_format":
      if (issue.format === "starts_with" && "prefix" in issue) return `must start with ${String(issue.prefix)}`;

      if (issue.format === "ends_with" && "suffix" in issue) return `must end with ${String(issue.suffix)}`;

      if (issue.format === "includes" && "includes" in issue) return `must contain ${String(issue.includes)}`;

      return formats.get(issue.format) ?? "isn't written in the form azine reads";
    case "not_multiple_of":
      return `must be a multiple of ${issue.divisor}`;
    case "unrecognized_keys":
      return "isn't a field azine reads";
    case "invalid_key":
      return "isn't a key azine reads";
    case "invalid_element":
      return "holds an entry azine can't read";
    case "invalid_union": {
      // Every form a type of its own (a string or a number): name them; otherwise the forms are azine's to know.
      const types = issue.errors.map((branch) => (branch.length === 1 && branch[0]?.code === "invalid_type" && branch[0].path.length === 0 ? branch[0].expected : null));

      return types.every((type) => type !== null) && types.length > 0 ? `must be ${types.map((type) => kindOf(type ?? "")).join(" or ")}` : "isn't in any of the forms azine reads";
    }

    case "custom":
      return "isn't valid";
  }
}

/**
 * What a schema refused, as azine says it inside an error's message: each
 * field's path once, then what it must be, the problems joined by `; ` with
 * no mark of their own, so the message reads as one line after the error's ✗.
 * A schema's own message (`must be …`, always lower-case) is kept; zod's
 * default texts are said in azine's words, one per issue code, an unknown key
 * on its own path.
 */
export function issuesText(error: z.ZodError): string {
  return error.issues
    .flatMap((issue) => {
      if (issue.code === "unrecognized_keys") return issue.keys.map((key) => `${pathText([...issue.path, key])} ${reworded(issue)}`);

      return [`${pathText(issue.path)} ${/^[a-z]/.test(issue.message) ? issue.message : reworded(issue)}`];
    })
    .join("; ");
}
