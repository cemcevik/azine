// Times as azine prints them: elapsed, never an estimate.

/** `12s`, `3m 05s`: how long something took. */
export function duration(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));

  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`;
}

/** `41 s`, `3 min 5 s`, `2 h 10 min`: how long a job's run took or has gone on (`job run`, `status`'s row), and a deploy's wait for its next try. */
export function runLength(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));

  if (seconds < 60) return `${seconds} s`;

  if (seconds < 3600) return `${Math.floor(seconds / 60)} min${seconds % 60 === 0 ? "" : ` ${seconds % 60} s`}`;

  const minutes = Math.floor(seconds / 60);

  return `${Math.floor(minutes / 60)} h${minutes % 60 === 0 ? "" : ` ${minutes % 60} min`}`;
}

/** `5 s ago`, `9 h ago`: how long before `now` a time was. */
export function ago(time: string, now: number): string {
  const seconds = Math.max(0, Math.round((now - Date.parse(time)) / 1000));

  if (seconds < 60) return `${seconds} s ago`;

  if (seconds < 3600) return `${Math.floor(seconds / 60)} min ago`;

  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} h ago`;

  return `${Math.floor(seconds / 86_400)} d ago`;
}
