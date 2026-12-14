// A NETWORK_UNREACHABLE explained from what caused it: a certificate the machine doesn't trust names
// NODE_EXTRA_CA_CERTS instead of the firewall, and an HTTPS proxy the
// request went through is named by its host, never its credentials. Pure,
// with the environment passed in, so the CLI and the dashboard each explain
// their own failures at the edge where they report them.

import { z } from "zod";

import { rebuilt } from "../errors.ts";

import type { AzineError } from "../errors.ts";

/**
 * The codes Bun's fetch rejects with when it can't build a trusted chain
 * for the server's certificate: a self-signed one, or one signed by a CA
 * the machine doesn't hold, which a TLS-inspecting proxy's is (observed
 * 2026-12-06, Bun 1.4.3: a self-signed localhost certificate rejected with
 * `DEPTH_ZERO_SELF_SIGNED_CERT`, and was taken once in
 * `NODE_EXTRA_CA_CERTS`; the others are OpenSSL's names for the same
 * failure further up a chain, as Node and Bun pass them on). An expired
 * certificate or a name mismatch isn't one an extra CA fixes.
 */
const untrustedChain = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_UNTRUSTED",
]);

export const certificateHint =
  "the certificate isn't one this machine trusts, as when a proxy inspects TLS: set NODE_EXTRA_CA_CERTS to a PEM file holding your network's root certificate, then run the same command again";

const coded = z.object({ code: z.string() });

/** Whether an error, or one it was caused by, is a certificate chain the machine doesn't trust. */
export function untrustedCertificate(error: Error): boolean {
  let at: unknown = error;

  for (let depth = 0; depth < 5 && at instanceof Error; depth++) {
    const code = coded.safeParse(at);

    if (code.success && untrustedChain.has(code.data.code)) return true;

    at = at.cause;
  }

  return false;
}

/**
 * The host of the HTTPS proxy a request to `host` (`name` or `name:port`)
 * goes through, as Bun's fetch picks it: `HTTPS_PROXY` (or `https_proxy`),
 * unless `NO_PROXY` (or `no_proxy`) lists the host; null when none. The
 * URL's user and password never leave it.
 */
export function proxyFor(host: string, env: Record<string, string | undefined>): string | null {
  const proxy = env["HTTPS_PROXY"] ?? env["https_proxy"] ?? "";

  if (proxy === "") return null;

  if (bypassed(host, env["NO_PROXY"] ?? env["no_proxy"] ?? "")) return null;

  try {
    return new URL(proxy.includes("://") ? proxy : `http://${proxy}`).host;
  } catch {
    return null;
  }
}

/**
 * Whether `NO_PROXY` sends `host` direct: `*`, the host itself (with its
 * port, or any port), or a domain it is under (`example.com` and
 * `.example.com` both cover `api.example.com`), as curl reads the list.
 */
function bypassed(host: string, noProxy: string): boolean {
  const { name, port } = split(host);

  return noProxy
    .split(/[\s,]+/)
    .filter((entry) => entry !== "")
    .some((entry) => {
      if (entry === "*") return true;

      const listed = split(entry.toLowerCase());
      const domain = listed.name.replace(/^\*?\./, "");

      if (listed.port !== null && listed.port !== port) return false;

      return name === domain || name.endsWith(`.${domain}`);
    });
}

function split(host: string) {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(host);

  if (bracketed !== null) return { name: bracketed[1] ?? "", port: bracketed[2] ?? null };

  const parts = /^([^:]+):(\d+)$/.exec(host);

  return parts === null ? { name: host.toLowerCase(), port: null } : { name: (parts[1] ?? "").toLowerCase(), port: parts[2] ?? null };
}

/**
 * `error` explained when it is a NETWORK_UNREACHABLE from a request: a
 * certificate the machine doesn't trust adds `details.reason:
 * "certificate"`, the NODE_EXTRA_CA_CERTS hint and `retryable: false`
 * (the same command fails the same way until the CA is set), and a
 * proxy the request to `details.host` went through adds `details.proxy`.
 * Any other error comes back as it was.
 */
export function explainNetworkError(error: AzineError, env: Record<string, string | undefined>): AzineError {
  if (error.code !== "NETWORK_UNREACHABLE") return error;

  const certificate = untrustedCertificate(error);
  const host = z.string().safeParse(error.details?.["host"]);
  const proxy = host.success ? proxyFor(host.data, env) : null;

  if (!certificate && proxy === null) return error;

  const details = { ...error.details, ...(certificate && { reason: "certificate" }), ...(proxy !== null && { proxy }) };

  return rebuilt(error, error.code, error.message, { details, cause: error.cause, retryable: certificate ? false : error.retryable, ...(certificate && { hint: certificateHint }) });
}
