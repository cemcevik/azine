// What a .NET project's `.csproj` says of the folder it is in: a web server,
// a library other projects use, or a program. Read as text, never built.

import type { FolderFiles } from "./detect.ts";

/** The texts of the folder's `.csproj` files, their comments left out. */
export async function dotnetProjects(files: FolderFiles): Promise<string[]> {
  const names = (await files.list("")).filter((name) => name.toLowerCase().endsWith(".csproj"));

  return (await Promise.all(names.map((name) => files.readFile(name)))).map((text) => text.replace(/<!--[\s\S]*?-->/g, ""));
}

/** The SDKs a project names, without their versions: in `<Project Sdk="…">` or `<Import Sdk="…">`, several split by `;`, or in `<Sdk Name="…" />` (https://learn.microsoft.com/en-us/visualstudio/msbuild/how-to-use-project-sdk). */
function sdksOf(text: string): string[] {
  const named = [...text.matchAll(/<(?:Project|Import)\b[^>]*?\sSdk\s*=\s*["']([^"']*)["']|<Sdk\b[^>]*?\sName\s*=\s*["']([^"']*)["']/gi)];

  return named.flatMap((match) => (match[1] ?? match[2] ?? "").split(";")).map((sdk) => (sdk.split("/")[0] ?? "").trim().toLowerCase());
}

/** Whether the project is an ASP.NET Core one: it uses the web SDK (https://learn.microsoft.com/en-us/aspnet/core/razor-pages/web-sdk). */
export function usesWebSdk(text: string): boolean {
  return sdksOf(text).includes("microsoft.net.sdk.web");
}

/** Whether the project builds a library: the plain SDK alone, whose `OutputType` is `Library` unless the project sets another (https://learn.microsoft.com/en-us/dotnet/core/project-sdk/msbuild-props#outputtype). */
function buildsLibrary(text: string): boolean {
  const sdks = sdksOf(text);
  const outputs = [...text.matchAll(/<OutputType\b[^>]*>([^<]*)</gi)].map((match) => (match[1] ?? "").trim().toLowerCase());

  return sdks.length > 0 && sdks.every((sdk) => sdk === "microsoft.net.sdk") && outputs.every((output) => output === "library");
}

/**
 * Whether the project runs on .NET 8 or later, by its `TargetFramework`
 * (https://learn.microsoft.com/en-us/dotnet/standard/frameworks). One that
 * doesn't name it in a form azine reads (`$(…)`, another file sets it)
 * counts: no older .NET is supported any more.
 */
function runsOnNet8(text: string): boolean {
  const named = [...text.matchAll(/<TargetFrameworks?\b[^>]*>([^<]*)</gi)].flatMap((match) => (match[1] ?? "").split(";")).map((name) => name.trim());
  const read = named.filter((name) => name !== "" && !name.includes("$("));

  return read.length === 0 || read.some((name) => Number(/^net(\d+)\.\d/i.exec(name)?.[1] ?? 0) >= 8);
}

/** Whether the folder holds an ASP.NET Core project whose sign-in keys Container Apps can keep: one on .NET 8 or later. */
export async function isDotnetWebOnNet8(files: FolderFiles): Promise<boolean> {
  return (await dotnetProjects(files)).some((text) => usesWebSdk(text) && runsOnNet8(text));
}

/** Whether the folder holds an ASP.NET Core project, which is a web server whatever its Dockerfile says. */
export async function isDotnetWeb(files: FolderFiles): Promise<boolean> {
  return (await dotnetProjects(files)).some(usesWebSdk);
}

/** Whether all the folder holds to build is .NET libraries: none of `otherProjects`, the files other builds start from, and no `host.json`, which makes a library's project a Function App. */
export async function isDotnetLibrary(files: FolderFiles, otherProjects: readonly string[]): Promise<boolean> {
  const projects = await dotnetProjects(files);

  if (projects.length === 0 || !projects.every(buildsLibrary)) return false;

  for (const path of ["host.json", ...otherProjects]) {
    if (await files.isFile(path)) return false;
  }

  return true;
}
