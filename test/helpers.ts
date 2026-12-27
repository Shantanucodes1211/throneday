import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { loadConfig, TERMS_VERSION } from '../src/config.ts';
import { connect, migrate, setClockOffset } from '../src/db.ts';
import { buildApp } from '../src/app.ts';
import type { Site } from '../src/sitefetch.ts';
import type { Classifier } from '../src/matching.ts';

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const MINUTE = 60_000;
// Each test file gets its own database, so files can run in parallel.
const file = basename(process.argv[1] ?? 'x').split('.')[0]!.replace(/\W/g, '');
const SERVER = process.env.TEST_DATABASE_SERVER ?? 'postgres://throneday:throneday@localhost:5432';
export const DB_URL = `${SERVER}/throneday_${file}_test`;
export async function createDatabase() {
  const c = connect(`${SERVER}/postgres`);
  try { await c.query(`create database throneday_${file}_test`); } catch (e: any) { if (e.code !== '42P04') throw e; } finally { await c.end(); }
}
export const ORIGIN = 'http://localhost:3000';
export const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/140 Safari/537.36';

export async function world(opts: { ai?: Classifier | null; env?: Record<string, string>; start?: string; fetchPage?: () => Promise<Site> } = {}) {
  await createDatabase();
  const admin = connect(DB_URL);
  await admin.query('drop schema public cascade; create schema public');
  await migrate(admin);
  await admin.end();
  // Every test starts on a fixed Monday at noon in Berlin, so none depends on when it is run.
  let offset = Date.parse(opts.start ?? '2027-01-11T11:00:00Z') - Date.now();
  setClockOffset(offset);

  const mails: { to: string; subject: string; text: string }[] = [];
  const cfg = loadConfig({ DATABASE_URL: DB_URL, PUBLIC_ORIGIN: ORIGIN, RATE_LIMITS: 'off', TRUST_PROXY_HOPS: '1', REVIEW_ADS: 'first', ...opts.env });
  const built = await buildApp(cfg, { ai: opts.ai ?? null, fetchPage: opts.fetchPage ?? (async () => ({ text: 'stub page', name: 'Read From Site', description: 'Read from the website itself.' })), mailer: { async send(to, subject, text) { mails.push({ to, subject, text }); } } });
  const { app, db, sandbox } = built;

  const call = async (method: 'GET' | 'POST', url: string, cookie = '', payload?: object, headers: Record<string, string> = {}) => {
    const r = await app.inject({ method, url, headers: { cookie, origin: cfg.publicOrigin, 'user-agent': UA, ...headers }, ...(method === 'POST' ? { payload: payload ?? {} } : {}) });
    const json = r.headers['content-type']?.toString().includes('json') ? r.json() : null;
    return { status: r.statusCode, json, headers: r.headers, body: r.body };
  };

  let n = 0;
  async function account(isAdmin = false) {
    const email = `user${++n}@mail.test.dev`;
    const r = await call('POST', '/api/register', '', { email, password: 'correct horse battery', ...(cfg.adminSetupCode ? { code: cfg.adminSetupCode } : {}) });
    if (r.status !== 200) throw new Error(r.body);
    const cookie = String(r.headers['set-cookie']).split(';')[0]!;
    const id = (await db.query('update advertisers set is_admin = $2, email_verified_at = now() where email = $1 returning id', [email, isAdmin])).rows[0].id as string;
    return { email, cookie, id };
  }
  const boss = await account(true);

  type Biz = Awaited<ReturnType<typeof business>>;
  async function business(name: string, o: { categories?: string[]; approve?: boolean; description?: string } = {}) {
    const owner = await account();
    const { rows } = await db.query('insert into businesses (advertiser_id, name, url, description) values ($1, $2, $3, $4) returning id',
      [owner.id, name, `https://${name.toLowerCase().replace(/\W/g, '')}.com/`, o.description ?? `${name} sells good things.`]);
    const b = { ...owner, businessId: rows[0].id as string, name };
    if (o.approve !== false) await review(b, 'approve', o.categories);
    return b;
  }
  const review = (b: { businessId: string }, decision: string, categories = ['software']) =>
    call('POST', `/api/admin/businesses/${b.businessId}/review`, boss.cookie, { decision, categories: decision === 'approve' ? categories : [], note: '' });

  const bid = async (b: Biz, euros: number, o: { kind?: string; target?: string; fallback?: string; key?: string; day?: string } = {}) =>
    call('POST', '/api/bids', b.cookie, {
      businessId: b.businessId, day: o.day ?? (await board()).tomorrow.day, kind: o.kind ?? 'initial', amountCents: euros * 100, target: o.target ?? 'any', fallback: o.fallback ?? 'keep',
      acceptTerms: true, termsVersion: TERMS_VERSION, idempotencyKey: o.key ?? randomUUID(),
    });
  /** What the front page does: a link and an amount, no account. */
  const start = async (url: string, euros: number, o: { cookie?: string; missed?: string; day?: string } = {}) => {
    const r = await call('POST', '/api/start', o.cookie ?? '', { url, totalCents: euros * 100, day: o.day ?? (await board()).tomorrow.day, missed: o.missed ?? 'keep', acceptTerms: true, termsVersion: TERMS_VERSION, idempotencyKey: randomUUID() });
    return { ...r, cookie: r.headers['set-cookie'] ? String(r.headers['set-cookie']).split(';')[0]! : o.cookie ?? '' };
  };
  async function webhook(type: string, object: Record<string, unknown>, id?: string) {
    const { body, signature } = sandbox!.sign(type, object, id);
    return rawWebhook(body, signature);
  }
  const rawWebhook = async (body: string, signature: string) => {
    const r = await app.inject({ method: 'POST', url: '/webhooks/payments', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, payload: body });
    return { status: r.statusCode, outcome: r.json().outcome as string | undefined };
  };
  const paid = (paymentId: string, euros: number, eventId?: string) => webhook('checkout.session.completed', sandbox!.paid(paymentId, euros * 100), eventId);
  /** Bids and pays in one step. */
  async function pay(b: Biz, euros: number, o: Parameters<typeof bid>[2] = {}) {
    const r = await bid(b, euros, o);
    if (r.status !== 200) throw new Error(`bid refused: ${r.body}`);
    const w = await paid(r.json.paymentId, euros);
    return { paymentId: r.json.paymentId as string, outcome: w.outcome };
  }
  const board = async () => (await call('GET', '/api/live')).json;
  /** Who is being shown today, and who is in the running for tomorrow. */
  const shown = async () => (await board()).today.campaigns.map((c: any) => c.name);
  const names = async () => (await board()).tomorrow.campaigns.map((c: any) => c.name);
  const campaign = async (b: Biz) => (await db.query('select * from campaigns where business_id = $1 order by created_at desc limit 1', [b.businessId])).rows[0];
  const payment = async (id: string) => (await db.query('select * from payments where id = $1', [id])).rows[0];
  const notices = async (b: { id: string }) => (await db.query('select type from notifications where advertiser_id = $1 order by id', [b.id])).rows.map((r) => r.type as string);

  return {
    ...built, cfg, call, account, boss, business, review, bid, start, paid, pay, webhook, rawWebhook, board, shown, names, campaign, payment, notices, mails,
    advance(ms: number) { offset += ms; setClockOffset(offset); },
    /** Moves the clock to a moment, given in UTC. */
    goTo(iso: string) { offset = Date.parse(iso) - Date.now(); setClockOffset(offset); },
    async close() { await app.close(); setClockOffset(0); },
  };
}
export type World = Awaited<ReturnType<typeof world>>;
