import { createHash, randomBytes } from 'node:crypto';
import type { Db, Queryable } from './db.ts';
import { clock, tx } from './db.ts';

const BOT = /bot|crawl|spider|slurp|preview|headless|lighthouse|monitor|curl|wget|python|java\/|go-http|axios|node|scrapy|facebookexternalhit/i;
export const isBot = (ua: string | undefined) => !ua || ua.length < 20 || BOT.test(ua);

/** A visitor id that works for one calendar day and cannot be traced back once that day's salt is deleted. */
async function visitorHash(q: Queryable, now: Date, tz: string, ip: string, ua: string) {
  const { rows: [{ day }] } = await q.query('select ($1::timestamptz at time zone $2)::date as day', [now, tz]);
  await q.query('insert into traffic_salts (day, salt) values ($1, $2) on conflict do nothing', [day, randomBytes(32)]);
  const { rows: [{ salt }] } = await q.query('select salt from traffic_salts where day = $1', [day]);
  const hash = (...parts: string[]) => parts.reduce((h, p) => h.update(p).update('\0'), createHash('sha256').update(salt)).digest().subarray(0, 16);
  return { day: day as string, visitor: hash(ip, ua), net: hash('net', ip) };
}

/** Offices and mobile networks share addresses, so allow some; a script inventing browsers gets no further. */
const VISITORS_PER_ADDRESS = 20;
const CLICKS_PER_ADDRESS = 5;

export async function recordPageview(db: Db, tz: string, ip: string, ua: string | undefined): Promise<boolean> {
  if (isBot(ua)) return false;
  await tx(db, async (c) => {
    const { day, visitor, net } = await visitorHash(c, await clock(c), tz, ip, ua!);
    await c.query('select pg_advisory_xact_lock(hashtextextended($1, 2))', [net.toString('hex')]);
    const { rows: [seen] } = await c.query('select count(*) as n, coalesce(bool_or(visitor = $3), false) as known from daily_visitors where day = $1 and net = $2', [day, net, visitor]);
    if (!seen.known && seen.n >= VISITORS_PER_ADDRESS) return;
    const isNew = (await c.query('insert into daily_visitors (day, visitor, net) values ($1, $2, $3) on conflict do nothing', [day, visitor, net])).rowCount;
    await c.query(
      `insert into daily_traffic (day, visitors, pageviews) values ($1, $2, 1)
       on conflict (day) do update set visitors = daily_traffic.visitors + excluded.visitors, pageviews = daily_traffic.pageviews + 1`, [day, isNew]);
  });
  return true;
}

/** Drops salts and visitor hashes once no day can still need them. Daily totals stay. */
export async function forgetVisitors(db: Db, tz: string) {
  const now = await clock(db);
  for (const t of ['daily_visitors', 'traffic_salts']) await db.query(`delete from ${t} where day < ($1::timestamptz at time zone $2)::date - 1`, [now, tz]);
}

export type Placement = 'leaderboard' | 'hero' | 'search';

/** Records an outbound click and returns where to send the visitor, or null if the business is not being shown today. */
export async function recordClick(db: Db, tz: string, r: { campaignId: string; placement: Placement; ip: string; ua?: string; prefetch: boolean; viewerId?: string }) {
  return tx(db, async (c) => {
    const now = await clock(c);
    const row = (await c.query(
      `select b.url, b.advertiser_id from campaigns c join businesses b on b.id = c.business_id
        where c.id = $1 and c.status = 'entered' and c.starts_at <= $2 and c.ends_at > $2`, [r.campaignId, now])).rows[0];
    if (!row) return null;
    if (r.prefetch) return row.url as string;
    const { visitor, net } = await visitorHash(c, now, tz, r.ip, r.ua ?? '');
    let reason: string | null = isBot(r.ua) ? 'bot' : r.viewerId === row.advertiser_id ? 'own_ad' : null;
    if (!reason) {
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${r.campaignId}:${net.toString('hex')}`]);
      const repeat = await c.query(`select 1 from clicks where campaign_id = $1 and visitor = $2 and valid and at > $3::timestamptz - interval '30 minutes' limit 1`, [r.campaignId, visitor, now]);
      if (repeat.rowCount) reason = 'repeat';
      else if ((await c.query(`select count(*) as n from clicks where campaign_id = $1 and net = $2 and valid and at > $3::timestamptz - interval '24 hours'`, [r.campaignId, net, now])).rows[0].n >= CLICKS_PER_ADDRESS) reason = 'too_many';
    }
    await c.query('insert into clicks (campaign_id, placement, visitor, valid, invalid_reason, at, net) values ($1,$2,$3,$4,$5,$6,$7)', [r.campaignId, r.placement, visitor, !reason, reason, now, net]);
    return row.url as string;
  });
}
