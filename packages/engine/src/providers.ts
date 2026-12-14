// A deploy's resource providers: registering one, and the refusal a login
// without the right gets. Apart from the Plan (infrastructure.ts) and its
// apply (apply.ts), so a Target's module registers its own without reaching
// the Targets.

import { apiVersions } from "./api-versions.ts";
import { provider } from "./arm/resources.ts";
import { AzineError } from "./errors.ts";

import type { ArmClient } from "./arm/client.ts";
import type { EngineDeps } from "./deps.ts";

/** How long a provider registration is waited for; Microsoft.App takes a minute or two. */
const registrationTimeoutMs = 15 * 60_000;

const registrationPollMs = 5_000;

/** PROVIDER_NOT_REGISTERED naming the command an admin runs. */
export function providerNotRegistered(subscription: string, namespaces: string[]): AzineError {
  const commands = namespaces.map((namespace) => `az provider register --namespace ${namespace} --subscription ${subscription}`).join("; ");

  return new AzineError(
    "PROVIDER_NOT_REGISTERED",
    `${namespaces.join(", ")} ${namespaces.length === 1 ? "isn't" : "aren't"} registered in subscription ${subscription}, and this login can't register ${namespaces.length === 1 ? "it" : "them"}: an admin runs ${commands}`,
    { details: { providers: namespaces } },
  );
}

/** Registers a provider and waits until Azure reports it registered; a login without the right gets PROVIDER_NOT_REGISTERED. */
export async function register(arm: ArmClient, deps: EngineDeps, subscription: string, namespace: string): Promise<void> {
  const path = `/subscriptions/${subscription}/providers/${namespace}`;

  const started = await arm.post(`${path}/register`, apiVersions.provider, null, provider).catch((error: Error) => {
    if (error instanceof AzineError && error.code === "PERMISSION_DENIED") throw providerNotRegistered(subscription, [namespace]);

    throw error;
  });

  const deadline = deps.clock.now() + registrationTimeoutMs;
  let state = started.registrationState;

  while (state.toLowerCase() !== "registered") {
    if (deps.clock.now() >= deadline) {
      throw new AzineError("AZURE_OPERATION_FAILED", `${namespace} is still ${state} after ${registrationTimeoutMs / 60_000} min; Azure may still finish it`, {
        retryable: true,
      });
    }

    await deps.clock.sleep(registrationPollMs);
    state = (await arm.get(path, apiVersions.provider, provider))?.registrationState ?? "NotRegistered";
  }
}
