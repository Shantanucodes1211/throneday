import { createHash } from 'node:crypto';
import type Stripe from 'stripe';
import type { Db, Tx } from './db.ts';
import { clock, tx } from './db.ts';
import type { PaymentProvider } from './provider.ts';
import { addContribution, adjustForReversal, days, enter, lockAuction, minimumWinningBid, openRanking, withdraw, wouldLead } from './auction.ts';
import { MAX_PAYMENT_CENTS, OPENING_BID_CENTS, TERMS_VERSION } from './config.ts';
import { UserError, notFound } from './errors.ts';
import { at, dayName, eur, notify } from './notifications.ts';

export type BidRequest = {
  businessId: string; day: string; kind: 'initial' | 'topup'; amountCents: number;
  target: 'first' | 'any'; fallback: 'keep' | 'refund'; termsVersion: string; idempotencyKey: string;
};

/** Validates a bid against the live auction and opens a checkout. No money has moved when this returns. */
export async function createBid(db: Db, provider: PaymentProvider, tz: string, advertiserId: string, r: BidRequest, byLink = false) {
  if (r.termsVersion !== TERMS_VERSION) throw new UserError(409, 'terms_changed', 'The advertising terms have changed. Reload the page and review them.');
  if (!Number.isSafeInteger(r.amountCents) || r.amountCents <= 0 || r.amountCents % 100 !== 0) throw new UserError(400, 'invalid_amount', 'Enter a whole number of euros.');
  if (r.amountCents > MAX_PAYMENT_CENTS) throw new UserError(400, 'invalid_amount', `A single payment can be at most ${eur(MAX_PAYMENT_CENTS)}.`);
  const requestHash = createHash('sha256')
    .update(JSON.stringify([r.businessId, r.day, r.kind, r.amountCents, r.target, r.fallback, r.termsVersion])).digest('hex');

  const payment = await tx(db, async (c) => {
    const now = await lockAuction(c);
    const existing = (await c.query('select * from payments where advertiser_id = $1 and idempotency_key = $2', [advertiserId, r.idempotencyKey])).rows[0];
    if (existing) {
      if (existing.request_hash !== requestHash) throw new UserError(422, 'idempotency_conflict', 'This request key was already used for a different bid.');
      return existing;
    }

    const business = (await c.query(`select id, name, ad_status from businesses b where id = $1
        and (advertiser_id = $2 or $3 or exists (select 1 from payments p join campaigns c on c.id = p.campaign_id where c.business_id = b.id and p.advertiser_id = $2 and p.confirmed_at is not null))`, [r.businessId, advertiserId, byLink])).rows[0];
    if (!business) throw notFound('Business');
    if (['rejected', 'suspended'].includes(business.ad_status)) throw new UserError(409, 'ad_not_eligible', `This advertisement is ${business.ad_status} and cannot bid.`);

    // The day is part of the request: a form opened before midnight must not quietly buy the day after.
    const { tomorrow } = await days(c, now, tz);
    if (r.day !== tomorrow.day) {
      throw new UserError(409, 'bidding_closed', `Bidding for ${dayName(r.day)} has closed, and nothing was charged. You can now bid for ${dayName(tomorrow.day)}.`);
    }
    const live = (await c.query(`select id, status, eligible_cents from campaigns where business_id = $1 and day = $2 and status in ('entered','awaiting_approval')`, [business.id, tomorrow.day])).rows[0];
    const rows = await openRanking(c, now);
    const min = minimumWinningBid(rows);

    let campaignId: string;
    let total = r.amountCents;
    if (r.kind === 'topup') {
      if (live?.status === 'awaiting_approval') throw new UserError(409, 'awaiting_approval', 'We are still checking your ad. You can raise your bid once it is approved.');
      if (!live) throw new UserError(409, 'no_bid', 'You have no bid for this day yet. Place one first.');
      campaignId = live.id;
      total += live.eligible_cents;
    } else {
      if (live) throw new UserError(409, 'bid_exists', 'This business already has a bid for that day. Raise it instead.');
      if (r.amountCents < OPENING_BID_CENTS) throw new UserError(400, 'below_minimum', `The smallest opening bid is ${eur(OPENING_BID_CENTS)}.`);
      campaignId = '';
    }

    const leads = wouldLead(rows, campaignId, total);
    const facts = { minimumWinningCents: min, additionalToFirstCents: min - (total - r.amountCents) };
    if (r.target === 'first' && !leads) {
      throw new UserError(409, 'below_winning_bid', `First place now needs ${eur(min)} in total, which is ${eur(facts.additionalToFirstCents)} from you.`, facts);
    }
    // More than the leader but less than EUR 10 more would buy nothing over matching them, so don't sell it.
    if (!leads && rows[0] && total > rows[0].eligible_cents) {
      throw new UserError(409, 'below_increment', `That is above the leading bid of ${eur(rows[0].eligible_cents)} but short of the ${eur(min)} needed to overtake it. Bid ${eur(min)} in total, or no more than the leading bid.`, facts);
    }

    if (r.kind === 'initial') campaignId = (await c.query('insert into campaigns (business_id, day, starts_at, ends_at) values ($1, $2, $3, $4) returning id', [business.id, tomorrow.day, tomorrow.startsAt, tomorrow.endsAt])).rows[0].id;
    return (await c.query(
      `insert into payments (advertiser_id, campaign_id, kind, amount_cents, target, fallback, terms_version, provider, idempotency_key, request_hash, created_at)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) returning *`,
      [advertiserId, campaignId, r.kind, r.amountCents, r.target, r.fallback, r.termsVersion, provider.name, r.idempotencyKey, requestHash, now])).rows[0];
  });

  if (payment.checkout_url) return { paymentId: payment.id as string, checkoutUrl: payment.checkout_url as string };
  if (payment.status !== 'created') throw new UserError(409, 'already_processed', 'This bid was already processed.');
  // Outside the transaction: never hold the auction lock during a network call. A crash here is safe to
  // retry, because the provider deduplicates on the payment id.
  const session = await provider.createCheckout({
    paymentId: payment.id, amountCents: payment.amount_cents,
    description: `Throneday ${payment.kind === 'initial' ? 'bid' : 'additional bid'} for ${dayName(r.day)} ${r.day.slice(0, 4)}`,
  });
  await db.query('update payments set checkout_session_id = $2, checkout_url = $3 where id = $1', [payment.id, session.sessionId, session.url]);
  return { paymentId: payment.id as string, checkoutUrl: session.url };
}

export type LinkBid = { url: string; day: string; totalCents: number; missed: 'keep' | 'refund'; termsVersion: string; idempotencyKey: string };

/**
 * Bids with nothing but a link. The same link is the same business, whoever pays: a second bid tops up the
 * first and costs only the difference. totalCents is the total the business should reach.
 */
export async function bidByLink(db: Db, provider: PaymentProvider, tz: string, advertiserId: string, r: LinkBid) {
  const { businessId, current, leads } = await tx(db, async (c) => {
    const { rows: [{ key }] } = await c.query(`select regexp_replace(regexp_replace($1, '^https?://(www\\.)?', ''), '/$', '') as key`, [r.url]);
    await c.query('select pg_advisory_xact_lock(hashtextextended($1, 1))', [key]);
    const now = await clock(c);
    const known = (await c.query(
      `select b.id, b.ad_status, c.status as bid, coalesce(c.eligible_cents, 0)::bigint as cents, c.id as campaign_id
         from businesses b left join campaigns c on c.business_id = b.id and c.status in ('entered','awaiting_approval') and c.starts_at > $3
        where b.url_key = $1 and (b.ad_status <> 'pending' or b.advertiser_id = $2 or c.id is not null)
        order by b.ad_status in ('rejected','suspended') desc, c.id is null, b.ad_status = 'approved' desc, b.created_at limit 1`, [key, advertiserId, now])).rows[0];
    if (known && ['rejected', 'suspended'].includes(known.ad_status)) throw new UserError(409, 'ad_not_eligible', 'We can’t show this website, so it can’t bid. Nothing was charged.');
    let id = known?.id as string | undefined;
    if (!id) {
      const host = new URL(r.url).hostname.replace(/^www\./, '');
      id = (await c.query(`insert into businesses (advertiser_id, name, url, description, auto_details) values ($1, $2, $3, $4, true) returning id`,
        [advertiserId, host.slice(0, 80), r.url, `Visit ${host}`.padEnd(10, '.').slice(0, 200)])).rows[0].id as string;
    }
    const rows = await openRanking(c, now);
    return { businessId: id, current: known?.bid ? known : null, leads: wouldLead(rows, known?.campaign_id ?? '', r.totalCents) };
  });
  const have = current?.bid === 'entered' ? (current.cents as number) : 0;
  if (r.totalCents <= have) throw new UserError(409, 'not_higher', `This website already has ${eur(have)} for that day. Choose a higher amount and you only pay the difference.`);
  return createBid(db, provider, tz, advertiserId, {
    businessId, day: r.day, kind: current ? 'topup' : 'initial', amountCents: r.totalCents - have,
    target: leads ? 'first' : 'any', fallback: leads ? r.missed : 'keep', termsVersion: r.termsVersion, idempotencyKey: r.idempotencyKey,
  }, true);
}

const REFUND_REASONS = {
  amount_mismatch: 'the amount received did not match the bid',
  duplicate_campaign: 'this business already had a bid for that day',
  ad_not_approved: 'the advertisement was not approved',
  bidding_closed: 'bidding had already closed when the payment was confirmed',
  not_approved_in_time: 'we did not approve your ad before bidding closed',
  left_ranking: 'your bid was no longer in the ranking',
  position_unavailable: 'first place was no longer available at your bid, and you chose a refund in that case',
  suspended: 'the advertisement was suspended',
} as const;
type RefundReason = keyof typeof REFUND_REASONS;

async function queueRefund(c: Tx, p: { id: string; advertiser_id: string; amount_cents: number }, reason: RefundReason, now: Date) {
  await c.query(`update payments set status = 'refund_due', refund_reason = $2, refund_next_attempt_at = $3 where id = $1`, [p.id, reason, now]);
  await notify(c, { advertiserId: p.advertiser_id, type: 'refund_due', key: p.id, now,
    subject: `We're refunding ${eur(p.amount_cents)}`,
    body: `You're getting all ${eur(p.amount_cents)} back because ${REFUND_REASONS[reason]}. It doesn't count toward any bid.` });
}

/** Decides, at the moment of delivery, whether a paid bid can still have what it was sold as. */
async function deliver(c: Tx, p: any, now: Date) {
  const { rows: [own] } = await c.query('select status, eligible_cents from campaigns where id = $1', [p.campaign_id]);
  const net = p.amount_cents - p.refunded_cents - p.disputed_cents;
  const total = net + (p.kind === 'topup' ? own.eligible_cents : 0);
  if (p.target === 'first' && p.fallback === 'refund' && !wouldLead(await openRanking(c, now), p.campaign_id, total)) {
    await queueRefund(c, p, 'position_unavailable', now);
    if (p.kind === 'initial') await c.query(`update campaigns set status = 'cancelled', end_reason = 'position_unavailable' where id = $1`, [p.campaign_id]);
    return 'refund:position_unavailable';
  }
  await c.query(`update payments set status = 'applied' where id = $1`, [p.id]);
  if (p.kind === 'initial') await enter(c, p.campaign_id, p.amount_cents, now);
  else await addContribution(c, p.campaign_id, p.id, p.amount_cents, now);
  return 'applied';
}

async function onPaid(c: Tx, s: Stripe.Checkout.Session, now: Date, reviewFirst: boolean): Promise<string> {
  const p = (await c.query('select * from payments where id::text = $1 for update', [s.metadata?.payment_id ?? ''])).rows[0];
  if (!p) return 'ignored:unknown_payment';
  if (!['created', 'abandoned'].includes(p.status)) return 'ignored:already_confirmed'; // a second event for the same payment
  const intent = typeof s.payment_intent === 'string' ? s.payment_intent : s.payment_intent?.id;
  await c.query('update payments set confirmed_at = $2, payment_intent = $3 where id = $1', [p.id, now, intent ?? null]);
  await notify(c, { advertiserId: p.advertiser_id, type: 'payment_confirmed', key: p.id, now,
    subject: `Payment of ${eur(s.amount_total ?? 0)} received`,
    body: `Thanks, we got your ${p.kind === 'initial' ? 'opening bid' : 'extra bid'} on ${at(now)}.` });

  if (p.refunded_cents + p.disputed_cents >= p.amount_cents) { // reversed before the confirmation reached us
    await c.query(`update payments set status = 'refunded' where id = $1`, [p.id]);
    if (p.kind === 'initial') await c.query(`update campaigns set status = 'cancelled', end_reason = 'payment_reversed' where id = $1`, [p.campaign_id]);
    return 'ignored:already_reversed';
  }

  const campaign = (await c.query(
    `select c.id, c.status, c.business_id, c.day, c.starts_at, b.ad_status from campaigns c join businesses b on b.id = c.business_id where c.id = $1`, [p.campaign_id])).rows[0];
  const refuse = async (reason: RefundReason) => {
    await queueRefund(c, { ...p, amount_cents: s.amount_total ?? p.amount_cents }, reason, now);
    if (p.kind === 'initial') await c.query(`update campaigns set status = 'cancelled', end_reason = $2 where id = $1`, [p.campaign_id, reason]);
    return `refund:${reason}`;
  };

  if (s.amount_total !== p.amount_cents || s.currency !== 'eur') return refuse('amount_mismatch');
  if (campaign.starts_at <= now) return refuse('bidding_closed');
  if (p.kind === 'topup') return campaign.status === 'entered' ? deliver(c, p, now) : refuse('left_ranking');

  const live = await c.query(`select 1 from campaigns where business_id = $1 and day = $2 and status in ('entered','awaiting_approval')`, [campaign.business_id, campaign.day]);
  if (live.rowCount) return refuse('duplicate_campaign');
  if (['rejected', 'suspended'].includes(campaign.ad_status)) return refuse('ad_not_approved');
  if (campaign.ad_status === 'pending' && !reviewFirst) {
    // Paid is enough: the ad publishes itself. An administrator can edit or remove it afterwards.
    await c.query(`update businesses set ad_status = 'approved', reviewed_at = $2,
        categories = case when cardinality(suggested_categories) > 0 then suggested_categories else '{other}' end where id = $1`, [campaign.business_id, now]);
    campaign.ad_status = 'approved';
  }
  if (campaign.ad_status === 'approved') return deliver(c, p, now);
  await c.query(`update payments set status = 'held' where id = $1`, [p.id]);
  await c.query(`update campaigns set status = 'awaiting_approval' where id = $1`, [p.campaign_id]);
  return 'held';
}

const idOf = (x: string | { id: string } | null | undefined) => (typeof x === 'string' ? x : x?.id ?? null);

/** Records an externally visible reversal and pushes it through to the ranking and the public totals. */
async function onReversal(c: Tx, paymentId: string | null, intent: string | null, change: { refunded?: number; disputed?: number; full?: boolean }, cause: string, now: Date) {
  const p = (await c.query('select * from payments where id::text = $1 or payment_intent = $2 for update', [paymentId ?? '', intent])).rows[0];
  if (!p) return 'ignored:unknown_payment';
  // Refund totals are cumulative and events can arrive out of order, so only ever move forward.
  const refunded = Math.min(p.amount_cents, Math.max(p.refunded_cents, change.refunded ?? 0));
  const disputed = Math.min(p.amount_cents, change.disputed ?? p.disputed_cents);
  await c.query('update payments set refunded_cents = $2, disputed_cents = $3 where id = $1', [p.id, refunded, disputed]);
  const net = p.amount_cents - refunded - disputed;

  if (p.status === 'applied') await adjustForReversal(c, p.campaign_id, cause, now);
  else if (['refund_due', 'refund_sent', 'refund_failed'].includes(p.status) && (net <= 0 || change.full)) await c.query(`update payments set status = 'refunded' where id = $1`, [p.id]);
  else if (p.status === 'held' && net <= 0) {
    await c.query(`update payments set status = 'refunded' where id = $1`, [p.id]);
    await c.query(`update campaigns set status = 'cancelled', end_reason = 'payment_reversed' where id = $1`, [p.campaign_id]);
  }
  if (refunded > p.refunded_cents) {
    await notify(c, { advertiserId: p.advertiser_id, type: 'refunded', key: `${p.id}:${refunded}`, now,
      subject: `Refund of ${eur(refunded - p.refunded_cents)} issued`,
      body: `We've refunded ${eur(refunded)} of your ${eur(p.amount_cents)} payment. Your bank may take a few days to show it. Refunded money doesn't count toward a bid.` });
  }
  return 'adjusted';
}

async function dispatch(c: Tx, e: Stripe.Event, now: Date, reviewFirst: boolean): Promise<string> {
  switch (e.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded':
      return e.data.object.payment_status === 'paid' ? onPaid(c, e.data.object, now, reviewFirst) : 'ignored:not_paid';
    case 'checkout.session.expired':
    case 'checkout.session.async_payment_failed': {
      const id = e.data.object.metadata?.payment_id ?? '';
      const p = (await c.query(`update payments set status = 'abandoned' where id::text = $1 and status = 'created' returning campaign_id, kind`, [id])).rows[0];
      if (p?.kind === 'initial') await c.query(`update campaigns set status = 'cancelled', end_reason = 'not_paid' where id = $1 and status = 'pending_payment'`, [p.campaign_id]);
      return p ? 'abandoned' : 'ignored:not_open';
    }
    case 'charge.refunded':
      return onReversal(c, e.data.object.metadata?.payment_id ?? null, idOf(e.data.object.payment_intent), { refunded: e.data.object.amount_refunded, full: e.data.object.refunded }, e.id, now);
    case 'charge.dispute.created':
      return onReversal(c, null, idOf(e.data.object.payment_intent), { disputed: e.data.object.amount }, e.id, now);
    case 'charge.dispute.closed':
      if (!['won', 'warning_closed'].includes(e.data.object.status)) return 'ignored:dispute_lost';
      return onReversal(c, null, idOf(e.data.object.payment_intent), { disputed: 0 }, e.id, now);
    case 'refund.failed': {
      const r = await c.query(`update payments set status = 'refund_failed', refund_error = $2 where id::text = $1 and status in ('refund_sent','refund_due','refunded')`,
        [e.data.object.metadata?.payment_id ?? '', e.data.object.failure_reason ?? 'unknown']);
      return r.rowCount ? 'refund_failed' : 'ignored:unknown_payment';
    }
    default:
      return 'ignored:type';
  }
}

/**
 * Applies one verified provider event. The event id is stored in the same transaction as its effects:
 * a duplicate is a no-op, and a failure rolls both back so the provider's retry gets a clean run.
 */
export async function handleWebhook(db: Db, providerName: string, e: Stripe.Event, reviewFirst = false): Promise<string> {
  return tx(db, async (c) => {
    const first = await c.query('insert into webhook_events (event_id, provider, type) values ($1,$2,$3) on conflict do nothing', [e.id, providerName, e.type]);
    if (!first.rowCount) return 'duplicate';
    const outcome = await dispatch(c, e, await lockAuction(c), reviewFirst);
    await c.query('update webhook_events set outcome = $2 where event_id = $1', [e.id, outcome]);
    return outcome;
  });
}

/** Admin decision on an advertisement. Approval is what puts a bid that is already paid into the ranking. */
export async function reviewAd(db: Db, businessId: string, decision: 'approve' | 'reject' | 'suspend', categories: string[], note: string, shown?: { name: string; description: string }) {
  return tx(db, async (c) => {
    const now = await lockAuction(c);
    const b = (await c.query('select * from businesses where id = $1 for update', [businessId])).rows[0];
    if (!b) throw notFound('Business');
    if (decision !== 'suspend' && b.ad_status !== 'pending') throw new UserError(409, 'already_reviewed', `This advertisement is already ${b.ad_status}.`);
    if (decision === 'approve' && !categories.length) throw new UserError(400, 'category_required', 'Choose at least one category.');
    const status = { approve: 'approved', reject: 'rejected', suspend: 'suspended' }[decision];
    await c.query(`update businesses set ad_status = $2, categories = case when $2 = 'approved' then $3 else categories end, review_note = $4, reviewed_at = $5 where id = $1`,
      [businessId, status, categories, note || null, now]);

    if (decision === 'approve' && shown) { // publish exactly the text the administrator saw
      await c.query('update businesses set name = $2, description = $3, auto_details = false where id = $1', [businessId, shown.name, shown.description]);
    }
    const heldBids = (await c.query(
      `select p.*, c.starts_at from payments p join campaigns c on c.id = p.campaign_id
        where c.business_id = $1 and c.status = 'awaiting_approval' and p.status = 'held' for update of p`, [businessId])).rows;
    for (const held of heldBids) {
      if (held.starts_at <= now) await closeHeld(c, held, now);
      else if (decision === 'approve') await deliver(c, held, now);
      else {
        await queueRefund(c, held, 'ad_not_approved', now);
        await c.query(`update campaigns set status = 'cancelled', end_reason = 'ad_not_approved' where id = $1`, [held.campaign_id]);
      }
    }
    if (decision === 'suspend') {
      const entries = (await c.query(`select id, starts_at from campaigns where business_id = $1 and status = 'entered' and ends_at > $2`, [businessId, now])).rows;
      for (const e of entries) {
        await withdraw(c, e.id, 'suspended', now);
        if (e.starts_at <= now) continue; // already being shown: no automatic refund
        const paid = (await c.query(`select * from payments where campaign_id = $1 and status = 'applied' and disputed_cents = 0 and refunded_cents < amount_cents for update`, [e.id])).rows;
        for (const p of paid) await queueRefund(c, p, 'suspended', now);
      }
    }
    if (decision === 'reject') {
      await notify(c, { advertiserId: b.advertiser_id, type: 'ad_rejected', key: b.id, now,
        subject: `${b.name}: advertisement not approved`, body: note || 'Your advertisement was not approved. Any payment held for it is refunded in full.' });
    }
    return status;
  });
}



async function closeHeld(c: Tx, p: any, now: Date) {
  await queueRefund(c, p, 'not_approved_in_time', now);
  await c.query(`update campaigns set status = 'cancelled', end_reason = 'not_approved_in_time' where id = $1`, [p.campaign_id]);
}

/** After closing time, refunds bids whose ad was never approved. They were never in the ranking. */
export async function refundUnapproved(c: Tx, now: Date) {
  const { rows } = await c.query(
    `select p.* from payments p join campaigns c on c.id = p.campaign_id
      where c.status = 'awaiting_approval' and p.status = 'held' and c.starts_at <= $1 for update of p`, [now]);
  for (const p of rows) await closeHeld(c, p, now);
}

/** Publishes ads that were paid while approval was still required. */
export async function publishWaiting(db: Db) {
  const { rows } = await db.query(
    `select distinct b.id, b.suggested_categories from businesses b join campaigns c on c.business_id = b.id
      where b.ad_status = 'pending' and c.status = 'awaiting_approval' and c.starts_at > $1`, [await clock(db)]);
  for (const b of rows) await reviewAd(db, b.id, 'approve', b.suggested_categories.length ? b.suggested_categories : ['other'], '');
}

/** Removes what visitors left behind who entered a link and never paid. Nothing with a payment is touched. */
export async function forgetUnpaid(db: Db) {
  await tx(db, async (c) => {
    const before = new Date((await lockAuction(c)).getTime() - 7 * 86_400_000);
    const run = (sql: string) => c.query(sql, [before]);
    await run(`delete from payments p using advertisers a where a.id = p.advertiser_id and a.password_hash is null
                 and p.status in ('created','abandoned') and p.confirmed_at is null and p.refunded_cents = 0 and p.disputed_cents = 0 and p.created_at < $1`);
    await run(`delete from campaigns c where c.status in ('pending_payment','cancelled') and c.created_at < $1
                 and not exists (select 1 from payments where campaign_id = c.id) and not exists (select 1 from auction_events where campaign_id = c.id)`);
    await run(`delete from businesses b where b.ad_status = 'pending' and b.auto_details and b.created_at < $1 and not exists (select 1 from campaigns where business_id = b.id)`);
    await run(`delete from advertisers a where a.password_hash is null and a.created_at < $1
                 and not exists (select 1 from payments where advertiser_id = a.id) and not exists (select 1 from businesses where advertiser_id = a.id)`);
    await run('delete from sessions where expires_at < $1');
    await run('delete from email_tokens where expires_at < $1');
  });
}

/** Sends queued refunds. Leased, retried with backoff, and idempotent at the provider. */
export async function processRefunds(db: Db, provider: PaymentProvider) {
  const due = await tx(db, async (c) => {
    const now = await clock(c);
    return (await c.query(
      `with due as (
         select id from payments where status = 'refund_due' and refund_next_attempt_at <= $1 and provider = $2
          order by refund_next_attempt_at limit 10 for update skip locked)
       update payments p set refund_attempts = refund_attempts + 1,
              refund_next_attempt_at = $1::timestamptz + least(power(2, refund_attempts), 360) * interval '1 minute'
         from due where p.id = due.id returning p.id, p.payment_intent, p.amount_cents, p.refunded_cents, p.refund_attempts, p.checkout_session_id`, [now, provider.name])).rows;
  });
  for (const p of due) {
    try {
      if (!p.payment_intent) throw new Error('no payment intent recorded');
      const refundId = await provider.refund({ paymentId: p.id, paymentIntent: p.payment_intent, amountCents: p.amount_cents - p.refunded_cents, sessionId: p.checkout_session_id });
      await db.query(`update payments set status = 'refund_sent', refund_id = $2, refund_error = null where id = $1 and status = 'refund_due'`, [p.id, refundId]);
    } catch (e) {
      console.error('refund attempt failed', { payment: p.id, attempt: p.refund_attempts, error: (e as Error).message });
      await db.query('update payments set refund_error = $2 where id = $1', [p.id, (e as Error).message.slice(0, 500)]);
    }
  }
}

/** Closes open checkouts once bidding for their day is over, so nobody pays only to be refunded. */
export async function closeStaleCheckouts(db: Db, provider: PaymentProvider) {
  const now = await clock(db);
  const { rows } = await db.query(
    `select p.id, p.checkout_session_id from payments p join campaigns c on c.id = p.campaign_id
      where p.status = 'created' and p.provider = $1 and p.checkout_session_id is not null and c.starts_at <= $2 limit 20`, [provider.name, now]);
  for (const p of rows) {
    try {
      await provider.expireCheckout(p.checkout_session_id);
    } catch (e) {
      // Already paid or already closed: the webhook settles it either way.
      console.warn('checkout could not be closed', { payment: p.id, error: (e as Error).message });
    }
    await db.query(`update payments set status = 'abandoned' where id = $1 and status = 'created'`, [p.id]);
  }
}
