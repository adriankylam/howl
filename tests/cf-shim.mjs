// Lets Node load the Worker: "cloudflare:workers" only exists inside the Workers runtime,
// so tests get stand-ins for DurableObject and WorkerEntrypoint.
// Used as: node --import ./tests/cf-shim.mjs --test ...
import { register } from 'node:module';

const stub = 'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }';
register(`data:text/javascript,${encodeURIComponent(`
export async function resolve(specifier, context, next) {
  if (specifier === 'cloudflare:workers') return { url: 'data:text/javascript,${encodeURIComponent(stub)}', shortCircuit: true };
  return next(specifier, context);
}`)}`);
