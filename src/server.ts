import { buildApp } from './app.ts';
import { config } from './config.ts';
import { closeDb } from './db/client.ts';

const app = await buildApp();
await app.listen({ port: config.PORT, host: '0.0.0.0' });

// The HTTP server stops first, so no request can reach a pool that has already closed.
async function shutdown(signal: NodeJS.Signals): Promise<void> {
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    await closeDb();
    process.exit(0);
  } catch (error) {
    // Name and code only: a message can carry connection details.
    const { code } = (error ?? {}) as { code?: unknown };
    app.log.error({ name: error instanceof Error ? error.name : typeof error, code }, 'shutdown failed');
    process.exit(1);
  }
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => void shutdown(signal));
}
