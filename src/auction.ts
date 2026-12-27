/**
 * The auction. Every function that changes state must run in a transaction that called lockAuction() first.
 *
 * Rules:
 *  - A campaign is active from activation until exactly 24 hours later. Top-ups never move that.
 *  - Taking first place from an active leader needs a cumulative bid at least EUR 10 above theirs.
 *  - When the leader expires, leaves, or has money clawed back, the highest remaining bid leads.
 *  - Equal bids rank by who reached the amount first.
 */
import type { Queryable, Tx } from './db.ts';
import { clock } from './db.ts';
import { MIN_INCREMENT_CENTS, OPENING_BID_CENTS } from './config.ts';
import { at, eur, notify } from './notifications.ts';

export type Ranked = {
  id: string; business_id: string; advertiser_id: string; name: string; url: string; description: string; categories: string[];
  activated_at: Date; expires_at: Date; eligible_cents: number; initial_bid_cents: number; additional_cents: number; position: number;
};

/**
 * Current ranking at `now`. Filters on expires_at itself, so an expired campaign is gone even when no
 * background job has run; if the stored leader has expired, the next highest bid sorts first by itself.
 */
export async function ranking(q: Queryable, now: Date): Promise<Ranked[]> {
  const { rows } = await q.query(
    `select c.id, c.business_id, b.advertiser_id, b.name, b.url, b.description, b.categories, c.activated_at, c.expires_at,
            c.eligible_cents, c.initial_bid_cents, c.additional_cents,
            row_number() over (order by (c.id is not distinct from s.leader_campaign_id) desc,
                                        c.eligible_cents desc, c.eligible_reached_at, c.id)::int as position
       from campaigns c join businesses b on b.id = c.business_id cross join auction_state s
      where c.status = 'active' and c.expires_at > $1
      order by position`, [now]);
  return rows;
}

export const minimumWinningBid = (rows: Pick<Ranked, 'eligible_cents'>[]) =>
  rows.length ? rows[0]!.eligible_cents + MIN_INCREMENT_CENTS : OPENING_BID_CENTS;

/** Extra payment needed to hold first place; 0 for the campaign already there. */
export function amountToFirst(rows: Ranked[], campaignId: string): number {
  const own = rows.find((r) => r.id === campaignId);
  if (own?.position === 1) return 0;
  return minimumWinningBid(rows) - (own?.eligible_cents ?? 0);
}

async function event(c: Tx, type: string, campaignId: string, at: Date, amount: number | null = null) {
  await c.query(
    `insert into auction_events (type, campaign_id, amount_cents, eligible_cents, occurred_at)
     select $1, id, $3, eligible_cents, $4 from campaigns where id = $2`, [type, campaignId, amount, at]);
}

/** Takes the auction lock, reads the time after getting it, and retires every campaign that is over. */
export async function lockAuction(c: Tx): Promise<Date> {
  const { rows: [state] } = await c.query('select leader_campaign_id from auction_state for update');
  const now = await clock(c);
  const original: string | null = state.leader_campaign_id;
  let leader = original;

  // One at a time in expiry order: if this runs late, each promotion is still recorded at the moment it happened.
  const due = (await c.query(
    `select c.id, c.expires_at, c.eligible_cents, b.advertiser_id, b.name
       from campaigns c join businesses b on b.id = c.business_id
      where c.status = 'active' and c.expires_at <= $1 order by c.expires_at, c.id`, [now])).rows;
  for (const d of due) {
    await c.query(`update campaigns set status = 'expired', end_reason = 'expired' where id = $1`, [d.id]);
    await event(c, 'expired', d.id, d.expires_at);
    await notify(c, { advertiserId: d.advertiser_id, type: 'expired', key: d.id, now,
      subject: `${d.name}: that's your 24 hours`,
      body: `Your campaign finished on ${at(d.expires_at)} with a bid of ${eur(d.eligible_cents)}. We won't renew it or charge you again. You can start another one whenever you like, and it begins from zero.` });
    if (d.id === leader) {
      const next = (await c.query(
        `select id from campaigns where status = 'active' and expires_at > $1
          order by eligible_cents desc, eligible_reached_at, id limit 1`, [d.expires_at])).rows[0];
      leader = next?.id ?? null;
      if (leader) await event(c, 'became_first', leader, d.expires_at);
    }
  }
  if (leader !== original) await setLeader(c, leader, now, `expiry:${original}`);
  else if (due.length) await c.query(`select pg_notify('auction', '')`);
  return now;
}

async function setLeader(c: Tx, leader: string | null, now: Date, cause: string) {
  await c.query('update auction_state set leader_campaign_id = $1', [leader]);
  await c.query(`select pg_notify('auction', '')`);
  if (!leader) return;
  await c.query('update campaigns set best_position = 1 where id = $1', [leader]);
  const r = (await ranking(c, now)).find((x) => x.id === leader)!;
  await notify(c, { advertiserId: r.advertiser_id, type: 'became_first', key: `${leader}:${cause}`, now,
    subject: `${r.name} is in first place`,
    body: `Your ${eur(r.eligible_cents)} bid put you in first place on ${at(now)}. Another business can take it by bidding ${eur(MIN_INCREMENT_CENTS)} more than you. Your campaign runs until ${at(r.expires_at)}.` });
}

/**
 * Re-decides who leads after a bid changed.
 * protectLeader keeps the EUR 10 rule; it is off when the leader's own bid was reduced, because then
 * nobody is overtaking anybody and the highest bid should simply lead.
 */
export async function rerank(c: Tx, now: Date, cause: string, protectLeader = true) {
  const { rows: [state] } = await c.query('select leader_campaign_id from auction_state');
  const active = (await c.query(
    `select id, eligible_cents from campaigns where status = 'active' and expires_at > $1
      order by eligible_cents desc, eligible_reached_at, id`, [now])).rows;
  const current = active.find((a) => a.id === state.leader_campaign_id);
  const top = active[0];
  let leader = top?.id ?? null;
  if (current && protectLeader && top.eligible_cents < current.eligible_cents + MIN_INCREMENT_CENTS) leader = current.id;

  if (leader === state.leader_campaign_id) {
    await c.query(`select pg_notify('auction', '')`);
  } else {
    if (current) await event(c, 'outbid', current.id, now);
    if (leader) await event(c, 'became_first', leader, now);
    await setLeader(c, leader, now, cause);
  }

  const rows = await ranking(c, now);
  for (const r of rows) {
    await c.query('update campaigns set best_position = least(coalesce(best_position, $2), $2) where id = $1 and best_position is distinct from 1', [r.id, r.position]);
  }
  if (current && leader !== current.id) {
    const own = rows.find((r) => r.id === current.id)!;
    await notify(c, { advertiserId: own.advertiser_id, type: 'outbid', key: `${own.id}:${cause}`, now,
      subject: `${own.name} is no longer in first place`,
      body: `Someone outbid you on ${at(now)}. You're now in position ${own.position} with ${eur(own.eligible_cents)}, and you stay on the board until ${at(own.expires_at)}. Another ${eur(amountToFirst(rows, own.id))} would have put you back in first when we sent this. It wouldn't give you more time.` });
  }
}

/** Would this campaign lead if its cumulative bid became `total`? */
export function wouldLead(rows: Ranked[], campaignId: string, total: number): boolean {
  return rows[0]?.id === campaignId || total >= minimumWinningBid(rows);
}

/** Recomputes a campaign's totals from its payments; payments are the only source of truth for money. */
async function recompute(c: Tx, campaignId: string, now: Date): Promise<number> {
  const { rows: [r] } = await c.query(
    `with t as (
       select coalesce(sum(amount_cents) filter (where kind = 'initial'), 0)::bigint as initial,
              coalesce(sum(amount_cents) filter (where kind = 'topup'), 0)::bigint as additional,
              coalesce(sum(greatest(amount_cents - refunded_cents - disputed_cents, 0)), 0)::bigint as eligible
         from payments where campaign_id = $1 and status = 'applied')
     select * from t`, [campaignId]);
  await c.query(
    `update campaigns set initial_bid_cents = $2, additional_cents = $3, eligible_cents = $4,
            eligible_reached_at = case when eligible_cents = $4 then eligible_reached_at else $5 end,
            status = case when status = 'active' and $4 = 0 then 'withdrawn' else status end,
            end_reason = case when status = 'active' and $4 = 0 then 'payment_reversed' else end_reason end
      where id = $1`, [campaignId, r.initial, r.additional, r.eligible, now]);
  return r.eligible;
}

/** Starts the 24 hours. The initial payment must already be marked applied. */
export async function activate(c: Tx, campaignId: string, amount: number, now: Date) {
  await recompute(c, campaignId, now);
  const { rows: [r] } = await c.query(
    `update campaigns c set status = 'active', activated_at = $2, expires_at = $2::timestamptz + interval '24 hours', eligible_reached_at = $2
       from businesses b where c.id = $1 and b.id = c.business_id returning c.expires_at, b.advertiser_id, b.name`, [campaignId, now]);
  await event(c, 'activated', campaignId, now, amount);
  await rerank(c, now, `activate:${campaignId}`);
  const rows = await ranking(c, now);
  const own = rows.find((x) => x.id === campaignId)!;
  const gap = amountToFirst(rows, campaignId);
  await notify(c, { advertiserId: r.advertiser_id, type: 'activated', key: campaignId, now,
    subject: `${r.name} is live for 24 hours`,
    body: `You're in position ${own.position}, and your campaign runs until ${at(r.expires_at)}. ${gap ? `First place would take another ${eur(gap)} right now.` : 'Another business can outbid you at any time.'}` });
}

/** Adds an applied top-up. Deliberately touches neither activated_at nor expires_at. */
export async function addContribution(c: Tx, campaignId: string, paymentId: string, amount: number, now: Date) {
  await recompute(c, campaignId, now);
  await event(c, 'contribution', campaignId, now, amount);
  await rerank(c, now, `payment:${paymentId}`);
}

/** Applies a refund, chargeback, or won dispute to a campaign's bid. */
export async function adjustForReversal(c: Tx, campaignId: string, cause: string, now: Date) {
  const { rows: [before] } = await c.query('select status, end_reason, eligible_cents, expires_at, business_id from campaigns where id = $1', [campaignId]);
  const after = await recompute(c, campaignId, now);
  if (after === before.eligible_cents) return;

  // A chargeback decided in the advertiser's favour inside the original 24 hours puts them back, same expiry.
  if (before.status === 'withdrawn' && before.end_reason === 'payment_reversed' && after > 0 && before.expires_at > now) {
    const live = await c.query(`select 1 from campaigns where business_id = $1 and status in ('active','awaiting_approval')`, [before.business_id]);
    if (!live.rowCount) await c.query(`update campaigns set status = 'active', end_reason = null where id = $1`, [campaignId]);
  }
  await event(c, after === 0 ? 'withdrawn' : 'adjusted', campaignId, now, after - before.eligible_cents);
  const { rows: [state] } = await c.query('select leader_campaign_id from auction_state');
  const leaderReduced = state.leader_campaign_id === campaignId && after < before.eligible_cents;
  await rerank(c, now, cause, !leaderReduced);
}

export async function withdraw(c: Tx, campaignId: string, reason: string, now: Date) {
  await c.query(`update campaigns set status = 'withdrawn', end_reason = $2 where id = $1 and status = 'active'`, [campaignId, reason]);
  await event(c, 'withdrawn', campaignId, now);
  await rerank(c, now, `withdraw:${campaignId}`);
}

/** Queues the one-hour and ten-minute reminders. A late run sends the one that is still true, not both. */
export async function sendReminders(c: Tx, now: Date) {
  const rows = await ranking(c, now);
  for (const r of rows) {
    const left = r.expires_at.getTime() - now.getTime();
    if (left > 3_600_000) continue;
    const type = left <= 600_000 ? 'ten_minutes_left' as const : 'one_hour_left' as const;
    const gap = amountToFirst(rows, r.id);
    await notify(c, { advertiserId: r.advertiser_id, type, key: r.id, now,
      subject: `${r.name}: ${Math.max(1, Math.round(left / 60_000))} minutes left`,
      body: `Your campaign ends on ${at(r.expires_at)}. You're in position ${r.position} with ${eur(r.eligible_cents)}. ${gap ? `First place would take another ${eur(gap)} right now. ` : ''}Adding to your bid won't give you more time, and we won't renew anything for you.` });
  }
}
