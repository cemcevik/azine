// What `azine ci init` and `ci update` say of the Previews' registrations
// azine made that stay in Entra: the engine says which and why, this how
// each can go.

import type { RegistrationKept } from "@azine/engine";

/** Notice `registration-left`. */
export type RegistrationLeft = { kind: "registration-left"; message: string; registration: { name: string; clientId: string } };

/** The notice of a registration that stays. */
export function registrationLeft({ name, clientId, why }: RegistrationKept): RegistrationLeft {
  const message =
    why === "refused"
      ? `This login can't delete the app registration ${name} (client ${clientId}), which azine made for the Previews and nothing signs in with now: it stays in Entra ID until its owner runs azine ci update`
      : `The app registration ${clientId}, which azine.json says azine made for the Previews, doesn't have azine's tags, so it stays in Entra ID: delete it there if nothing uses it`;

  return { kind: "registration-left", message, registration: { name, clientId } };
}
