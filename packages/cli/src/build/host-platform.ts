// A machine's operating system and CPU, as Node names them, and the two
// rules that follow from them: the `<platform>-<arch>` name Railpack's and
// mise's archives, azine's release targets and its npm platform packages
// are listed by, and a program's `.exe` on Windows. The npm launcher
// (`npm/azine.js`) runs as plain Node and keeps its own copy of the `.exe`
// rule, which a test pins to `programName`.

/** An operating system and CPU: `process.platform` and `process.arch`, or another machine's in a test. */
export type HostPlatform = { platform: NodeJS.Platform; arch: NodeJS.Architecture };

/** The platform and CPU a host names, each this process's where it names none. */
export function platformOf(given: Partial<HostPlatform> = {}): HostPlatform {
  return { platform: given.platform ?? process.platform, arch: given.arch ?? process.arch };
}

/** `<platform>-<arch>`, as `win32-x64`. */
export function platformKey({ platform, arch }: HostPlatform): string {
  return `${platform}-${arch}`;
}

/** A program's file name on a platform: `<name>.exe` on Windows, `<name>` elsewhere. */
export function programName(name: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? `${name}.exe` : name;
}
