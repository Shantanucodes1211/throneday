import type { Db, Tx } from './db.ts';
import { clock, tx } from './db.ts';
import type { Mailer } from './mail.ts';

export type NoticeType =
  | 'entered' | 'became_first' | 'outbid' | 'one_hour_left' | 'ten_minutes_left' | 'live' | 'finished'
  | 'payment_confirmed' | 'refund_due' | 'refunded' | 'ad_rejected';

/** bidding: optional nudges. service: optional status updates. receipt: money movements, always sent. */
const CATEGORY: Record<NoticeType, 'bidding' | 'service' | 'receipt'> = {
  became_first: 'bidding', outbid: 'bidding', one_hour_left: 'bidding', ten_minutes_left: 'bidding',
  entered: 'service', live: 'service', finished: 'service', ad_rejected: 'service',
  payment_confirmed: 'receipt', refund_due: 'receipt', refunded: 'receipt',
};

export const eur = (cents: number) =>
  new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR', minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);

/** Readable time for messages. UTC, because we don't know where the reader is. */
export const at = (d: Date) => `${new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC' }).format(d)} UTC`;

/** "Tuesday 12 January", from a plain YYYY-MM-DD. */
export const dayName = (day: string) => new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));

/** Queues a notification in the caller's transaction, so it exists only if the change it reports does. */
export async function notify(c: Tx, n: { advertiserId: string; type: NoticeType; key: string; subject: string; body: string; now: Date }) {
  const cat = CATEGORY[n.type];
  await c.query(
    `insert into notifications (advertiser_id, type, dedupe_key, subject, body, created_at)
     select id, $2, $3, $4, $5, $6 from advertisers
      where id = $1 and ($7 = 'receipt' or ($7 = 'bidding' and notify_bidding) or ($7 = 'service' and notify_service))
     on conflict (advertiser_id, dedupe_key) do nothing`,
    [n.advertiserId, n.type, `${n.type}:${n.key}`, n.subject, n.body, n.now, cat]);
}

/** Sends queued email. Rows are leased first, so several workers never send the same one at once. */
export async function deliverEmails(db: Db, mailer: Mailer, publicOrigin: string) {
  const batch = await tx(db, async (c) => {
    const now = await clock(c);
    return (await c.query(
      `with due as (
         select id from notifications where email_status = 'queued' and email_next_attempt_at <= $1
          order by id limit 20 for update skip locked)
       update notifications n set email_attempts = email_attempts + 1,
              email_next_attempt_at = $1::timestamptz + least(power(2, email_attempts), 60) * interval '1 minute'
         from due, advertisers a
        where n.id = due.id and a.id = n.advertiser_id
       returning n.id, n.subject, n.body, n.email_attempts, a.email, a.email_verified_at`, [now])).rows;
  });
  for (const n of batch) {
    let status = 'queued';
    if (!n.email_verified_at) status = 'skipped'; // never mail an address nobody has proved they own
    else {
      try {
        await mailer.send(n.email, n.subject, `${n.body}\n\nChange which notifications you get: ${publicOrigin}/advertise#notifications`);
        status = 'sent';
      } catch (e) {
        console.error('email failed', { notification: n.id, attempt: n.email_attempts, error: (e as Error).message });
        if (n.email_attempts >= 6) status = 'failed';
      }
    }
    if (status !== 'queued') await db.query('update notifications set email_status = $2 where id = $1', [n.id, status]);
  }
}
