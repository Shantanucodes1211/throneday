import Stripe from 'stripe';
import type { Config } from './config.ts';

export type CheckoutRequest = { paymentId: string; amountCents: number; description: string };
export type RefundRequest = { paymentId: string; paymentIntent: string; amountCents: number; sessionId?: string | null };

export interface PaymentProvider {
  name: string;
  createCheckout(r: CheckoutRequest): Promise<{ sessionId: string; url: string }>;
  expireCheckout(sessionId: string): Promise<void>;
  refund(r: RefundRequest): Promise<string>;
  /** Where the payer can view and download the invoice, or null if there is none. */
  invoiceUrl(sessionId: string): Promise<string | null>;
  /** Verifies the signature over the raw body and returns the event, or throws. */
  verify(rawBody: Buffer, signature: string): Stripe.Event;
}

/** Above this, a German invoice must name the customer and their address (section 33 UStDV). */
const SMALL_INVOICE_CENTS = 25_000;
const CHECKOUT_MINUTES = 31; // Stripe's minimum is 30

const idOf = (x: string | { id: string } | null) => (typeof x === 'string' ? x : x?.id ?? null);

export function stripeProvider(cfg: Config, options: Stripe.StripeConfig = {}): PaymentProvider {
  const stripe = new Stripe(cfg.stripeKey, { maxNetworkRetries: 2, timeout: 15_000, ...options });
  return {
    name: cfg.paymentsMode,
    async createCheckout(r) {
      const metadata = { payment_id: r.paymentId };
      const s = await stripe.checkout.sessions.create({
        mode: 'payment',
        // Cards confirm immediately. Delayed methods (SEPA debit) could settle long after bidding has closed.
        allowed_payment_method_types: ['card'],
        line_items: [{ quantity: 1, price_data: { currency: 'eur', unit_amount: r.amountCents, product_data: { name: r.description } } }],
        metadata,
        payment_intent_data: { metadata },
        client_reference_id: r.paymentId,
        // Stripe numbers, stores and shows the invoice; the seller's details come from the Stripe account.
        invoice_creation: { enabled: true, invoice_data: { description: r.description, metadata, ...(cfg.invoiceFooter ? { footer: cfg.invoiceFooter } : {}) } },
        tax_id_collection: { enabled: true }, // optional for the payer: company name and VAT number
        billing_address_collection: r.amountCents > SMALL_INVOICE_CENTS ? 'required' : 'auto',
        expires_at: Math.floor(Date.now() / 1000) + CHECKOUT_MINUTES * 60,
        success_url: `${cfg.publicOrigin}/advertise?checkout=done`,
        cancel_url: `${cfg.publicOrigin}/advertise?checkout=cancelled`,
      }, { idempotencyKey: `checkout:${r.paymentId}` });
      if (!s.url) throw new Error('Stripe returned no checkout URL');
      return { sessionId: s.id, url: s.url };
    },
    async expireCheckout(id) { await stripe.checkout.sessions.expire(id); },
    async refund(r) {
      const refund = await stripe.refunds.create(
        // No amount: Stripe refunds whatever is left, which is right even if it received an unexpected sum.
        { payment_intent: r.paymentIntent, metadata: { payment_id: r.paymentId } },
        { idempotencyKey: `refund:${r.paymentId}` });
      // An invoice that was refunded needs a correction. The money matters more, so a failure here is only reported.
      try {
        const invoice = r.sessionId ? idOf((await stripe.checkout.sessions.retrieve(r.sessionId)).invoice) : null;
        if (invoice) await stripe.creditNotes.create({ invoice, amount: refund.amount, refunds: [{ refund: refund.id, amount_refunded: refund.amount }] }, { idempotencyKey: `credit:${r.paymentId}` });
      } catch (e) { console.error('credit note not created, add it in Stripe', { payment: r.paymentId, error: (e as Error).message }); }
      return refund.id;
    },
    async invoiceUrl(sessionId) {
      const { invoice } = await stripe.checkout.sessions.retrieve(sessionId, { expand: ['invoice'] });
      return invoice && typeof invoice !== 'string' ? invoice.hosted_invoice_url ?? null : null;
    },
    verify: (body, sig) => stripe.webhooks.constructEvent(body, sig, cfg.webhookSecret),
  };
}

/**
 * Simulated provider. It moves no money, but sends Stripe-shaped events signed with Stripe's own scheme
 * through the real webhook endpoint, so sandbox and production run the same code.
 */
export function sandboxProvider(cfg: Config) {
  const stripe = new Stripe('sk_test_sandbox');
  const expired = new Set<string>();
  let seq = 0;
  const provider = {
    name: 'sandbox',
    deliver: async (_body: string, _signature: string): Promise<void> => {},
    async createCheckout(r: CheckoutRequest) {
      const sessionId = `cs_sandbox_${r.paymentId}`;
      return { sessionId, url: `${cfg.publicOrigin}/sandbox/checkout?session=${sessionId}` };
    },
    async expireCheckout(id: string) { expired.add(id); },
    async invoiceUrl(_sessionId: string): Promise<string | null> { return null; },
    isExpired: (id: string) => expired.has(id),
    async refund(r: RefundRequest) {
      const id = `re_sandbox_${r.paymentId}`;
      setImmediate(() => provider.send('charge.refunded',
        { id: `ch_${r.paymentId}`, payment_intent: r.paymentIntent, amount_refunded: r.amountCents, refunded: true, metadata: { payment_id: r.paymentId } })
        .catch((e: Error) => console.error('sandbox refund event failed', e.message)));
      return id;
    },
    verify: (body: Buffer, sig: string) => stripe.webhooks.constructEvent(body, sig, cfg.webhookSecret),
    /** Builds a signed event exactly as Stripe would send it. */
    sign(type: string, object: Record<string, unknown>, id = `evt_sandbox_${Date.now()}_${++seq}`) {
      const body = JSON.stringify({ id, object: 'event', type, created: Math.floor(Date.now() / 1000), data: { object } });
      return { body, signature: stripe.webhooks.generateTestHeaderString({ payload: body, secret: cfg.webhookSecret }) };
    },
    async send(type: string, object: Record<string, unknown>, id?: string) {
      const { body, signature } = provider.sign(type, object, id);
      await provider.deliver(body, signature);
    },
    paid: (paymentId: string, amountCents: number) => ({
      id: `cs_sandbox_${paymentId}`, payment_status: 'paid', amount_total: amountCents, currency: 'eur',
      payment_intent: `pi_sandbox_${paymentId}`, metadata: { payment_id: paymentId } }),
  };
  return provider satisfies PaymentProvider;
}
export type SandboxProvider = ReturnType<typeof sandboxProvider>;
