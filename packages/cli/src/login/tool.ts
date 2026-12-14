import { AzineError } from "@azine/engine";
import { z } from "zod";

import { spawnTree, startedAs } from "../command.ts";
import { aadstsOf, needsInteraction } from "./entra.ts";
import { parseJson } from "./token.ts";

import type { Tree } from "../command.ts";

export type ToolResult = { exitCode: number; stdout: string; stderr: string };

// az, azd and gh answer within seconds; one that takes longer waits for something that won't come.
const toolTimeoutMs = 30_000;

/**
 * How a tool's run is made: the error code a tool that never answers is
 * (`AUTH_FAILED` for az and azd, Azure's sign-in; `GITHUB_LOGIN_REQUIRED`
 * for gh), its stdin when it reads one, and the wait (30 s; shorter in tests).
 */
export type ToolRun = { timeoutCode: "AUTH_FAILED" | "GITHUB_LOGIN_REQUIRED"; input?: string; timeoutMs?: number };

/**
 * Runs another tool (az, azd, gh) to completion; null when it isn't installed.
 * One that hasn't finished after 30 s is stopped, and is `run.timeoutCode`.
 */
export async function runTool(command: string[], env: Record<string, string | undefined>, run: ToolRun): Promise<ToolResult | null> {
  const { input, timeoutCode } = run;
  const timeoutMs = run.timeoutMs ?? toolTimeoutMs;
  const started = startedAs(command, env);

  if (started === null) return null;

  let tree: Tree<"ignore" | Uint8Array, "pipe", "pipe">;

  try {
    // Stopping it stops what it started too: az's launcher runs Python without exec, and a
    // Python left running would hold the pipes open and keep azine from exiting.
    tree = spawnTree(started, { env, stdin: input === undefined ? "ignore" : new TextEncoder().encode(input), stdout: "pipe", stderr: "pipe" });
  } catch {
    return null;
  }

  const { child, stop } = tree;

  const finished = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]).then(([stdout, stderr, exitCode]) => ({ exitCode, stdout, stderr }));
  const { promise: deadline, resolve } = Promise.withResolvers<null>();
  const timer = setTimeout(() => resolve(null), timeoutMs);
  const result = await Promise.race([finished, deadline]);

  clearTimeout(timer);

  if (result === null) {
    stop();

    throw new AzineError(timeoutCode, `${command[0] ?? "A tool"} gave no answer within ${timeoutMs / 1_000} s`, {
      hint: `run ${command.join(" ")} in a terminal to see what it waits for, then the same command again`,
    });
  }

  return result;
}

// What azd's --output json prints for its messages, errors among them.
const consoleMessage = z.object({ type: z.literal("consoleMessage"), data: z.object({ message: z.string() }) });

/** A tool's output as text: azd's JSON console messages unwrapped, other lines as they are. */
export function plainText(output: string): string {
  return output
    .split("\n")
    .map((line) => {
      const message = consoleMessage.safeParse(parseJson(line));

      return message.success ? message.data.data.message : line;
    })
    .join("\n");
}

/**
 * The host a tool couldn't reach, from its error text: az (Python's
 * `HTTPSConnectionPool(host='…'`) and azd (Go's `dial tcp: lookup …` or `dial tcp …:443`).
 */
function unreachableHostOf(output: string): string | undefined {
  return /HTTPSConnectionPool\(host='([^']+)'/.exec(output)?.[1] ?? /dial tcp:? (?:lookup )?\[?([\w.-]+)/.exec(output)?.[1];
}

/**
 * A tool's refusal to hand out a token: NETWORK_UNREACHABLE when it couldn't
 * reach Entra, MFA_REQUIRED when Entra wants a new MFA prompt, else
 * AUTH_FAILED with Entra's code, pointing to the tool's own login.
 */
export function toolRefusal(tool: "az" | "azd", output: string): AzineError {
  const text = plainText(output);
  const host = unreachableHostOf(text);

  if (host !== undefined) {
    return new AzineError("NETWORK_UNREACHABLE", `${tool} could not reach ${host} for a token`, { details: { host } });
  }

  const aadsts = aadstsOf(text);
  const line = text.split("\n").find((candidate) => candidate.includes("AADSTS")) ?? text.split("\n").find((candidate) => candidate.trim() !== "") ?? "";
  const relogin = tool === "az" ? "az login" : "azd auth login";
  const message = `${tool}'s sign-in was refused: ${line.replace(/^ERROR:\s*/, "").trim().slice(0, 400)}`;

  if (needsInteraction(aadsts)) {
    return new AzineError("MFA_REQUIRED", message, { hint: `ask your user to run ${relogin} in a terminal and complete the MFA prompt`, details: { aadsts } });
  }

  // A refused azd sign-in is never passed over for az's: signing out of azd is how the user picks az.
  const hint = tool === "az" ? "run az login to sign in again, then the same command" : "run azd auth login to sign in again, or azd auth logout to let azine use az, then the same command";

  return aadsts === undefined ? new AzineError("AUTH_FAILED", message, { hint }) : new AzineError("AUTH_FAILED", message, { hint, details: { aadsts } });
}
