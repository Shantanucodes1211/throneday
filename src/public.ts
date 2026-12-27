import type { Db } from './db.ts';
import { clock } from './db.ts';
import type { Config } from './config.ts';
import { MIN_INCREMENT_CENTS, OPENING_BID_CENTS, TERMS_VERSION } from './config.ts';
import { amountToFirst, days, minimumWinningBid, openRanking, RANK_ORDER, shownRanking, type Ranked } from './auction.ts';

const host = (url: string) => new URL(url).hostname.replace(/^www\./, '');

/** Both rankings, read at one moment straight from the auction tables. */
export async function liveSnapshot(db: Db, mode: string, tz: string) {
  const now = await clock(db);
  const { today, tomorrow } = await days(db, now, tz);
  const [shown, open] = await Promise.all([shownRanking(db, now), openRanking(db, now)]);
  const clicks = new Map((await db.query('select campaign_id, count(*) as n from clicks where valid and campaign_id = any($1) group by 1', [shown.map((r) => r.id)])).rows.map((r) => [r.campaign_id, r.n]));
  const card = (r: Ranked) => ({ id: r.id, position: r.position, name: r.name, host: host(r.url), description: r.description, categories: r.categories, bidCents: r.eligible_cents });
  return {
    serverTime: now, mode, timezone: tz, incrementCents: MIN_INCREMENT_CENTS,
    today: { ...today, campaigns: shown.map((r) => ({ ...card(r), validClicks: clicks.get(r.id) ?? 0 })) },
    tomorrow: {
      ...tomorrow, closesAt: tomorrow.startsAt, highestBidCents: open[0]?.eligible_cents ?? null, minimumWinningCents: minimumWinningBid(open),
      campaigns: open.map((r) => ({ ...card(r), toFirstCents: amountToFirst(open, r.id) })),
    },
  };
}
export type LiveSnapshot = Awaited<ReturnType<typeof liveSnapshot>>;

export async function publicStats(db: Db, cfg: Config) {
  const now = await clock(db);
  const traffic = (await db.query(
    `with today as (select ($1::timestamptz at time zone $2)::date as d)
     select coalesce(sum(visitors) filter (where day = d), 0)::bigint as today,
            coalesce(sum(visitors) filter (where day = d - 1), 0)::bigint as yesterday,
            coalesce(sum(visitors) filter (where day > d - 7), 0)::bigint as week,
            coalesce(sum(visitors) filter (where day > d - 30), 0)::bigint as month,
            min(day) as since
       from daily_traffic, today where day <= d`, [now, cfg.siteTimezone])).rows[0];
  // Only money that bought a campaign, for this payment mode, less anything given back.
  const paid = (await db.query(
    `select coalesce(sum(amount_cents - least(amount_cents, refunded_cents + disputed_cents)), 0)::bigint as net,
            coalesce(sum(least(amount_cents, refunded_cents + disputed_cents)), 0)::bigint as reversed, count(*) as payments
       from payments where status = 'applied' and provider = $1`, [cfg.paymentsMode])).rows[0];
  const clicks = (await db.query('select count(*) as n from clicks where valid')).rows[0].n;
  return {
    serverTime: now, mode: cfg.paymentsMode, timezone: cfg.siteTimezone,
    visitors: { today: traffic.today, yesterday: traffic.yesterday, last7Days: traffic.week, last30Days: traffic.month, measuredSince: traffic.since },
    lifetime: { confirmedCents: paid.net, reversedCents: paid.reversed, payments: paid.payments, validClicks: clicks },
  };
}

export async function recentActivity(db: Db, limit: number) {
  return (await db.query(
    `select e.id, e.type, b.name, c.day, e.amount_cents as "amountCents", e.eligible_cents as "bidCents", e.occurred_at as at
       from auction_events e join campaigns c on c.id = e.campaign_id join businesses b on b.id = c.business_id
      order by e.occurred_at desc, e.id desc limit $1`, [limit])).rows;
}

/** Past days, newest first, each with its final ranking. */
export async function archive(db: Db, before: string | null, limit = 14) {
  const now = await clock(db);
  const { rows } = await db.query(
    `with past as (
       select distinct day from campaigns where status in ('entered','finished') and ends_at <= $1 and ($2::date is null or day < $2::date) order by day desc limit $3)
     select c.day, b.name, c.initial_bid_cents as "initialCents", c.additional_cents as "additionalCents", c.eligible_cents as "finalBidCents",
            row_number() over (partition by c.day order by ${RANK_ORDER})::int as position,
            (select count(*) from clicks k where k.campaign_id = c.id and k.valid) as "validClicks"
       from past join campaigns c on c.day = past.day join businesses b on b.id = c.business_id left join auction_days d on d.day = c.day
      where c.status in ('entered','finished') order by c.day desc, position`, [now, before, limit + 1]);
  const all = [...new Set(rows.map((r) => r.day as string))];
  const page = all.slice(0, limit);
  return {
    days: page.map((day) => ({ day, campaigns: rows.filter((r) => r.day === day).map(({ day: _, ...r }) => r) })),
    next: all.length > limit ? page.at(-1)! : null,
  };
}

export const publicConfig = (cfg: Config) => ({
  mode: cfg.paymentsMode, termsVersion: TERMS_VERSION, openingBidCents: OPENING_BID_CENTS, incrementCents: MIN_INCREMENT_CENTS, siteTimezone: cfg.siteTimezone,
});
