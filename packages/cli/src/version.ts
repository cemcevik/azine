import cliPackage from "../package.json" with { type: "json" };

/** The version a release build is named after, set by `build.ts` for the release script; absent in every other build and run. */
declare global {
  var AZINE_RELEASE_VERSION: string | undefined;
}

/**
 * azine's version: `version` in
 * `packages/cli/package.json`, or the release's when the release script
 * built this binary (a run's prerelease is `<version>-dev.<n>`). Semver:
 * the release is tagged `v<azineVersion>`, and `ci init`'s workflow pins it.
 */
export const azineVersion: string = globalThis.AZINE_RELEASE_VERSION ?? cliPackage.version;

/** The version the release script built this binary as; null in a build from source or a test's run, neither of which is a release. */
export const releaseVersion: string | null = globalThis.AZINE_RELEASE_VERSION ?? null;
