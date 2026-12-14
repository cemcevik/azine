// The platforms azine is released for, shared by build.ts
// and release.ts: each one's name (Node's `process.platform`-`process.arch`,
// `-musl` for a musl Linux, as the npm platform packages are named), Bun's
// compile target, the release asset's file name, and where the release
// script runs the build once before releasing it.

import { platformKey, programName } from "./src/build/host-platform.ts";

import type { HostPlatform } from "./src/build/host-platform.ts";

/** A Docker image the release runs a Linux build's `--help` in, on the platform Docker gives it (amd64 is emulated on the arm64 dev container). */
export type LinuxMachine = { platform: "linux/amd64" | "linux/arm64"; image: string };

export type ReleaseTarget = {
  /** `<os>-<arch>[-musl]`, as `process.platform` and `process.arch` name them. */
  name: string;
  /** The operating system and CPU it runs on. */
  host: HostPlatform;
  /** A musl Linux's build, not glibc's. */
  musl: boolean;
  /** Bun's `--target` for it. */
  bun: Bun.Build.CompileTarget;
  /** The release asset, as azine-action asks for it: `azine-<name>`, `.exe` on Windows. */
  binary: string;
  /** Where the release runs it once; null for macOS and Windows, which Platform tests run on the release's draft (.github/workflows/platform-tests.yml). */
  linuxRun: LinuxMachine | null;
  /**
   * The release's gzipped copy, `<binary>.gz`, for the glibc Linux builds
   * azine-action installs (CI downloads the binary on every run, and gzip
   * halves it); null for the others. SHA256SUMS lists the
   * binary, which the action checks once unpacked.
   */
  gzipped: string | null;
};

/** A glibc Linux, the one the release runs its linux-x64 build on. */
const debian = "debian:bookworm-slim";

/**
 * A musl Linux: Node's Alpine image, not bare Alpine, because Bun's musl
 * runtime links libstdc++ and libgcc, which bare Alpine lacks and Node's
 * Alpine image has (`npx azine` runs in `node:22-alpine`).
 */
const alpine = "node:22-alpine";

/** One target: built for `host`, a musl Linux's when `musl` is set. */
function target(host: HostPlatform, bun: Bun.Build.CompileTarget, linuxRun: LinuxMachine | null, musl = false): ReleaseTarget {
  const name = `${platformKey(host)}${musl ? "-musl" : ""}`;
  const binary = programName(`azine-${name}`, host.platform);

  return { name, host, musl, bun, binary, linuxRun, gzipped: name === "linux-x64" || name === "linux-arm64" ? `${binary}.gz` : null };
}

/** The eight release targets, in the order the release builds and lists them. */
export const releaseTargets: readonly ReleaseTarget[] = [
  target({ platform: "linux", arch: "x64" }, "bun-linux-x64", { platform: "linux/amd64", image: debian }),
  target({ platform: "linux", arch: "arm64" }, "bun-linux-arm64", { platform: "linux/arm64", image: debian }),
  target({ platform: "linux", arch: "x64" }, "bun-linux-x64-musl", { platform: "linux/amd64", image: alpine }, true),
  target({ platform: "linux", arch: "arm64" }, "bun-linux-arm64-musl", { platform: "linux/arm64", image: alpine }, true),
  target({ platform: "darwin", arch: "x64" }, "bun-darwin-x64", null),
  target({ platform: "darwin", arch: "arm64" }, "bun-darwin-arm64", null),
  target({ platform: "win32", arch: "x64" }, "bun-windows-x64", null),
  target({ platform: "win32", arch: "arm64" }, "bun-windows-arm64", null),
];

/** The target named `name`, or undefined. */
export function releaseTarget(name: string): ReleaseTarget | undefined {
  return releaseTargets.find((each) => each.name === name);
}
