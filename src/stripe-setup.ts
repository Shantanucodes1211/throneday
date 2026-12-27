import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { tx } from './db.ts';

/**
 * Test bids look like real ones in the ranking, the totals and the archive, so live payments never start on top
 * of them. With START_FRESH they are deleted, but never once a real payment exists. Administrators stay.
 */
export async function clearTestData(cfg: Config, db: Db) {
  if (cfg.paymentsMode !== 'stripe_live') return;
  await tx(db, async (c) => {
    await c.query('select 1 from auction_state for update');
    const { rows: [r] } = await c.query(`select count(*) filter (where provider <> 'stripe_live') as test, count(*) filter (where provider = 'stripe_live') as live from payments`);
    if (!r.test) return;
    if (r.live) throw new Error('This database holds both test and real payments. Nothing was deleted; sort it out by hand.');
    if (!cfg.startFresh) throw new Error(`This database holds ${r.test} test payments. Set START_FRESH to "delete test data" to remove all test bids, or use a new, empty database.`);
    await c.query('truncate clicks, auction_events, auction_days, payments, campaigns, businesses, notifications, webhook_events, daily_visitors, daily_traffic');
    await c.query('delete from advertisers where password_hash is null');
    console.log(`Deleted the test data (${r.test} test payments).`);
  });
}

const EVENTS = [
  'checkout.session.completed', 'checkout.session.async_payment_succeeded', 'checkout.session.async_payment_failed', 'checkout.session.expired',
  'charge.refunded', 'refund.failed', 'charge.dispute.created', 'charge.dispute.closed',
] as const;

/**
 * Registers this site's webhook with Stripe, so the secret key is the only thing to paste.
 * Runs once per key and address. Fails loudly on a bad key, which keeps the previous deployment running.
 */
export async function ensureWebhook(cfg: Config, db: Db, options: Stripe.StripeConfig = {}) {
  if (cfg.paymentsMode === 'sandbox' || cfg.webhookSecret) return;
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
      made = await stripe.webhookEndpoints.create({ url, enabled_events: [...EVENTS], api_version: Stripe.API_VERSION as Stripe.WebhookEndpointCreateParams.ApiVersion, description: 'Throneday' });
    } catch (e) {
      throw new Error(`Stripe did not accept STRIPE_SECRET_KEY: ${(e as Error).message}`);
    }
    if (!made.secret) throw new Error('Stripe returned no webhook secret');
    await c.query('insert into stripe_webhooks (url, key_hash, endpoint_id, secret) values ($1, $2, $3, $4)', [url, keyHash, made.id, made.secret]);
    return made.secret;
  });
}
