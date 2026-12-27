import { loadConfig } from './config.ts';
import { connect, migrate } from './db.ts';

const [command, arg] = process.argv.slice(2);
const db = connect(loadConfig(process.env).databaseUrl);
try {
  if (command === 'migrate') { await migrate(db); console.log('Database is up to date.'); }
  else if (command === 'make-admin' && arg) {
    const r = await db.query('update advertisers set is_admin = true where lower(email) = lower($1)', [arg]);
    if (!r.rowCount) throw new Error('No account with that email. Register it on the site first.');
    console.log('Done.');
  } else { console.error('Usage: npm run migrate | npm run make-admin -- <email>'); process.exitCode = 1; }
} catch (e) { console.error((e as Error).message); process.exitCode = 1; } finally { await db.end(); }
