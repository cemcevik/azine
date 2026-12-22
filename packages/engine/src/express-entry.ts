// Express on Azure Functions: which file starts an Express App, read as text
// and never run, whether it uses websockets, and the files azine adds to
// what it uploads for it. The entry file runs the App as it is, on the
// documented Node worker: it starts the App's own server on a local port
// and forwards each request of one HTTP function on `{*path}` to it. Never
// written to the developer's folder: the CLI puts the files in the zip.

import { z } from "zod";

import { bundleOf, compilesWith, conventionalEntries, functionFiles, httpFunctionSource, layoutOf, optionalString, outputOf, plainPath, readJson, scriptExtension, sourcesOf, toCookieSource, typeScriptExtension } from "./entry-files.ts";
import { withoutComments } from "./next-config.ts";
import { staysInFolder } from "./workspace.ts";

import type { AddedFile } from "./entry-files.ts";
import type { DetectorFiles } from "./vercel/matcher.ts";

/**
 * The file that starts the App, by path from its folder (a TypeScript
 * App's build output, or the file azine bundles its source into, never
 * `src/*.ts`): what the entry file imports; and the TypeScript source azine
 * bundles into it (`compile`), for an App whose build azine doesn't use.
 */
export type ExpressEntry = { module: string; compile?: string };

/**
 * What detection reads of an Express App for Functions: the file that
 * starts it (null when azine can't tell), and the websocket package it
 * depends on (null for none). The Functions host's HTTP proxy documents no
 * websockets, so such an App stays on Container Apps.
 */
export type ExpressDetection = { entry: ExpressEntry | null; websockets: string | null };

/** What `package.json` says of how the App starts and what it depends on; anything unreadable reads as unsaid. */
const manifestSchema = z.looseObject({
  main: optionalString,
  scripts: z.looseObject({ start: optionalString, build: optionalString }).optional().catch(undefined),
  dependencies: z.record(z.string(), z.string()).optional().catch(undefined),
  optionalDependencies: z.record(z.string(), z.string()).optional().catch(undefined),
});

/** The websocket packages, and Express's wrapper of `ws`, that keep an App on Container Apps. */
const websocketPackages = ["ws", "socket.io", "express-ws"];

/** An environment assignment before the command (`NODE_ENV=production node server.js`). */
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=\S*$/;

/** Shell syntax that makes a start script more than one plain command. */
const shellSyntax = /&&|\|\||[;|<>`]|\$\(/;

/** The programs a start script may run its file with: Node, or a TypeScript runner whose file azine bundles. */
const startPrograms = ["node", "tsx", "ts-node"];

/**
 * The file a start script runs when it is a plain `node <file>`, `tsx
 * <file>` or `ts-node <file>`, any environment assignments before it
 * allowed; null for anything else (another program, a flag, arguments
 * after the file, several commands), since the entry file imports one
 * module and passes nothing else on.
 */
function startFile(script: string): string | null {
  if (shellSyntax.test(script)) return null;

  const words = script.trim().split(/\s+/).filter((word) => !assignment.test(word));

  if (words.length !== 2 || !startPrograms.includes(words[0] ?? "") || words[1]?.startsWith("-") !== false) return null;

  return words[1];
}

/** A TypeScript source azine bundles: the entry imports the file it bundles it into. */
function bundled(source: string): ExpressEntry {
  return { module: bundleOf(source), compile: source };
}

/**
 * The module a path names, as Node or a TypeScript runner finds it: the
 * file itself (`bin/www` has no extension), else with `.js`, `.cjs`,
 * `.mjs`, then `.ts`, `.cts` or `.mts` added (`typeScriptModule`). For a `.js` path the folder doesn't hold yet, the TypeScript
 * source there: its build output when the App's build script calls a
 * compiler (Azure runs it before the App starts), else bundled. Null for a
 * path out of the folder or none of these.
 */
async function moduleAt(files: DetectorFiles, written: string, builds: boolean): Promise<ExpressEntry | null> {
  const path = plainPath(written);

  if (!staysInFolder(path)) return null;

  for (const extension of ["", ".js", ".cjs", ".mjs", ".ts", ".cts", ".mts"]) {
    const candidate = `${path}${extension}`;

    if (await files.isFile(candidate)) return typeScriptModule(files, candidate, builds);
  }

  if (!scriptExtension.test(path)) return null;

  const layout = await layoutOf(files);

  for (const source of sourcesOf(path, layout)) if (await files.isFile(source)) return builds ? { module: path } : bundled(source);

  return null;
}

/** The module a file the App runs names: a JavaScript file itself; a TypeScript one through its build output when the App's build script calls a compiler, else bundled. */
async function typeScriptModule(files: DetectorFiles, path: string, builds: boolean): Promise<ExpressEntry> {
  if (!typeScriptExtension.test(path)) return { module: path };

  return builds ? { module: outputOf(path, await layoutOf(files)) } : bundled(path);
}

/** A source that imports or requires express, as Vercel's builder checks a candidate (https://github.com/vercel/vercel/blob/1171826449869b98c484b5932583f70cace3f924/packages/express/src/build.ts). */
const importsExpress = /(?:from|require|import)\s*(?:\(\s*)?["']express["']/;

/** A source that starts a server: azine's bridge forwards to the server the App listens with. */
const listens = /\.listen\s*\(/;

/**
 * With no start script and no `main`, and no `index` as Railpack starts
 * it: the first of Vercel's candidates (`conventionalEntries`) that
 * imports express and calls `.listen(`. A file that only exports its app
 * isn't one: the bridge runs the App's own server, which nothing would start.
 */
async function conventionalEntry(files: DetectorFiles, builds: boolean): Promise<ExpressEntry | null> {
  for (const path of conventionalEntries) {
    if (!(await files.isFile(path))) continue;

    const text = withoutComments(await files.readFile(path));

    if (importsExpress.test(text) && listens.test(text)) return typeScriptModule(files, path, builds);
  }

  return null;
}

/**
 * The file that starts the App, in the order Railpack picks its start
 * command (Railpack's Node provider: the `start` script, else `node
 * <main>`, else `node index.js`), so both Targets run the same file: the
 * start script's file when it is a plain `node`, `tsx` or `ts-node
 * <file>`; with no start script, `main`; with neither, `index`, else the
 * first conventional file that starts a server (`conventionalEntry`).
 * Null when the start script is anything else or the file isn't there.
 */
async function findExpressEntry(files: DetectorFiles, manifest: z.infer<typeof manifestSchema> | null): Promise<ExpressEntry | null> {
  const builds = compilesWith(manifest?.scripts?.build);
  const start = manifest?.scripts?.start;
  const written = start !== undefined ? startFile(start) : (manifest?.main ?? null);

  if (written !== null) return moduleAt(files, written, builds);

  if (start !== undefined || manifest?.main !== undefined) return null;

  return (await moduleAt(files, "index", builds)) ?? conventionalEntry(files, builds);
}

/** What detection reads of an Express App for Functions (`ExpressDetection`). */
export async function detectExpress(files: DetectorFiles): Promise<ExpressDetection> {
  const manifest = await readJson(files, "package.json", manifestSchema);

  return { entry: await findExpressEntry(files, manifest), websockets: websocketPackages.find((name) => manifest?.dependencies?.[name] !== undefined || manifest?.optionalDependencies?.[name] !== undefined) ?? null };
}

/** How long requests wait, from the entry's start, for the App's server to listen; until it does, they are answered 502. */
const listenTimeoutSeconds = 30;

/**
 * The entry file. `@azure/functions` is imported by its default import (it
 * is CommonJS). Before the App is imported, the entry gives it a free
 * local port as `PORT`, `NODE_ENV=production` when unset (Functions sets
 * none, so Express would show its stack traces to visitors), and wraps
 * Node's server `listen`, so the App's server is found on whatever port it
 * opens (`app.listen(3000)` runs unchanged): the first whose request
 * handler is an Express app or that listens on `PORT`, else the first on a
 * TCP port, so a metrics or debug server a dependency starts first doesn't
 * get the requests. A server on a unix socket or pipe is one Functions
 * can't reach, and one `@azure/functions` starts isn't the App's: both are
 * skipped; a socket's path goes to the App's log, never to a visitor. An Express App that left
 * `trust proxy` off gets `loopback`, so it reads the public host and https
 * from the headers only the entry sends it. Requests go to the App with
 * node:http, which, unlike fetch, sends the original Host, takes any
 * request header and leaves the body as the App encoded it; redirects are
 * never followed. Hop-by-hop headers, the fixed ones and those a
 * `Connection` header names, stay on their hop both ways. Each Set-Cookie
 * goes back as a cookie object, since in `headers` the host keeps only the
 * last one (observed 2026-11-18).
 */
function entrySource(module: string): string {
  return `// Written by azine: Azure Functions hands every request to the Express App ${module} starts.
import functions from "@azure/functions";
import http from "node:http";
import net from "node:net";
import { Readable } from "node:stream";

const { app, HttpResponse } = functions;

/** A free local port, for $PORT. */
async function freePort() {
  const server = net.createServer();

  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));

  const { port } = server.address();

  await new Promise((resolve) => server.close(resolve));

  return port;
}

/** The port the entry gives the App as $PORT. */
const givenPort = await freePort();

process.env.PORT = String(givenPort);

// Functions sets no NODE_ENV (observed 2026-12-17), so Express would show its stack traces to visitors; an App that sets it keeps its own.
process.env.NODE_ENV ??= "production";

/** Whether a server's request handler is an Express app. */
function isExpress(handler) {
  return typeof handler?.set === "function" && typeof handler.get === "function" && typeof handler.enabled === "function";
}

/** An Express App that left trust proxy off trusts this entry, its only client, over loopback. */
function trustBridge(handler) {
  if (handler.get("trust proxy") === false) handler.set("trust proxy", "loopback");
}

/** The port of the first server listening whose handler is an Express app or whose port is $PORT: the one that gets the requests. */
let preferred = null;

/** The port of the first other server listening on a TCP port: it gets the requests while no preferred one listens. */
let firstOnPort = null;

/** Whether the App listened on a unix socket or pipe, for the 502 that says no server listens on a port. */
let listenedOnSocket = false;

let onListening;

/** Settles once a server listens on a TCP port. */
const listening = new Promise((resolve) => {
  onListening = resolve;
});

const listen = net.Server.prototype.listen;

net.Server.prototype.listen = function (...args) {
  if (!new Error().stack?.includes("@azure/functions")) {
    this.once("listening", () => {
      const address = this.address();

      // The path goes to the App's log, not to visitors: the 502 says only that it is a socket.
      if (typeof address === "string") {
        listenedOnSocket = true;
        console.error(\`azine: the app listens on \${address}, a unix socket Azure Functions can't reach; it should listen on process.env.PORT\`);
      }

      if (typeof address !== "object" || address === null || preferred !== null) return;

      const handler = this.listeners("request")[0];

      if (isExpress(handler) || address.port === givenPort) {
        preferred = address.port;
        net.Server.prototype.listen = listen;

        if (isExpress(handler)) trustBridge(handler);
      } else {
        firstOnPort ??= address.port;
      }

      onListening();
    });
  }

  return listen.apply(this, args);
};

await import("./${module}");

/** The port that gets the requests, read for each one, so a server that starts late gets those after it; null while none listens on a port. */
const appPort = () => preferred ?? firstOnPort;

/** Settles once a server listens on a TCP port, or once the wait is over. */
const ready = Promise.race([listening, new Promise((resolve) => setTimeout(resolve, ${String(listenTimeoutSeconds * 1000)}).unref())]);

${toCookieSource}

/** Headers that describe the hop rather than the request; expect too, since the entry has the whole body to send. */
const hopHeaders = new Set(["connection", "keep-alive", "transfer-encoding", "upgrade", "proxy-connection", "te", "trailer", "expect"]);

/** The headers a Connection header names, hop-by-hop as the fixed ones are (RFC 9110, section 7.6.1). */
function connectionNamed(connection) {
  return new Set((connection ?? "").split(",").map((name) => name.trim().toLowerCase()).filter((name) => name !== ""));
}

/** X-Forwarded-For without ports: Azure's front end sends ip:port (observed 2026-12-17), which Express would give as req.ip. */
function withoutPorts(forwardedFor) {
  return forwardedFor
    .split(",")
    .map((hop) => {
      const address = hop.trim();
      const bracketed = /^\\[([^\\]]+)\\](?::\\d+)?$/.exec(address);

      if (bracketed !== null) return bracketed[1];

      return /^[^:]+:\\d+$/.test(address) ? address.slice(0, address.lastIndexOf(":")) : address;
    })
    .join(", ");
}

/**
 * The App's answer to one request, as node:http gives it. No timeout of its
 * own: Azure ends an HTTP-triggered function's request at 230 s on every
 * plan (https://learn.microsoft.com/azure/azure-functions/functions-scale#timeout,
 * read 2026-12-19), so one here could only answer 502 where Azure would time
 * out, or cut a slow streamed answer short.
 */
function forward(port, method, path, headers, body) {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ host: "127.0.0.1", port, method, path, headers }, resolve);

    outgoing.once("error", reject);

    if (body === null) outgoing.end();
    else Readable.fromWeb(body).once("error", (error) => outgoing.destroy(error)).pipe(outgoing);
  });
}

${httpFunctionSource(`    if (appPort() === null) await ready;

    const port = appPort();

    if (port === null && listenedOnSocket) return new HttpResponse({ status: 502, body: "azine: the app listens only on a unix socket, which Azure Functions can't reach, and on no port within ${String(listenTimeoutSeconds)} s. It should listen on process.env.PORT.\\n" });

    if (port === null) return new HttpResponse({ status: 502, body: "azine: the app started no server within ${String(listenTimeoutSeconds)} s. It should listen on process.env.PORT.\\n" });

    const url = new URL(request.url);
    const headers = {};
    const requestHopNames = connectionNamed(request.headers.get("connection"));

    for (const [name, value] of request.headers) if (!hopHeaders.has(name) && !requestHopNames.has(name)) headers[name] = value;

    if (headers["x-forwarded-for"] !== undefined) headers["x-forwarded-for"] = withoutPorts(headers["x-forwarded-for"]);

    headers.host = url.host;
    headers["x-forwarded-host"] = url.host;
    headers["x-forwarded-proto"] = url.protocol.slice(0, -1);

    const bodyless = request.method === "GET" || request.method === "HEAD" || request.body === null;

    // A body left out goes without its length too, or the App would wait for it.
    if (bodyless) delete headers["content-length"];

    let response;

    try {
      response = await forward(port, request.method, \`\${url.pathname}\${url.search}\`, headers, bodyless ? null : request.body);
    } catch (error) {
      return new HttpResponse({ status: 502, body: \`azine: the app did not answer: \${error.message}\\n\` });
    }

    const answer = new Headers();
    const answerHopNames = connectionNamed(response.headers.connection);

    for (let at = 0; at < response.rawHeaders.length; at += 2) {
      const name = response.rawHeaders[at].toLowerCase();

      if (!hopHeaders.has(name) && !answerHopNames.has(name) && name !== "set-cookie") answer.append(name, response.rawHeaders[at + 1]);
    }

    const cookies = [response.headers["set-cookie"] ?? []].flat().map(toCookie);
    const empty = request.method === "HEAD" || response.statusCode === 204 || response.statusCode === 304;

    if (empty) response.resume();

    return new HttpResponse({ status: response.statusCode, headers: answer, cookies, body: empty ? null : Readable.toWeb(response) });`)}`;
}

/** The files azine adds to an Express App's upload for Functions: the entry file importing the file that starts it, `host.json` and `package.json` (`functionFiles`). */
export function expressFunctionFiles(packageJson: string, entry: ExpressEntry): AddedFile[] {
  return functionFiles(packageJson, entrySource(entry.module), entry.compile !== undefined);
}
