// azine's telemetry Worker. Its one write route takes a command's event: parsed with the shared
// strict schema the CLI builds it with, so an unknown field, an unknown
// value or a free string is a 400 and nothing is stored (an older azine's
// boolean `firstRun` is dropped before the parse, events.ts); a valid
// one is stored (204, no body) and its machine counted for the day,
// without its IP being stored or logged (daily-users.ts). A read-only
// summary route answers the maintainer behind a bearer token; a daily cron
// rolls ended days into counts and deletes raw events after 30 days.
//
// Its answers are what the tests' stand-in imitates; this package's tests
// settle them.

import { isPublicVersion } from "@azine/engine";
import { eventPath } from "@azine/telemetry-event";

import type { Env, ExecutionContext, ScheduledController } from "./cloudflare.ts";
import type { Seen, WindowCount } from "./daily-users.ts";
import { readEvent, rollUp, storeEvent } from "./events.ts";
import { counter, defaultDays, isSummarySpan, maxDays, summaryPath } from "./routes.ts";
import { summarize } from "./summary.ts";

export { DailyUsers } from "./daily-users.ts";

async function digest(text: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

/** The request carries the summary token: compared as digests, byte by byte to the end, so the time taken tells nothing. */
async function isMaintainer(request: Request, env: Env): Promise<boolean> {
  const token = env.SUMMARY_TOKEN ?? "";
  const given = request.headers.get("authorization") ?? "";

  if (token === "" || !given.startsWith("Bearer ")) return false;

  const [expected, actual] = await Promise.all([digest(token), digest(given.slice("Bearer ".length))]);

  return expected.reduce((difference, byte, index) => difference | (byte ^ (actual[index] ?? 0)), 0) === 0;
}

async function acceptEvent(request: Request, env: Env): Promise<Response> {
  const event = await readEvent(request);

  if (event === undefined) return new Response("invalid event", { status: 400 });

  // A test event: from a version before 0.1.0, or a prerelease; stored and counted apart.
  const dev = !isPublicVersion(event.version);

  await storeEvent(env.DB, event, dev, Date.now());

  // Cloudflare sets CF-Connecting-IP to the client's address on every request it serves (fundamentals/reference/http-headers/).
  const ip = request.headers.get("cf-connecting-ip");

  // An INTERNAL_ERROR event names no OS or CPU, so its machine isn't counted: it would hash apart from its own other events.
  if (ip !== null && "os" in event) {
    const seen: Seen = { ip, os: event.os, cpu: event.cpu, dev };

    try {
      await counter(env).fetch("https://daily-users/seen", { method: "POST", body: JSON.stringify(seen) });
    } catch {
      // The event is stored; a count that failed (the free plan's daily limit) loses this machine for the day, never the event.
    }
  }

  return new Response(null, { status: 204 });
}

async function answerSummary(request: Request, env: Env): Promise<Response> {
  if (!(await isMaintainer(request, env))) return new Response("unauthorized", { status: 401, headers: { "www-authenticate": "Bearer" } });

  const query = new URL(request.url).searchParams;
  const days = Number(query.get("days") ?? defaultDays);

  if (!isSummarySpan(days)) return new Response(`days is a whole number from 1 to ${maxDays}`, { status: 400 });

  return Response.json(await summarize(env.DB, await currentCount(env), { days, includeDev: query.get("includeDev") === "1" }, Date.now()));
}

/** The current window's count so far; null when the count fails (the free plan's daily limit), so the rest of the summary still answers. */
async function currentCount(env: Env): Promise<WindowCount | null> {
  try {
    const answer = await counter(env).fetch("https://daily-users/count");

    // SAFETY: the DailyUsers object answers /count with a WindowCount (daily-users.ts).
    return answer.ok ? ((await answer.json()) as WindowCount) : null;
  } catch {
    return null;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === eventPath) return request.method === "POST" ? acceptEvent(request, env) : new Response("method not allowed", { status: 405, headers: { allow: "POST" } });

    if (pathname === summaryPath) return request.method === "GET" ? answerSummary(request, env) : new Response("method not allowed", { status: 405, headers: { allow: "GET" } });

    return new Response("not found", { status: 404 });
  },

  async scheduled(controller: ScheduledController, env: Env, context: ExecutionContext): Promise<void> {
    context.waitUntil(rollUp(env.DB, controller.scheduledTime));
  },
};
