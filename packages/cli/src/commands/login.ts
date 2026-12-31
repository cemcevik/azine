// The command table's entries for `azine login`.

import { loginCommandSignInHint, loginErrors, loginFlags } from "./shared.ts";

import type { CommandDefinition } from "../command-definition.ts";

export const loginCommands = {
  login: {
    name: "login",
    summary: "Show, change or add the logins that azine uses",
    description: "Shows the logins on this machine, and lets you switch logins, sign out, or sign in another way. Without a terminal, or with login flags, azine asks nothing. It takes the login that the flags name, else the first login in the login order. It checks the login with Entra and makes it the one in use.",
    details: [
      {
        "heading": "At a terminal",
        "body": [
          "azine lists the logins on this machine. `●` marks the login in use. Press `⏎` to use a login, or `x` to sign it out. A picker below the list lets you sign in another way."
        ]
      },
      {
        "heading": "The login order",
        "body": [
          "Without login flags, azine tries these logins in turn:",
          "- azine's own login",
          "- azd",
          "- az",
          "- the browser, or a device code"
        ]
      },
      {
        "heading": "Service principals",
        "body": [
          "azine saves a service principal's login on this machine. It reads a secret only from a file, from stdin, or as you type it without echo."
        ]
      }
    ],
    positionals: [],
    flags: [...loginFlags, { name: "device-code", description: "Sign in with a code on another device, instead of the browser" }],
    examples: [
      "azine login",
      "azine login --json",
      "azine login --service-principal --tenant <id> --client-id <id> --certificate sp.pem --json",
      "azine login --service-principal --tenant <id> --client-id <id> --client-secret - --json < secret.txt",
    ],
    access: "writes",
    arm: "reads",
    errors: {
      AUTH_REQUIRED: loginCommandSignInHint,
      AUTH_FAILED: "check the tenant, client ID and credential, then run azine login again",
      LOGIN_DELETED: "run azine login --service-principal with the credentials of a different service principal. Or ask your user to sign in a different way in azine login. azine cannot renew this login",
      SUBSCRIPTION_NOT_ACCESSIBLE: loginErrors.SUBSCRIPTION_NOT_ACCESSIBLE,
      MFA_REQUIRED: loginErrors.MFA_REQUIRED,
      NETWORK_UNREACHABLE: loginErrors.NETWORK_UNREACHABLE,
      PERMISSION_DENIED: loginErrors.PERMISSION_DENIED,
      AZURE_OPERATION_FAILED: loginErrors.AZURE_OPERATION_FAILED,
    },
  },
} as const satisfies Record<string, CommandDefinition>;
