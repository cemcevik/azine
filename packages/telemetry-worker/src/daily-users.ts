// Daily users without an ID.
// One Durable Object holds the current window's random salt and the hashes
// of salt + IP + OS + CPU seen in it, in its own SQLite storage: an idle
// object is evicted from memory, so memory alone would reroll the salt
// mid-window. An alarm at the window's end writes the number of distinct
// hashes to D1 and deletes the salt and every hash, so no one, the
// maintainer included, can tie a machine's hash to it afterwards, nor
// across windows. The IP reaches this object in a request body only: it is
// hashed, never stored or logged.
//
// Free plan: SQLite-backed objects only, 100,000 requests and 13,000 GB-s
// a day, and their storage's 5 million rows read and 100,000 written a
// day; over any of them "further operations of that type will fail with
// an error", never a bill (durable-objects/platform/pricing.mdx and its
// durable-objects-pricing partial, cloudflare/cloudflare-docs, read
// 2026-12-07).

import { DurableObject } from "cloudflare:workers";

import type { Env } from "./cloudflare.ts";

/** A day, the salt window's default and its longest: a machine can't be followed from one day to the next. */
const maxWindowSeconds = 86_400;

/** The salt window: `SALT_WINDOW_SECONDS` when it is a whole number from 1 to a day, else a day. */
function windowSeconds(env: Pick<Env, "SALT_WINDOW_SECONDS">): number {
  const seconds = Number(env.SALT_WINDOW_SECONDS);

  return Number.isInteger(seconds) && seconds >= 1 && seconds <= maxWindowSeconds ? seconds : maxWindowSeconds;
}

/** One machine's run, as the Worker hands it over: never stored. */
export type Seen = { ip: string; os: string; cpu: string; dev: boolean };

/** The current window's count so far. */
export type WindowCount = { windowStart: string; windowSeconds: number; users: number; usersWithDev: number };

function hex(bytes: ArrayBuffer | Uint8Array): string {
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function hashOf(salt: string, seen: Seen): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode([salt, seen.ip, seen.os, seen.cpu].join("\n"))));
}

/** The window (one row: its start and salt) and its hashes; `released` 1 when the machine sent an event from a public release (0.1.0 or later, no prerelease). */
const schema = [
  "CREATE TABLE IF NOT EXISTS salt_window (start INTEGER NOT NULL, salt TEXT NOT NULL)",
  "CREATE TABLE IF NOT EXISTS seen (hash TEXT PRIMARY KEY, released INTEGER NOT NULL) WITHOUT ROWID",
];

export class DailyUsers extends DurableObject<Env> {
  async fetch(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/seen" && request.method === "POST") {
      // SAFETY: only this Worker's fetch handler reaches the object, and it posts a Seen (index.ts).
      const seen = (await request.json()) as Seen;

      await this.ctx.blockConcurrencyWhile(() => this.#add(seen, this.now()));

      return new Response(null, { status: 204 });
    }

    if (pathname === "/count" && request.method === "GET") return Response.json(this.#count(this.now()));

    return new Response("not found", { status: 404 });
  }

  /** The window's end: its count goes to D1, its salt and hashes are deleted. */
  async alarm(): Promise<void> {
    await this.ctx.blockConcurrencyWhile(() => this.#close(this.now()));
  }

  /** The time windows are told by: the wall clock. A test's subclass sets its own, so no test waits for a window to end. */
  protected now(): number {
    return Date.now();
  }

  #length(): number {
    return windowSeconds(this.env) * 1000;
  }

  /** The start of the window `now` is in. */
  #windowStart(now: number): number {
    return Math.floor(now / this.#length()) * this.#length();
  }

  /** The stored window, if any; the tables made on first use (deleteAll takes them with it). */
  #stored(): { start: number; salt: string } | undefined {
    const sql = this.ctx.storage.sql;

    for (const statement of schema) sql.exec(statement);

    return sql.exec<{ start: number; salt: string }>("SELECT start, salt FROM salt_window").toArray()[0];
  }

  async #add(seen: Seen, now: number): Promise<void> {
    const sql = this.ctx.storage.sql;
    const start = this.#windowStart(now);
    let window = this.#stored();

    // A window whose alarm hasn't run yet is closed first, so two windows never share a salt.
    if (window !== undefined && window.start !== start) {
      await this.#close(now);
      window = this.#stored();
    }

    if (window === undefined) {
      window = { start, salt: hex(crypto.getRandomValues(new Uint8Array(32))) };
      sql.exec("INSERT INTO salt_window (start, salt) VALUES (?, ?)", window.start, window.salt);
      await this.ctx.storage.setAlarm(start + this.#length());
    }

    const hash = await hashOf(window.salt, seen);

    sql.exec("INSERT INTO seen (hash, released) VALUES (?, ?) ON CONFLICT (hash) DO UPDATE SET released = 1 WHERE excluded.released = 1 AND released = 0", hash, seen.dev ? 0 : 1);
  }

  #count(now: number): WindowCount {
    const window = this.#stored();
    const counts = this.ctx.storage.sql.exec<{ users: number; usersWithDev: number }>("SELECT coalesce(SUM(released), 0) AS users, COUNT(*) AS usersWithDev FROM seen").toArray()[0];

    return {
      windowStart: new Date(window?.start ?? this.#windowStart(now)).toISOString(),
      windowSeconds: windowSeconds(this.env),
      users: counts?.users ?? 0,
      usersWithDev: counts?.usersWithDev ?? 0,
    };
  }

  /** Writes the stored window's count to D1 and deletes everything, once the window has ended; an early alarm is set again. */
  async #close(now: number): Promise<void> {
    const window = this.#stored();

    if (window !== undefined && now < window.start + this.#length()) {
      await this.ctx.storage.setAlarm(window.start + this.#length());

      return;
    }

    if (window !== undefined) {
      const count = this.#count(now);

      await this.env.DB.prepare(
        "INSERT INTO daily_users (window_start, window_seconds, users, users_with_dev) VALUES (?1, ?2, ?3, ?4) ON CONFLICT (window_start) DO UPDATE SET window_seconds = excluded.window_seconds, users = excluded.users, users_with_dev = excluded.users_with_dev",
      )
        .bind(count.windowStart, count.windowSeconds, count.users, count.usersWithDev)
        .run();
    }

    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }
}
