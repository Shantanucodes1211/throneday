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
  return { day: day as string, visitor: createHash('sha256').update(salt).update(ip).update('\0').update(ua).digest().subarray(0, 16) };
}

export async function recordPageview(db: Db, tz: string, ip: string, ua: string | undefined): Promise<boolean> {
  if (isBot(ua)) return false;
  await tx(db, async (c) => {
    const { day, visitor } = await visitorHash(c, await clock(c), tz, ip, ua!);
    const isNew = (await c.query('insert into daily_visitors (day, visitor) values ($1, $2) on conflict do nothing', [day, visitor])).rowCount;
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
    const { visitor } = await visitorHash(c, now, tz, r.ip, r.ua ?? '');
    let reason: string | null = isBot(r.ua) ? 'bot' : r.viewerId === row.advertiser_id ? 'own_ad' : null;
    if (!reason) {
      await c.query('select pg_advisory_xact_lock(hashtextextended($1, 0))', [`${r.campaignId}:${visitor.toString('hex')}`]);
      const repeat = await c.query(`select 1 from clicks where campaign_id = $1 and visitor = $2 and valid and at > $3::timestamptz - interval '30 minutes' limit 1`, [r.campaignId, visitor, now]);
      if (repeat.rowCount) reason = 'repeat';
    }
    await c.query('insert into clicks (campaign_id, placement, visitor, valid, invalid_reason, at) values ($1,$2,$3,$4,$5,$6)', [r.campaignId, r.placement, visitor, !reason, reason, now]);
    return row.url as string;
  });
}
