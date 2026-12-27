import { randomBytes } from 'node:crypto';

export type PaymentsMode = 'sandbox' | 'stripe_test' | 'stripe_live';
export type Config = ReturnType<typeof loadConfig>;

export const MIN_INCREMENT_CENTS = 1000;
export const OPENING_BID_CENTS = 1000;
export const MAX_PAYMENT_CENTS = 99_999_900; // Stripe's ceiling for a single EUR charge
export const TERMS_VERSION = '2026-12-27';

/** Reads and validates configuration. Throws instead of starting in an unsafe state. */
export function loadConfig(env: Record<string, string | undefined>) {
  // "auto": simulated until a Stripe key is there, then whatever that key is. A live key still meets every lock below.
  const auto = !env.STRIPE_SECRET_KEY ? 'sandbox' : /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY.trim()) ? 'stripe_test' : 'stripe_live';
  const wanted = env.PAYMENTS_MODE?.trim().toLowerCase() || 'sandbox';
  const mode = (wanted === 'auto' ? auto : wanted) as PaymentsMode;
  if (!['sandbox', 'stripe_test', 'stripe_live'].includes(mode)) throw new Error(`Unknown PAYMENTS_MODE "${mode}"`);
  // Live payments always run with every production safeguard, whatever NODE_ENV says.
  const production = env.NODE_ENV === 'production' || mode === 'stripe_live';
  const need = (k: string) => {
    const v = env[k];
    if (!v) throw new Error(`${k} is required`);
    return v;
  };

  const publicOrigin = new URL(env.PUBLIC_ORIGIN ?? env.RENDER_EXTERNAL_URL ?? 'http://localhost:3000').origin;
  if (production && !publicOrigin.startsWith('https://')) throw new Error('PUBLIC_ORIGIN must be https in production');
  if (production && mode === 'sandbox') throw new Error('The payment sandbox cannot run with NODE_ENV=production');

  let stripeKey = '';
  let webhookSecret = `whsec_${randomBytes(24).toString('hex')}`;
  if (mode !== 'sandbox') {
    stripeKey = need('STRIPE_SECRET_KEY').trim();
    // Say what is wrong without ever printing the key.
    if (!/^(sk|rk)_(test|live)_/.test(stripeKey)) {
      throw new Error(`STRIPE_SECRET_KEY is not a secret key${stripeKey.startsWith('pk_') ? ' (it is a publishable key, pk_...)' : ''}. Paste the one that starts with sk_test_.`);
    }
    // Without one, the site registers its own webhook at startup: see stripe-setup.ts.
    webhookSecret = env.STRIPE_WEBHOOK_SECRET?.trim() ?? '';
    const live = /^(sk|rk)_live_/.test(stripeKey);
    if (live !== (mode === 'stripe_live')) throw new Error(`STRIPE_SECRET_KEY does not match PAYMENTS_MODE=${mode}`);
  }
  if (mode === 'stripe_live') {
    // A live key alone must never switch on real money. The owner signs off three things by name, and the
    // legal notice needs its details.
    const missing = ['LIVE_PAYMENTS_AUTHORIZED_BY', 'LIVE_SECURITY_REVIEWED_BY', 'LIVE_TERMS_REVIEWED_BY', 'LEGAL_NAME', 'LEGAL_ADDRESS', 'LEGAL_EMAIL'].filter((k) => !env[k]?.trim());
    if (missing.length) throw new Error(`STRIPE_SECRET_KEY is a live key (real money). Before that can start, set: ${missing.join(', ')}. For testing, use the key that starts with sk_test_.`);
  }

  const adminSetupCode = env.ADMIN_SETUP_CODE || null;
  if (adminSetupCode && adminSetupCode.length < 16) throw new Error('ADMIN_SETUP_CODE must have at least 16 characters');

  const siteTimezone = env.SITE_TIMEZONE ?? 'Europe/Berlin';
  new Intl.DateTimeFormat('en', { timeZone: siteTimezone }); // throws on an unknown zone

  return {
    production,
    paymentsMode: mode,
    stripeKey,
    webhookSecret,
    publicOrigin,
    siteTimezone,
    adminSetupCode,
    /** Off: a paid ad is published by itself. On: an administrator approves each new website first. */
    reviewFirst: env.REVIEW_ADS === 'first',
    databaseUrl: env.DATABASE_URL ?? 'postgres://throneday:throneday@localhost:5432/throneday_dev',
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '127.0.0.1',
    /** Number of trusted reverse proxies in front of the app; 0 means use the socket address. */
    trustProxyHops: Number(env.TRUST_PROXY_HOPS ?? 0),
    /**
     * Header in which the hosting platform reports the visitor's address. Only name one that outsiders cannot set.
     * Render sits behind Cloudflare, which sets this one itself and refuses requests that try to supply it.
     */
    clientIpHeader: (env.CLIENT_IP_HEADER ?? (env.RENDER ? 'cf-connecting-ip' : '')).toLowerCase(),
    legal: {
      name: env.LEGAL_NAME?.trim() ?? '', address: env.LEGAL_ADDRESS?.trim() ?? '', email: env.LEGAL_EMAIL?.trim() ?? '',
      phone: env.LEGAL_PHONE?.trim() ?? '', vatId: env.LEGAL_VAT_ID?.trim() ?? '',
    },
    /** Set to "delete test data" once, to go live on the database that was used for testing. */
    startFresh: env.START_FRESH?.trim().toLowerCase() === 'delete test data',
    /** Printed on every invoice, for example the small-business VAT note. */
    invoiceFooter: env.INVOICE_FOOTER?.trim() ?? '',
    smtpUrl: env.SMTP_URL,
    mailFrom: env.MAIL_FROM ?? 'Throneday <no-reply@throneday.invalid>',
    aiMatching: env.AI_MATCHING === 'on',
    aiModel: env.AI_MODEL ?? 'claude-opus-5-6',
    rateLimits: env.RATE_LIMITS !== 'off' || production,
  };
}
