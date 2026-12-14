import { AzineError, azureCloud, flociCloud } from "@azine/engine";

import type { CloudProfile } from "@azine/engine";

/**
 * The cloud profile `--cloud` names. floci-az's address comes from
 * `AZINE_FLOCI_URL` (default `https://localhost:4577`), its registry's port from
 * `AZINE_FLOCI_REGISTRY_PORT` (default 5000), and how long the health
 * wait lasts from `AZINE_FLOCI_HEALTH_TIMEOUT` in seconds (default 120),
 * which lets a test of the deadline end in seconds, and how long a
 * write Azure refuses for a moment waits before it is sent again from
 * `AZINE_FLOCI_RETRY_WAIT` in seconds (default 30), which lets a step
 * through Azure's passing storage failure or a new subnet Container Apps
 * can't see yet wait seconds, not minutes. Real
 * Azure's deadline and wait are never set this way.
 */
export function cloudProfile(name: string | undefined, env: Record<string, string | undefined>): CloudProfile {
  if (name === undefined || name === "azure") return azureCloud;

  if (name === "floci") {
    // An empty setting counts as unset, as a shell's `VAR= azine …` gives one.
    const endpoint = setting(env.AZINE_FLOCI_URL) ?? "https://localhost:4577";
    const registryPort = Number(setting(env.AZINE_FLOCI_REGISTRY_PORT) ?? "5000");

    if (!URL.canParse(endpoint)) {
      throw new AzineError("INVALID_ARGUMENTS", `AZINE_FLOCI_URL is not a URL: ${endpoint}`);
    }

    if (!Number.isInteger(registryPort) || registryPort < 1 || registryPort > 65_535) {
      throw new AzineError("INVALID_ARGUMENTS", `AZINE_FLOCI_REGISTRY_PORT is not a port from 1 to 65535: ${env.AZINE_FLOCI_REGISTRY_PORT}`, {
        hint: "set AZINE_FLOCI_REGISTRY_PORT to floci's registry port, or unset it for 5000",
      });
    }

    const healthSeconds = Number(setting(env.AZINE_FLOCI_HEALTH_TIMEOUT) ?? "120");

    if (!Number.isInteger(healthSeconds) || healthSeconds < 1) {
      throw new AzineError("INVALID_ARGUMENTS", `AZINE_FLOCI_HEALTH_TIMEOUT is not a whole number of seconds above 0: ${env.AZINE_FLOCI_HEALTH_TIMEOUT}`, {
        hint: "set AZINE_FLOCI_HEALTH_TIMEOUT to the seconds the health wait may last, or unset it for 120",
      });
    }

    const retrySeconds = Number(setting(env.AZINE_FLOCI_RETRY_WAIT) ?? "30");

    if (!Number.isInteger(retrySeconds) || retrySeconds < 0) {
      throw new AzineError("INVALID_ARGUMENTS", `AZINE_FLOCI_RETRY_WAIT is not a whole number of seconds: ${env.AZINE_FLOCI_RETRY_WAIT}`, {
        hint: "set AZINE_FLOCI_RETRY_WAIT to the seconds a write Azure refused for a moment waits before it is sent again, or unset it for 30",
      });
    }

    return flociCloud(endpoint, registryPort, healthSeconds * 1_000, retrySeconds * 1_000);
  }

  throw new AzineError("INVALID_ARGUMENTS", `unknown cloud ${name}; azine knows azure and floci`, {
    hint: "run the same command with --cloud azure or --cloud floci",
  });
}

function setting(value: string | undefined): string | undefined {
  return value === "" ? undefined : value;
}
