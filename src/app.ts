import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Config } from './config.ts';
import { MAX_PAYMENT_CENTS, TERMS_VERSION } from './config.ts';
import { clock, connect } from './db.ts';
import { UserError, notFound } from './errors.ts';
import * as auth from './auth.ts';
import { sandboxProvider, stripeProvider, type PaymentProvider, type SandboxProvider } from './provider.ts';
import { bidByLink, createBid, handleWebhook, reviewAd } from './payments.ts';
import { amountToFirst, days, minimumWinningBid, openRanking, shownRanking, wouldLead } from './auction.ts';
import { archive, liveSnapshot, publicConfig, publicStats, recentActivity } from './public.ts';
import { recordClick, recordPageview, type Placement } from './traffic.ts';
import { createClassifier, searchBusinesses, type Classifier } from './matching.ts';
import { CATEGORY_IDS, TAXONOMY } from './taxonomy.ts';
import { createMailer, type Mailer } from './mail.ts';
import { createLive } from './live.ts';
import { createWorker } from './worker.ts';
import { parseWebsite, type Site } from './sitefetch.ts';

declare module 'fastify' { interface FastifyRequest { user: auth.User | null } }

const str = (minLength: number, maxLength: number) => ({ type: 'string', minLength, maxLength });
const uuid = { type: 'string', pattern: '^[0-9a-fA-F-]{36}$' };
const body = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ body: { type: 'object', additionalProperties: false, required, properties } });
const idParam = { type: 'object', required: ['id'], properties: { id: uuid } };

export async function buildApp(cfg: Config, override: { ai?: Classifier | null; mailer?: Mailer; provider?: PaymentProvider; fetchPage?: (url: string) => Promise<Site>; logger?: boolean } = {}) {
  const db = connect(cfg.databaseUrl);
  const sandbox: SandboxProvider | null = cfg.paymentsMode === 'sandbox' && !override.provider ? sandboxProvider(cfg) : null;
  const provider: PaymentProvider = override.provider ?? sandbox ?? stripeProvider(cfg);
  const mailer = override.mailer ?? createMailer(cfg.smtpUrl, cfg.mailFrom);
  const ai = override.ai !== undefined ? override.ai : createClassifier(cfg);
  const live = createLive(db, cfg.databaseUrl, cfg.paymentsMode, cfg.siteTimezone);
  const worker = createWorker({ db, cfg, provider, mailer, ai, fetchPage: override.fetchPage });

  const app = Fastify({
    logger: override.logger ? { redact: ['req.headers.cookie', 'req.headers.authorization'] } : false,
    trustProxy: (_address: string, hop: number) => hop < cfg.trustProxyHops,
    bodyLimit: 256 * 1024,
    ajv: { customOptions: { removeAdditional: false, coerceTypes: false } },
  });
  const secure = cfg.publicOrigin.startsWith('https://');
  const cookieName = secure ? '__Host-throneday' : 'throneday';
  const securityHeaders: Record<string, string> = {
    'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin-when-cross-origin', 'x-frame-options': 'DENY',
    'permissions-policy': 'camera=(), microphone=(), geolocation=()',
    // Simulated bids must not show up in search engines as if they were real.
    ...(cfg.paymentsMode === 'stripe_live' ? {} : { 'x-robots-tag': 'noindex' }),
    ...(secure ? { 'strict-transport-security': 'max-age=31536000; includeSubDomains' } : {}),
  };

  await app.register(cookie);
  /** The visitor's own address: from the platform's header if one is configured, else from the connection. */
  const clientIp = (req: FastifyRequest) => {
    const reported = cfg.clientIpHeader && req.headers[cfg.clientIpHeader];
    return typeof reported === 'string' && isIP(reported) ? reported : req.ip;
  };
  /** One household or server owns a whole IPv6 /64, so that counts as one address. */
  const network = (req: FastifyRequest) => {
    const ip = clientIp(req);
    if (isIP(ip) !== 6 || ip.includes('.')) return ip;
    const [head, tail] = ip.split('::') as [string, string | undefined];
    const left = head ? head.split(':') : [];
    const right = tail ? tail.split(':') : [];
    const full = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
    return `${full.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
  };
  await app.register(rateLimit, { global: cfg.rateLimits, max: 300, timeWindow: '1 minute', keyGenerator: network });
  const limit = (max: number, timeWindow = '1 minute') => ({ config: { rateLimit: cfg.rateLimits ? { max, timeWindow } : false as const } });

  // Keep the exact bytes: the webhook signature covers them.
  app.removeContentTypeParser('application/json');
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, raw: Buffer, done) => {
    if (req.url === '/webhooks/payments') return done(null, raw);
    try { done(null, raw.length ? JSON.parse(raw.toString('utf8')) : {}); } catch { done(new UserError(400, 'invalid_json', 'The request body is not valid JSON.')); }
  });

  app.decorateRequest('user', null);
  app.addHook('onRequest', async (req, reply) => {
    reply.headers(securityHeaders);
    if (req.url.startsWith('/api/')) reply.header('cache-control', 'no-store');
    if (!['GET', 'HEAD'].includes(req.method) && req.url !== '/webhooks/payments' && req.headers.origin !== cfg.publicOrigin) {
      throw new UserError(403, 'wrong_origin', 'This request did not come from the Throneday site.');
    }
    if (/^\/(api|go|sandbox)\//.test(req.url)) req.user = await auth.sessionUser(db, req.cookies[cookieName]);
  });
  app.setErrorHandler((e: any, req, reply) => {
    if (e instanceof UserError) return reply.code(e.status).send({ error: e.code, message: e.message, ...e.details });
    if (e.validation) return reply.code(400).send({ error: 'invalid_input', message: `Check this field: ${e.validation[0]?.instancePath?.slice(1) || e.validation[0]?.params?.missingProperty || e.validation[0]?.params?.additionalProperty || 'request'}.` });
    if (e.statusCode === 429) return reply.code(429).send({ error: 'too_many_requests', message: 'Too many attempts. Wait a minute and try again.' });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: 'bad_request', message: 'The request could not be read.' });
    req.log.error(e);
    if (!override.logger) console.error(e);
    return reply.code(500).send({ error: 'server_error', message: 'Something failed on our side. Nothing was changed; try again.' });
  });

  const requireUser = async (req: FastifyRequest) => { if (!req.user) throw new UserError(401, 'login_required', 'Log in to continue.'); };
  const requireAdmin = async (req: FastifyRequest) => {
    if (!req.user?.email) throw new UserError(401, 'login_required', 'Log in to continue.'); // nobody, or a company without a password
    if (!req.user.is_admin) throw notFound('Page');
  };
  const setSession = (reply: FastifyReply, token: string, forDays = auth.SESSION_DAYS) =>
    reply.setCookie(cookieName, token, { path: '/', httpOnly: true, sameSite: 'lax', secure, maxAge: forDays * 86_400 });

  // --- Public ---
  app.get('/healthz', async () => ({ ok: true }));
  app.get('/readyz', async () => { await db.query('select 1 from auction_state'); return { ok: true }; });
  app.get('/api/config', async () => ({ ...publicConfig(cfg), categories: Object.fromEntries(CATEGORY_IDS.map((id) => [id, TAXONOMY[id]!.label])) }));
  app.get('/api/live', async () => liveSnapshot(db, cfg.paymentsMode, cfg.siteTimezone));
  app.get('/api/live/stream', async (req, reply) => {
    if (!(await live.add(reply.raw, network(req), securityHeaders))) throw new UserError(503, 'streams_full', 'Live updates are busy.');
    return reply.hijack();
  });
  app.get('/api/stats', async () => publicStats(db, cfg));
  app.get('/api/activity', async () => ({ events: await recentActivity(db, 20) }));
  app.get('/api/archive', { schema: { querystring: { type: 'object', properties: { before: { type: 'string', format: 'date' } } } } },
    async (req) => archive(db, (req.query as { before?: string }).before ?? null));
  app.get('/api/search', { ...limit(60), schema: { querystring: { type: 'object', required: ['q'], properties: { q: str(1, 120) } } } }, async (req) => {
    const now = await clock(db);
    const { categories, results } = await searchBusinesses(db, ai, (req.query as { q: string }).q, now);
    return {
      serverTime: now, categories,
      results: results.map((r) => ({ id: r.id, name: r.name, host: new URL(r.url).hostname.replace(/^www\./, ''), description: r.description, categories: r.categories, bidCents: r.eligible_cents, sponsored: true })),
    };
  });
  app.post('/api/pageview', { ...limit(120), schema: body({}) }, async (req, reply) => {
    await recordPageview(db, cfg.siteTimezone, network(req), req.headers['user-agent']);
    return reply.code(204).send();
  });
  app.get('/go/:id', { ...limit(60), schema: { params: idParam, querystring: { type: 'object', properties: { from: { enum: ['leaderboard', 'hero', 'search'] } } } } }, async (req, reply) => {
    const url = await recordClick(db, cfg.siteTimezone, {
      campaignId: (req.params as { id: string }).id, placement: ((req.query as { from?: Placement }).from ?? 'leaderboard'),
      ip: network(req), ua: req.headers['user-agent'], viewerId: req.user?.id,
      prefetch: /prefetch|preview/i.test(`${req.headers['sec-purpose'] ?? ''}${req.headers.purpose ?? ''}`),
    });
    return reply.header('cache-control', 'no-store').redirect(url ?? '/?ended=1', 302);
  });

  // --- Accounts, for administrators ---
  const credentials = body({ email: { type: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' }, password: str(10, 200) });
  const sendVerification = async (id: string, email: string) => {
    const link = `${cfg.publicOrigin}/api/verify-email?token=${await auth.createEmailToken(db, id)}`;
    await mailer.send(email, 'Confirm your email for Throneday', `Open this link within 24 hours to receive campaign emails:\n${link}\n\nIf you did not create an Throneday account, ignore this message.`);
  };
  app.post('/api/register', { ...limit(10), schema: { body: { ...credentials.body, properties: { ...credentials.body.properties, code: { type: 'string', maxLength: 200 } } } } }, async (req, reply) => {
    const { email, password, code } = req.body as { email: string; password: string; code?: string };
    // Only administrators need an account, so on a deployed site only someone with its setup code can make one.
    if (cfg.adminSetupCode && !auth.codeMatches(code ?? '', cfg.adminSetupCode)) throw new UserError(403, 'setup_refused', 'Enter the setup code. In Render, open Environment and copy the value of ADMIN_SETUP_CODE.');
    const { id, token } = await auth.register(db, email, password);
    if (cfg.adminSetupCode) await auth.claimAdmin(db, id, code!, cfg.adminSetupCode);
    await sendVerification(id, email.trim()).catch((e: Error) => console.error('verification email failed', e.message));
    setSession(reply, token);
    return { ok: true };
  });
  app.post('/api/login', { ...limit(10), schema: credentials }, async (req, reply) => {
    const { email, password } = req.body as { email: string; password: string };
    setSession(reply, await auth.login(db, email, password));
    return { ok: true };
  });
  app.post('/api/logout', { schema: body({}) }, async (req, reply) => {
    const t = req.cookies[cookieName];
    if (t) await auth.logout(db, t);
    reply.clearCookie(cookieName, { path: '/', secure });
    return { ok: true };
  });
  app.get('/api/verify-email', { ...limit(20), schema: { querystring: { type: 'object', required: ['token'], properties: { token: str(20, 100) } } } }, async (req, reply) =>
    reply.redirect(`/advertise?email=${(await auth.verifyEmail(db, (req.query as { token: string }).token)) ? 'verified' : 'expired'}`, 302));
  app.post('/api/verify-email/resend', { ...limit(3, '10 minutes'), preHandler: requireUser, schema: body({}) }, async (req) => {
    const { id, email, email_verified_at } = req.user!;
    if (email && !email_verified_at) await sendVerification(id, email);
    return { ok: true };
  });

  // --- Advertisers. Every query is scoped by the session's own advertiser id. ---
  app.get('/api/me', { preHandler: requireUser }, async (req) => {
    const u = req.user!;
    const now = await clock(db);
    const { today, tomorrow } = await days(db, now, cfg.siteTimezone);
    const [shown, open] = await Promise.all([shownRanking(db, now), openRanking(db, now)]);
    // Businesses this company added, or paid for by entering the same link.
    const businesses = (await db.query(
      `select id, name, url, description, ad_status, categories, review_note, advertiser_id = $1 as own from businesses b
        where advertiser_id = $1 or exists (select 1 from payments p join campaigns c on c.id = p.campaign_id where c.business_id = b.id and p.advertiser_id = $1 and p.confirmed_at is not null)
        order by created_at`, [u.id])).rows;
    const bids = (await db.query(
      `select c.id, c.business_id, c.day, c.status, c.starts_at, c.ends_at, c.initial_bid_cents, c.additional_cents, c.eligible_cents,
              (select sum(p.amount_cents)::bigint from payments p where p.campaign_id = c.id and p.status = 'held') as held_cents,
              (select count(*) from clicks k where k.campaign_id = c.id and k.valid) as valid_clicks
         from campaigns c where c.business_id = any($1) and c.status not in ('pending_payment','cancelled') order by c.day desc, c.created_at desc limit 60`, [businesses.map((b) => b.id)])).rows;
    const payments = (await db.query(
      `select p.id, p.campaign_id, c.day, p.kind, p.amount_cents, p.status, p.refunded_cents, p.disputed_cents, p.confirmed_at, p.provider = $2 and p.provider <> 'sandbox' as invoice
         from payments p join campaigns c on c.id = p.campaign_id where p.advertiser_id = $1 and p.status not in ('created','abandoned') order by p.created_at desc limit 50`, [u.id, provider.name])).rows;
    const notifications = (await db.query('select id, type, subject, body, created_at from notifications where advertiser_id = $1 order by id desc limit 30', [u.id])).rows;
    return {
      serverTime: now, email: u.email, emailVerified: Boolean(u.email_verified_at), isAdmin: u.is_admin,
      preferences: { bidding: u.notify_bidding, service: u.notify_service },
      today, tomorrow, minimumWinningCents: minimumWinningBid(open), bidders: open.length, businesses,
      bids: bids.map((b) => {
        const when = b.starts_at > now ? 'tomorrow' : b.ends_at > now ? 'today' : 'past';
        const rows = when === 'tomorrow' ? open : when === 'today' ? shown : [];
        // While the ad is being checked, show the rank it would get if approved now.
        const waiting = b.status === 'awaiting_approval';
        const lead = waiting && wouldLead(rows, b.id, b.held_cents);
        const position = waiting ? (lead ? 1 : 1 + rows.filter((r, i) => i === 0 || r.eligible_cents >= b.held_cents).length) : rows.find((r) => r.id === b.id)?.position ?? null;
        return { ...b, when, position, toFirstCents: when === 'tomorrow' && !waiting && position ? amountToFirst(rows, b.id) : null };
      }),
      payments, notifications,
    };
  });
  const website = (input: string) => {
    try { return parseWebsite(input); } catch (e) { throw new UserError(400, 'invalid_website', (e as Error).message); }
  };
  /** The front door: a link, an amount, straight to payment. A new company gets a session here, not a sign-up form. */
  app.post('/api/start', {
    ...limit(10),
    schema: body({
      url: str(4, 500), day: { type: 'string', format: 'date' }, totalCents: { type: 'integer', minimum: 100, multipleOf: 100, maximum: MAX_PAYMENT_CENTS },
      missed: { enum: ['keep', 'refund'] }, acceptTerms: { const: true }, termsVersion: str(1, 40), idempotencyKey: str(8, 100),
    }),
  }, async (req, reply) => {
    const r = req.body as any;
    const url = website(r.url);
    let id = req.user?.id;
    if (!id) {
      const guest = await auth.createGuest(db);
      setSession(reply, guest.token, auth.GUEST_DAYS);
      id = guest.id;
    }
    return bidByLink(db, provider, cfg.siteTimezone, id, { ...r, url });
  });
  app.post('/api/private-link', { ...limit(10), preHandler: requireUser, schema: body({}) }, async (req) => {
    if (req.user!.email) throw new UserError(409, 'has_password', 'This account logs in with a password.');
    // After the #, so the key never reaches server logs or other websites.
    return { link: `${cfg.publicOrigin}/advertise#key=${await auth.createAccessKey(db, req.user!.id)}` };
  });
  app.post('/api/private-link/open', { ...limit(10), schema: body({ key: str(20, 100), replace: { type: 'boolean' } }, ['key']) }, async (req, reply) => {
    const { key, replace } = req.body as { key: string; replace?: boolean };
    setSession(reply, await auth.useAccessKey(db, key, req.user, replace ?? false), auth.GUEST_DAYS);
    return { ok: true };
  });
  const details = { name: str(2, 80), description: str(10, 200) };
  const cleanDetails = (d: { name: string; description: string }) => {
    const name = d.name.trim(), description = d.description.trim();
    if (name.length < 2 || description.length < 10) throw new UserError(400, 'invalid_input', 'Fill in the name, and a description of at least 10 characters.');
    return { name, description };
  };
  app.post('/api/bids', {
    ...limit(20), preHandler: requireUser,
    schema: body({
      businessId: uuid, day: { type: 'string', format: 'date' }, kind: { enum: ['initial', 'topup'] }, amountCents: { type: 'integer' }, target: { enum: ['first', 'any'] },
      fallback: { enum: ['keep', 'refund'] }, acceptTerms: { const: true }, termsVersion: str(1, 40), idempotencyKey: str(8, 100),
    }),
  }, async (req) => createBid(db, provider, cfg.siteTimezone, req.user!.id, req.body as any));
  app.get('/api/payments/:id/invoice', { ...limit(20), preHandler: requireUser, schema: { params: idParam } }, async (req, reply) => {
    const p = (await db.query(`select checkout_session_id from payments where id = $1 and (advertiser_id = $2 or $3) and confirmed_at is not null and provider = $4`,
      [(req.params as { id: string }).id, req.user!.id, req.user!.is_admin, provider.name])).rows[0];
    const url = p?.checkout_session_id && (await provider.invoiceUrl(p.checkout_session_id));
    if (!url) throw notFound('Invoice');
    return reply.redirect(url, 302);
  });
  app.post('/api/preferences', { preHandler: requireUser, schema: body({ bidding: { type: 'boolean' }, service: { type: 'boolean' } }) }, async (req) => {
    const p = req.body as { bidding: boolean; service: boolean };
    await db.query('update advertisers set notify_bidding = $2, notify_service = $3 where id = $1', [req.user!.id, p.bidding, p.service]);
    return { ok: true };
  });

  // --- Admin ---
  app.post('/api/admin/claim', { ...limit(5, '10 minutes'), preHandler: requireUser, schema: body({ code: str(1, 200) }) }, async (req) => {
    await auth.claimAdmin(db, req.user!.id, (req.body as { code: string }).code.trim(), cfg.adminSetupCode);
    return { ok: true };
  });
  app.get('/api/admin/overview', { preHandler: requireAdmin }, async () => ({
    pending: (await db.query(
      `select * from (select b.id, b.name, b.url, b.description, b.suggested_categories, b.classified_by, b.created_at, a.email,
              (select p.amount_cents from payments p join campaigns c on c.id = p.campaign_id where c.business_id = b.id and p.status = 'held' limit 1) as held_cents
         from businesses b join advertisers a on a.id = b.advertiser_id where b.ad_status = 'pending') q where held_cents is not null order by created_at limit 100`)).rows,
    approved: (await db.query(`select id, name, url, description, categories from businesses where ad_status = 'approved' order by reviewed_at desc limit 100`)).rows,
    payments: (await db.query(
      `select p.id, b.name, b.url, c.day, p.kind, p.amount_cents, p.status, p.refunded_cents, p.disputed_cents, p.confirmed_at, p.provider = $1 and p.provider <> 'sandbox' as invoice
         from payments p join campaigns c on c.id = p.campaign_id join businesses b on b.id = c.business_id
        where p.confirmed_at is not null order by p.confirmed_at desc limit 100`, [provider.name])).rows,
    refunds: (await db.query(
      `select p.id, b.name, p.amount_cents, p.status, p.refund_reason, p.refund_attempts, p.refund_error, p.confirmed_at
         from payments p join campaigns c on c.id = p.campaign_id join businesses b on b.id = c.business_id
        where p.status in ('refund_due','refund_sent','refund_failed') order by p.confirmed_at limit 100`)).rows,
  }));
  app.post('/api/admin/businesses/:id/review', {
    preHandler: requireAdmin,
    schema: { params: idParam, ...body({ decision: { enum: ['approve', 'reject', 'suspend'] }, categories: { type: 'array', maxItems: 3, uniqueItems: true, items: { enum: CATEGORY_IDS } }, note: { type: 'string', maxLength: 500 }, ...details }, ['decision', 'categories', 'note']) },
  }, async (req) => {
    const r = req.body as { decision: 'approve' | 'reject' | 'suspend'; categories: string[]; note: string; name?: string; description?: string };
    req.log.info({ admin: req.user!.id, business: (req.params as { id: string }).id, decision: r.decision }, 'advertisement reviewed');
    return { status: await reviewAd(db, (req.params as { id: string }).id, r.decision, r.categories, r.note.trim(),
      r.name && r.description ? cleanDetails({ name: r.name, description: r.description }) : undefined) };
  });

  app.post('/api/admin/businesses/:id/text', { preHandler: requireAdmin, schema: { params: idParam, ...body({ ...details, categories: { type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { enum: CATEGORY_IDS } } }) } }, async (req) => {
    const r = req.body as { name: string; description: string; categories: string[] };
    const d = cleanDetails(r);
    const done = await db.query('update businesses set name = $2, description = $3, categories = $4, auto_details = false where id = $1', [(req.params as { id: string }).id, d.name, d.description, r.categories]);
    if (!done.rowCount) throw notFound('Business');
    await db.query(`select pg_notify('auction', '')`);
    return { ok: true };
  });

  // --- Payment provider events ---
  app.post('/webhooks/payments', { config: { rateLimit: false } }, async (req, reply) => {
    let event;
    try { event = provider.verify(req.body as Buffer, String(req.headers['stripe-signature'] ?? '')); } catch { return reply.code(400).send({ error: 'bad_signature' }); }
    if (cfg.paymentsMode !== 'sandbox' && event.livemode !== (cfg.paymentsMode === 'stripe_live')) return reply.code(400).send({ error: 'wrong_mode' });
    const outcome = await handleWebhook(db, provider.name, event, cfg.reviewFirst);
    req.log.info({ event: event.id, type: event.type, outcome }, 'payment event');
    return { outcome };
  });

  if (sandbox) {
    sandbox.deliver = async (payload, signature) => {
      const r = await app.inject({ method: 'POST', url: '/webhooks/payments', headers: { 'content-type': 'application/json', 'stripe-signature': signature }, payload });
      if (r.statusCode !== 200) throw new Error(`webhook answered ${r.statusCode}`);
    };
    const open = async (req: FastifyRequest, session: string) => {
      const p = (await db.query('select p.id, p.kind, p.amount_cents, p.status, c.day from payments p join campaigns c on c.id = p.campaign_id where p.checkout_session_id = $1 and p.advertiser_id = $2', [session, req.user!.id])).rows[0];
      if (!p) throw notFound('Checkout');
      return { ...p, open: p.status === 'created' && !sandbox.isExpired(session) };
    };
    const q = { type: 'object', required: ['session'], properties: { session: str(10, 100) } };
    app.get('/api/sandbox/checkout', { preHandler: requireUser, schema: { querystring: q } }, async (req) => open(req, (req.query as { session: string }).session));
    app.post('/api/sandbox/checkout', { preHandler: requireUser, schema: { querystring: q, ...body({ action: { enum: ['pay', 'cancel'] } }) } }, async (req) => {
      const p = await open(req, (req.query as { session: string }).session);
      if (!p.open) throw new UserError(409, 'checkout_closed', 'This checkout is closed. No payment was taken.');
      if ((req.body as { action: string }).action === 'pay') await sandbox.send('checkout.session.completed', sandbox.paid(p.id, p.amount_cents));
      else await sandbox.send('checkout.session.expired', { metadata: { payment_id: p.id } });
      return { ok: true };
    });
  }

  // --- Pages ---
  const escape = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const { legal } = cfg;
  const lines = (t: string) => t.split(/\s*(?:\||\r?\n)\s*/).filter(Boolean).map(escape).join('<br>');
  for (const name of ['impressum', 'privacy']) {
    const html = (await readFile(new URL(`../pages/${name}.html`, import.meta.url), 'utf8')).replace(/\{\{(\w+)\}\}/g, (_, k: string) => ({
      name: escape(legal.name || 'Test site: details follow before launch'), address: lines(legal.address), email: escape(legal.email),
      phone: legal.phone ? `<br>Telefon: ${escape(legal.phone)}` : '', vatId: legal.vatId ? `<h2>Umsatzsteuer-ID</h2><p>${escape(legal.vatId)}</p>` : '',
    })[k] ?? '');
    app.get(`/${name}`, async (_req, reply) => reply.type('text/html; charset=utf-8').send(html));
  }
  // Shared links and search engines need full addresses, so the front page is filled in once at startup.
  const front = (await readFile(new URL('../public/index.html', import.meta.url), 'utf8')).replaceAll('{{origin}}', cfg.publicOrigin);
  for (const path of ['/', '/index.html']) app.get(path, async (_req, reply) => reply.type('text/html; charset=utf-8').send(front));
  const isLive = cfg.paymentsMode === 'stripe_live';
  app.get('/robots.txt', async (_req, reply) => reply.type('text/plain').send(isLive
    ? `User-agent: *\nDisallow: /api/\nDisallow: /go/\nDisallow: /admin\n\nSitemap: ${cfg.publicOrigin}/sitemap.xml\n` : 'User-agent: *\nDisallow: /\n'));
  app.get('/sitemap.xml', async (_req, reply) => reply.type('application/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${['/', '/archive', '/terms'].map((p) => `<url><loc>${cfg.publicOrigin}${p}</loc></url>`).join('')}</urlset>\n`));
  await app.register(fastifyStatic, { root: fileURLToPath(new URL('../public/', import.meta.url)), extensions: ['html'], cacheControl: true, maxAge: cfg.production ? '5m' : 0 });
  app.setNotFoundHandler((req, reply) => (req.url.startsWith('/api/')
    ? reply.code(404).send({ error: 'not_found', message: 'Not found.' }) : reply.code(404).type('text/plain').send('Page not found.')));

  app.addHook('preClose', async () => { worker.stop(); await live.stop(); }); // open streams would otherwise hold the server open
  app.addHook('onClose', async () => { await db.end(); });
  return { app, db, worker, live, sandbox, provider, termsVersion: TERMS_VERSION };
}
