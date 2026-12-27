import type { Db } from './db.ts';
import { clock } from './db.ts';
import type { Config } from './config.ts';
import { MIN_INCREMENT_CENTS, OPENING_BID_CENTS, TERMS_VERSION } from './config.ts';
import { amountToFirst, minimumWinningBid, ranking } from './auction.ts';

const host = (url: string) => new URL(url).hostname.replace(/^www\./, '');

/** Everything the live leaderboard shows. Read straight from the ranking query, never cached past an expiry. */
export async function liveSnapshot(db: Db, mode: string) {
  const now = await clock(db);
  const rows = await ranking(db, now);
  const clicks = new Map((await db.query('select campaign_id, count(*) as n from clicks where valid and campaign_id = any($1) group by 1', [rows.map((r) => r.id)])).rows.map((r) => [r.campaign_id, r.n]));
  return {
    serverTime: now, mode, activeAdvertisers: rows.length,
    highestBidCents: rows[0]?.eligible_cents ?? null,
    minimumWinningCents: minimumWinningBid(rows),
    incrementCents: MIN_INCREMENT_CENTS,
    campaigns: rows.map((r) => ({
      id: r.id, position: r.position, name: r.name, host: host(r.url), description: r.description, categories: r.categories,
      bidCents: r.eligible_cents, activatedAt: r.activated_at, expiresAt: r.expires_at,
      toFirstCents: amountToFirst(rows, r.id), validClicks: clicks.get(r.id) ?? 0,
    })),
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
    `select e.id, e.type, b.name, e.amount_cents as "amountCents", e.eligible_cents as "bidCents", e.occurred_at as at
       from auction_events e join campaigns c on c.id = e.campaign_id join businesses b on b.id = c.business_id
      order by e.occurred_at desc, e.id desc limit $1`, [limit])).rows;
}

export async function archive(db: Db, before: string | null, limit = 25) {
  const now = await clock(db);
  const [at, id] = before?.split('_') ?? [];
  const { rows } = await db.query(
    `select c.id, b.name, c.activated_at as "activatedAt", c.expires_at as "expiresAt",
            case when c.status = 'active' then 'expired' else c.status end as status, c.end_reason as "endReason",
            c.initial_bid_cents as "initialCents", c.additional_cents as "additionalCents", c.eligible_cents as "finalBidCents",
            c.best_position as "bestPosition", (select count(*) from clicks k where k.campaign_id = c.id and k.valid) as "validClicks"
       from campaigns c join businesses b on b.id = c.business_id
      where c.activated_at is not null and (c.expires_at <= $1 or c.status <> 'active')
        and ($2::timestamptz is null or (c.expires_at, c.id) < ($2::timestamptz, $3::uuid))
      order by c.expires_at desc, c.id desc limit $4`, [now, at ?? null, id ?? null, limit + 1]);
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return { campaigns: page, next: rows.length > limit ? `${last.expiresAt.toISOString()}_${last.id}` : null };
}

export const publicConfig = (cfg: Config) => ({
  mode: cfg.paymentsMode, termsVersion: TERMS_VERSION, openingBidCents: OPENING_BID_CENTS, incrementCents: MIN_INCREMENT_CENTS, siteTimezone: cfg.siteTimezone,
});
