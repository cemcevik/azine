// A size as every screen says one; a count with its noun is the engine's `plural`.

/** A size as people read it: `612 MB`, `210 KB`. */
export function sizeOf(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${Math.round(bytes / 1024 / 1024)} MB`;

  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
