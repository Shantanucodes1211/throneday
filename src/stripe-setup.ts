import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { tx } from './db.ts';

/** Test bids look like real ones in the ranking, the totals and the archive, so live payments need their own database. */
export async function refuseTestData(cfg: Config, db: Db) {
  if (cfg.paymentsMode !== 'stripe_live') return;
  const { rows: [r] } = await db.query(`select count(*) as n from payments where provider <> 'stripe_live' and confirmed_at is not null`);
  if (r.n > 0) throw new Error(`This database holds ${r.n} test payments. Point DATABASE_URL at a new, empty database before going live.`);
}

const EVENTS = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired',
  'charge.refunded', 'refund.failed', 'charge.dispute.created', 'charge.dispute.closed',
] as const;

/**
 * Test mode only: registers this site's webhook with Stripe, so the secret key is the only thing to paste.
 * Runs once per key and address. Fails loudly on a bad key, which keeps the previous deployment running.
 */
export async function ensureTestWebhook(cfg: Config, db: Db, options: Stripe.StripeConfig = {}) {
  if (cfg.paymentsMode !== 'stripe_test' || cfg.webhookSecret) return;
  if (!cfg.publicOrigin.startsWith('https://')) throw new Error('Stripe can only reach an https address. Set STRIPE_WEBHOOK_SECRET yourself for local tests.');
  const url = `${cfg.publicOrigin}/webhooks/payments`;
  const keyHash = createHash('sha256').update(cfg.stripeKey).digest('hex');
  cfg.webhookSecret = await tx(db, async (c) => {
    await c.query('select pg_advisory_xact_lock(727003)');
    const known = (await c.query('select secret from stripe_webhooks where url = $1 and key_hash = $2', [url, keyHash])).rows[0];
    if (known) return known.secret as string;
    const stripe = new Stripe(cfg.stripeKey, { maxNetworkRetries: 2, timeout: 10_000, ...options });
    let made;
    try {
      made = await stripe.webhookEndpoints.create({ url, enabled_events: [...EVENTS], api_version: Stripe.API_VERSION as Stripe.WebhookEndpointCreateParams.ApiVersion, description: 'Throneday test site' });
    } catch (e) {
      throw new Error(`Stripe did not accept STRIPE_SECRET_KEY: ${(e as Error).message}`);
    }
    if (!made.secret) throw new Error('Stripe returned no webhook secret');
    await c.query('insert into stripe_webhooks (url, key_hash, endpoint_id, secret) values ($1, $2, $3, $4)', [url, keyHash, made.id, made.secret]);
    return made.secret;
  });
}
