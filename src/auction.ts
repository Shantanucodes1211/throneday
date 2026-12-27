/**
 * The auction. Companies bid during one day for their rank on the next.
 *
 * Rules:
 *  - A bid is for one calendar day in the site timezone. Bidding for it closes when that day starts.
 *  - From then until the day ends, the ranking is shown and takes no more bids.
 *  - Taking first place needs a total at least EUR 10 above the leader's. Equal totals rank by who got there first.
 *  - If the leader's own money is refunded or charged back, the highest remaining total leads.
 *
 * What is open or shown is decided by starts_at and ends_at against the clock, never by a background job.
 * Every function that changes state must run in a transaction that called lockAuction() first.
 */
import type { Queryable, Tx } from './db.ts';
import { clock } from './db.ts';
import { MIN_INCREMENT_CENTS, OPENING_BID_CENTS } from './config.ts';
import { at, dayName, eur, notify } from './notifications.ts';

export type Day = { day: string; startsAt: Date; endsAt: Date };
export type Ranked = {
  id: string; business_id: string; advertiser_id: string; name: string; url: string; description: string; categories: string[];
  day: string; starts_at: Date; ends_at: Date; eligible_cents: number; position: number;
};

/** Today and tomorrow in the site timezone. Midnight to midnight, so 23 or 25 hours when the clocks change. */
export async function days(q: Queryable, now: Date, tz: string): Promise<{ today: Day; tomorrow: Day }> {
  const { rows } = await q.query(
    `select (d + n) as day, (d + n)::timestamp at time zone $2 as starts, (d + n + 1)::timestamp at time zone $2 as ends
       from (select ($1::timestamptz at time zone $2)::date as d) x, generate_series(0, 1) n order by n`, [now, tz]);
  const [today, tomorrow] = rows.map((r) => ({ day: r.day, startsAt: r.starts, endsAt: r.ends }));
  return { today: today!, tomorrow: tomorrow! };
}

/** Best first. The recorded leader stays on top; everyone else by total, then by who reached it first. */
export const RANK_ORDER = `(c.id is not distinct from d.leader_campaign_id) desc, c.eligible_cents desc, c.eligible_reached_at, c.id`;

async function ranked(q: Queryable, where: string, params: unknown[]): Promise<Ranked[]> {
  return (await q.query(
    `select c.id, c.business_id, b.advertiser_id, b.name, b.url, b.description, b.categories, c.day, c.starts_at, c.ends_at, c.eligible_cents,
            row_number() over (order by ${RANK_ORDER})::int as position
       from campaigns c join businesses b on b.id = c.business_id left join auction_days d on d.day = c.day
      where c.status = 'entered' and ${where} order by position`, params)).rows;
}
/** The locked ranking being shown now. */
export const shownRanking = (q: Queryable, now: Date) => ranked(q, 'c.starts_at <= $1 and c.ends_at > $1', [now]);
/** The ranking still open for bids. Only the next day can be bid on, so "not started" is enough. */
export const openRanking = (q: Queryable, now: Date) => ranked(q, 'c.starts_at > $1', [now]);
const dayRanking = (q: Queryable, day: string) => ranked(q, 'c.day = $1', [day]);

export const minimumWinningBid = (rows: Pick<Ranked, 'eligible_cents'>[]) =>
  rows.length ? rows[0]!.eligible_cents + MIN_INCREMENT_CENTS : OPENING_BID_CENTS;

/** Extra payment needed to hold first place; 0 for the bid already there. */
export function amountToFirst(rows: Ranked[], campaignId: string): number {
  const own = rows.find((r) => r.id === campaignId);
  if (own?.position === 1) return 0;
  return minimumWinningBid(rows) - (own?.eligible_cents ?? 0);
}

/** Would this bid lead if its total became `total`? */
export const wouldLead = (rows: Ranked[], campaignId: string, total: number) => rows[0]?.id === campaignId || total >= minimumWinningBid(rows);

/** Takes the auction lock and reads the time after getting it, so a bid that waited past midnight is late. */
export async function lockAuction(c: Tx): Promise<Date> {
  await c.query('select 1 from auction_state for update');
  return clock(c);
}

const changed = (c: Tx) => c.query(`select pg_notify('auction', '')`);

async function event(c: Tx, type: string, campaignId: string, when: Date, amount: number | null = null) {
  await c.query(
    `insert into auction_events (type, campaign_id, amount_cents, eligible_cents, occurred_at)
     select $1, id, $3, eligible_cents, $4 from campaigns where id = $2`, [type, campaignId, amount, when]);
}

/**
 * Re-decides who leads a day after a total changed.
 * protectLeader keeps the EUR 10 rule; it is off when the leader's own total was reduced, because then
 * nobody is overtaking anybody and the highest total should simply lead.
 */
async function rerank(c: Tx, day: string, now: Date, cause: string, protectLeader = true) {
  await c.query('insert into auction_days (day) values ($1) on conflict do nothing', [day]);
  const { rows: [state] } = await c.query('select leader_campaign_id from auction_days where day = $1', [day]);
  const entries = (await c.query(
    `select id, eligible_cents from campaigns where status = 'entered' and day = $1 order by eligible_cents desc, eligible_reached_at, id`, [day])).rows;
  const current = entries.find((e) => e.id === state.leader_campaign_id);
  let leader: string | null = entries[0]?.id ?? null;
  if (current && protectLeader && entries[0].eligible_cents < current.eligible_cents + MIN_INCREMENT_CENTS) leader = current.id;
  await changed(c);
  if (leader === state.leader_campaign_id) return;

  await c.query('update auction_days set leader_campaign_id = $2 where day = $1', [day, leader]);
  if (current) await event(c, 'outbid', current.id, now);
  if (leader) await event(c, 'became_first', leader, now);

  const rows = await dayRanking(c, day);
  const open = rows[0] && rows[0].starts_at > now;
  const first = rows.find((r) => r.id === leader);
  if (first) {
    await notify(c, { advertiserId: first.advertiser_id, type: 'became_first', key: `${first.id}:${cause}`, now,
      subject: `${first.name} is #1 for ${dayName(day)}`,
      body: open
        ? `Your ${eur(first.eligible_cents)} puts you in first place for ${dayName(day)}. Another business can still take it by bidding ${eur(MIN_INCREMENT_CENTS)} more than you, until bidding closes on ${at(first.starts_at)}.`
        : `The business above you left the ranking, so you're in first place until ${at(first.ends_at)}.` });
  }
  const own = current && rows.find((r) => r.id === current.id);
  if (own && open) {
    await notify(c, { advertiserId: own.advertiser_id, type: 'outbid', key: `${own.id}:${cause}`, now,
      subject: `${own.name} is now #${own.position} for ${dayName(day)}`,
      body: `Someone outbid you on ${at(now)}. You're #${own.position} for ${dayName(day)} with ${eur(own.eligible_cents)}, and you keep a place in the ranking. Another ${eur(amountToFirst(rows, own.id))} would have put you back in first when we sent this. Bidding closes on ${at(own.starts_at)}.` });
  }
}

/** Recomputes a bid's totals from its payments; payments are the only source of truth for money. */
async function recompute(c: Tx, campaignId: string, now: Date): Promise<number> {
  const { rows: [r] } = await c.query(
    `select coalesce(sum(amount_cents) filter (where kind = 'initial'), 0)::bigint as initial,
            coalesce(sum(amount_cents) filter (where kind = 'topup'), 0)::bigint as additional,
            coalesce(sum(greatest(amount_cents - refunded_cents - disputed_cents, 0)), 0)::bigint as eligible
       from payments where campaign_id = $1 and status = 'applied'`, [campaignId]);
  await c.query(
    `update campaigns set initial_bid_cents = $2, additional_cents = $3, eligible_cents = $4,
            eligible_reached_at = case when eligible_cents = $4 then eligible_reached_at else $5 end,
            status = case when status = 'entered' and $4 = 0 then 'withdrawn' else status end,
            end_reason = case when status = 'entered' and $4 = 0 then 'payment_reversed' else end_reason end
      where id = $1`, [campaignId, r.initial, r.additional, r.eligible, now]);
  return r.eligible;
}

/** Puts a paid, approved bid into its day's ranking. Its payment must already be marked applied. */
export async function enter(c: Tx, campaignId: string, amount: number, now: Date) {
  await recompute(c, campaignId, now);
  const { rows: [r] } = await c.query(
    `update campaigns c set status = 'entered', eligible_reached_at = $2 from businesses b
      where c.id = $1 and b.id = c.business_id returning c.day, c.starts_at, b.advertiser_id, b.name`, [campaignId, now]);
  await event(c, 'entered', campaignId, now, amount);
  await rerank(c, r.day, now, `enter:${campaignId}`);
  const rows = await dayRanking(c, r.day);
  const own = rows.find((x) => x.id === campaignId)!;
  const gap = amountToFirst(rows, campaignId);
  await notify(c, { advertiserId: r.advertiser_id, type: 'entered', key: campaignId, now,
    subject: `${r.name} has a place on ${dayName(r.day)}`,
    body: `You're #${own.position} for ${dayName(r.day)} so far. ${gap ? `First place would take another ${eur(gap)} right now. ` : ''}Ranks can change until bidding closes on ${at(r.starts_at)}. After that yours is fixed for the day.` });
}

export async function addContribution(c: Tx, campaignId: string, paymentId: string, amount: number, now: Date) {
  await recompute(c, campaignId, now);
  await event(c, 'contribution', campaignId, now, amount);
  const { rows: [r] } = await c.query('select day from campaigns where id = $1', [campaignId]);
  await rerank(c, r.day, now, `payment:${paymentId}`);
}

/** Applies a refund, chargeback, or won dispute to a bid. Days that are over keep their order. */
export async function adjustForReversal(c: Tx, campaignId: string, cause: string, now: Date) {
  const { rows: [before] } = await c.query('select * from campaigns where id = $1', [campaignId]);
  const after = await recompute(c, campaignId, now);
  if (after === before.eligible_cents || before.ends_at <= now) return;

  // A chargeback decided in the advertiser's favour puts them back, as long as the day is not over.
  if (before.status === 'withdrawn' && before.end_reason === 'payment_reversed' && after > 0) {
    const live = await c.query(`select 1 from campaigns where business_id = $1 and day = $2 and status in ('entered','awaiting_approval')`, [before.business_id, before.day]);
    if (!live.rowCount) await c.query(`update campaigns set status = 'entered', end_reason = null where id = $1`, [campaignId]);
  }
  await event(c, after === 0 ? 'withdrawn' : 'adjusted', campaignId, now, after - before.eligible_cents);
  const { rows: [d] } = await c.query('select leader_campaign_id from auction_days where day = $1', [before.day]);
  const leaderReduced = d?.leader_campaign_id === campaignId && after < before.eligible_cents;
  await rerank(c, before.day, now, cause, !leaderReduced);
}

export async function withdraw(c: Tx, campaignId: string, reason: string, now: Date) {
  const { rows: [r] } = await c.query(`update campaigns set status = 'withdrawn', end_reason = $2 where id = $1 and status = 'entered' returning day`, [campaignId, reason]);
  if (!r) return;
  await event(c, 'withdrawn', campaignId, now);
  await rerank(c, r.day, now, `withdraw:${campaignId}`);
}

/** Tells everyone their final rank when a day starts, and files the day away when it ends. */
export async function announceDays(c: Tx, now: Date) {
  const started = (await c.query(
    `select distinct c.day from campaigns c join auction_days d on d.day = c.day
      where c.status = 'entered' and c.starts_at <= $1 and d.announced_at is null order by c.day`, [now])).rows;
  for (const { day } of started) {
    const rows = await dayRanking(c, day);
    await c.query('update auction_days set announced_at = $2 where day = $1', [day, now]);
    await event(c, 'won_day', rows[0]!.id, rows[0]!.starts_at);
    for (const r of rows) {
      if (r.ends_at <= now) continue; // the job was down all day: too late to be news
      await notify(c, { advertiserId: r.advertiser_id, type: 'live', key: r.id, now,
        subject: `${r.name} is #${r.position} today`,
        body: `Bidding is closed and you're #${r.position} of ${rows.length} with ${eur(r.eligible_cents)}. You're on the front page until ${at(r.ends_at)}.` });
    }
  }
  const ended = (await c.query(
    `update campaigns c set status = 'finished' from businesses b where b.id = c.business_id and c.status = 'entered' and c.ends_at <= $1
     returning c.id, c.day, b.name, b.advertiser_id, (select count(*) from clicks k where k.campaign_id = c.id and k.valid) as clicks`, [now])).rows;
  for (const e of ended) {
    await notify(c, { advertiserId: e.advertiser_id, type: 'finished', key: e.id, now,
      subject: `${e.name}: how ${dayName(e.day)} went`,
      body: `Your day is over. We sent you ${e.clicks} ${e.clicks === 1 ? 'click' : 'clicks'}. We won't renew it or charge you again. Whenever you like, you can bid for another day, starting from zero.` });
  }
  if (started.length || ended.length) await changed(c);
}

/** Queues the one-hour and ten-minute reminders. A late run sends the one that is still true, not both. */
export async function sendReminders(c: Tx, now: Date) {
  const rows = await openRanking(c, now);
  for (const r of rows) {
    const left = r.starts_at.getTime() - now.getTime();
    if (left > 3_600_000) continue;
    const gap = amountToFirst(rows, r.id);
    await notify(c, { advertiserId: r.advertiser_id, type: left <= 600_000 ? 'ten_minutes_left' : 'one_hour_left', key: r.id, now,
      subject: `${r.name}: bidding closes in ${Math.max(1, Math.round(left / 60_000))} minutes`,
      body: `You're #${r.position} for ${dayName(r.day)} with ${eur(r.eligible_cents)}. ${gap ? `First place would take another ${eur(gap)} right now. ` : ''}Bidding closes on ${at(r.starts_at)}. A payment confirmed after that is refunded.` });
  }
}
