// The parts of the Workers runtime this Worker uses, typed here rather
// than through @cloudflare/workers-types, so the Worker adds no package
// beyond wrangler and miniflare. Each shape follows
// Cloudflare's own API reference: D1's Worker API (d1/worker-api/), the
// Durable Object state and storage API (durable-objects/api/state/,
// durable-objects/api/sqlite-storage-api/, its alarms), and the Worker's
// handlers (workers/runtime-apis/handlers/fetch/ and scheduled/), all in
// cloudflare/cloudflare-docs, read 2026-12-07.

export type D1Value = string | number | null;

export type D1Result<Row> = { results: Row[] };

export interface D1PreparedStatement {
  bind(...values: D1Value[]): D1PreparedStatement;
  all<Row = Record<string, D1Value>>(): Promise<D1Result<Row>>;
  /** Runs a statement that returns no rows; `success` as D1 reports it. */
  run(): Promise<{ success: boolean }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  /** Runs the statements in one transaction; D1 counts the batch as one query against the per-invocation limit. */
  batch(statements: D1PreparedStatement[]): Promise<unknown[]>;
}

export interface SqlStorageCursor<Row> {
  toArray(): Row[];
}

export interface SqlStorage {
  exec<Row = Record<string, D1Value>>(query: string, ...bindings: D1Value[]): SqlStorageCursor<Row>;
}

export interface DurableObjectStorage {
  sql: SqlStorage;
  /** Deletes everything the object stored, its SQL tables included. */
  deleteAll(): Promise<void>;
  /** The alarm's time, in milliseconds since the epoch; null when none is set. */
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

export interface DurableObjectState {
  storage: DurableObjectStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

export interface DurableObjectStub {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

/** An object's ID: the same name always gives the same object. */
export interface DurableObjectId {
  toString(): string;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

export interface ScheduledController {
  scheduledTime: number;
  cron: string;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

/** The Worker's bindings (wrangler.jsonc). */
export type Env = {
  DB: D1Database;
  DAILY_USERS: DurableObjectNamespace;
  /** How long a salt lives, in seconds; one day when unset, never longer. */
  SALT_WINDOW_SECONDS?: string;
  /** The bearer token the summary route takes (a Worker secret); unset, the route refuses everyone. */
  SUMMARY_TOKEN?: string;
};
