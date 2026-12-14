#!/usr/bin/env node
// azine's npm launcher, the `azine` package's one
// script: it starts the azine binary from the platform package the package
// manager installed for this machine (`@azine/cli-<os>-<arch>`, `-musl` on a
// musl Linux), with the arguments, the terminal and the environment
// unchanged, plus AZINE_LAUNCHED_BY telling the binary how it was started.
// Plain JavaScript with no dependencies, for Node 18+ and Bun. There is no
// Node fallback: the binary is azine.
//
// Two failures happen before the binary runs, so the launcher reports them
// itself, as azine reports any error (packages/cli/src/envelope.ts): azine's
// envelope on stdout with --json, else a ✗ line and its hint on stderr; exit
// code 1. Their codes are in azine's list (packages/engine/src/errors.ts):
// - PLATFORM_UNSUPPORTED: no platform package is listed for this machine;
// - BINARY_MISSING: it is listed but isn't installed (optional dependencies
//   omitted, or a broken install).
"use strict";

const { spawn } = require("node:child_process");
const { existsSync } = require("node:fs");
const { constants } = require("node:os");
const { dirname, join } = require("node:path");

const releasesPage = "https://github.com/cemcevik/azine/releases";

/** musl or glibc on Linux, as esbuild and Biome tell: Node's (and Bun's) process report names glibc's runtime version only on glibc. */
function libc() {
  if (process.platform !== "linux") return null;

  let header;

  try {
    header = process.report === undefined ? undefined : process.report.getReport().header;
  } catch {
    header = undefined;
  }

  return header !== undefined && header.glibcVersionRuntime !== undefined ? "glibc" : "musl";
}

/**
 * The platforms azine is released for, as this package lists them: its
 * optional dependencies, one platform package each. Read from the package
 * itself, so the launcher never names a package its release doesn't hold.
 */
function supportedPlatforms() {
  let manifest;

  try {
    manifest = require("../package.json");
  } catch {
    manifest = {};
  }

  const prefix = "@azine/cli-";

  return Object.keys(manifest.optionalDependencies || {}).flatMap((name) => (name.startsWith(prefix) ? [name.slice(prefix.length)] : []));
}

/** `npx` when a one-off runner started the launcher (npm exec and bunx set npm_command=exec, pnpm dlx sets dlx), else `npm` (an installed azine). */
function launchedBy() {
  return process.env.npm_command === "exec" || process.env.npm_command === "dlx" ? "npx" : "npm";
}

/** "a, b and c" */
function listed(names) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/** The hint as azine prints it for a person: a capital and a full stop. */
function asSentence(hint) {
  const capitalised = /^(azine|az|azd)\b/.test(hint) ? hint : hint.charAt(0).toUpperCase() + hint.slice(1);

  return /[.!?)]$/.test(capitalised) ? capitalised : `${capitalised}.`;
}

/** Reports a failure as azine does and exits with azine's error exit code. */
function fail(code, message, hint, details) {
  if (process.argv.slice(2).includes("--json")) {
    process.stdout.write(`${JSON.stringify({ error: { code, message, hint, retryable: false, details } })}\n`);
  } else {
    const color = process.stderr.isTTY === true && (process.env.NO_COLOR || "") === "";
    const cross = color ? "\u001b[31m✗\u001b[39m" : "✗";

    process.stderr.write(`  ${cross} ${message} (${code})\n    → ${asSentence(hint)}\n`);
  }

  process.exit(1);
}

const binaryName = process.platform === "win32" ? "azine.exe" : "azine";
const platform = `${process.platform}-${process.arch}${libc() === "musl" ? "-musl" : ""}`;
const supported = supportedPlatforms();
const name = `@azine/cli-${platform}`;

if (!supported.includes(platform)) {
  fail("PLATFORM_UNSUPPORTED", `azine isn't released for ${platform}, only for ${listed(supported)}`, `run azine on one of the platforms the message names. See ${releasesPage}`, {
    platform: process.platform,
    arch: process.arch,
    libc: libc(),
    supported,
  });
}

const missingHint = "reinstall azine with its optional dependencies. --omit=optional and --no-optional skip the package that holds azine for this machine";

/** The binary's path, resolved from this file's own location so a linked layout (pnpm) finds it; null when the package or its binary isn't there. */
function binaryPath() {
  try {
    const binary = join(dirname(require.resolve(`${name}/package.json`)), binaryName);

    return existsSync(binary) ? binary : null;
  } catch {
    return null;
  }
}

const binary = binaryPath();

if (binary === null) fail("BINARY_MISSING", `azine's binary for this machine isn't installed: ${name} is missing`, missingHint, { package: name });

const child = spawn(binary, process.argv.slice(2), { stdio: "inherit", env: { ...process.env, AZINE_LAUNCHED_BY: launchedBy() } });

const forwarded = ["SIGINT", "SIGTERM", "SIGHUP"];
const survived = ["SIGUSR1", "SIGPIPE", "SIGXFSZ"];
const forward = (signal) => child.kill(signal);

for (const signal of forwarded) process.on(signal, forward);

child.on("error", (error) => fail("BINARY_MISSING", `azine's binary for this machine couldn't start: ${error.message}`, missingHint, { package: name }));

child.on("exit", (code, signal) => {
  for (const each of forwarded) process.off(each, forward);

  if (signal === null) process.exit(code === null ? 1 : code);

  // Ended by a signal: end the same way, so whoever started azine sees it.
  // Node keeps SIGUSR1 (its inspector) and ignores SIGPIPE and SIGXFSZ, so
  // killing itself by one of those would leave the launcher running: it
  // exits instead with the code a shell reports for that signal.
  if (!survived.includes(signal)) process.kill(process.pid, signal);

  process.exit(128 + (constants.signals[signal] || 0));
});
