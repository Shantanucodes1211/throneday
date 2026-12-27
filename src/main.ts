import { loadConfig } from './config.ts';
import { connect, migrate } from './db.ts';
import { ensureTestWebhook, refuseTestData } from './stripe-setup.ts';
import { buildApp } from './app.ts';

const cfg = loadConfig(process.env);
const setup = connect(cfg.databaseUrl);
if (!cfg.production) await migrate(setup); // in production, run `npm run migrate` as a deploy step
await refuseTestData(cfg, setup);
await ensureTestWebhook(cfg, setup);
await setup.end();
const { app, live, worker } = await buildApp(cfg, { logger: true });
await live.start();
worker.start();
await app.listen({ port: cfg.port, host: cfg.host });
console.log(`Throneday on ${cfg.publicOrigin} (payments: ${cfg.paymentsMode})`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { app.close().then(() => process.exit(0), () => process.exit(1)); });
