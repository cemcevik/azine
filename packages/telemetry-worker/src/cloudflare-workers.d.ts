// The runtime's own module, as this Worker uses it (durable-objects/api/base/,
// cloudflare/cloudflare-docs, read 2026-12-07): the base class a Durable
// Object extends, which gives it `ctx` and `env`.
declare module "cloudflare:workers" {
  import type { DurableObjectState } from "./cloudflare.ts";

  export abstract class DurableObject<Env = unknown> {
    protected ctx: DurableObjectState;
    protected env: Env;
    constructor(ctx: DurableObjectState, env: Env);
  }
}
