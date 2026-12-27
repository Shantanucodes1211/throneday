import { loadConfig } from './config.ts';
import { migrate } from './db.ts';
import { buildApp } from './app.ts';

const cfg = loadConfig(process.env);
const { app, db, live, worker } = await buildApp(cfg, { logger: true });
if (!cfg.production) await migrate(db); // in production, run `npm run migrate` as a deploy step
await live.start();
worker.start();
await app.listen({ port: cfg.port, host: cfg.host });
console.log(`Throneday on ${cfg.publicOrigin} (payments: ${cfg.paymentsMode})`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => { app.close().then(() => process.exit(0), () => process.exit(1)); });
