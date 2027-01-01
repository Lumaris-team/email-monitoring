// Minimal types: this project does not install @cloudflare/workers-types.
declare module 'cloudflare:workers' {
  export class WorkerEntrypoint<Env = unknown> {
    protected ctx: { waitUntil(promise: Promise<unknown>): void };
    protected env: Env;
    constructor(ctx: unknown, env: Env);
  }
}
