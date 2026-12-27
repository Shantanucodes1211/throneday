import type { Db } from './db.ts';
import { tx } from './db.ts';
import type { Config } from './config.ts';
import type { PaymentProvider } from './provider.ts';
import type { Mailer } from './mail.ts';
import { announceDays, lockAuction, sendReminders } from './auction.ts';
import { closeStaleCheckouts, forgetUnpaid, processRefunds, publishWaiting, refundUnapproved } from './payments.ts';
import { deliverEmails } from './notifications.ts';
import { classifyPending, type Classifier } from './matching.ts';
import type { Site } from './sitefetch.ts';
import { forgetVisitors } from './traffic.ts';

/**
 * Background work. Nothing here decides who may advertise: reads compare each day's start and end with the clock, so if this
 * stops, the ranking stays right and only reminders, refunds and email wait. Safe on several instances.
 */
export function createWorker(d: { db: Db; cfg: Config; provider: PaymentProvider; mailer: Mailer; ai: Classifier | null; fetchPage?: (url: string) => Promise<Site> }) {
  const jobs: [string, () => Promise<unknown>][] = [
    ...(d.cfg.reviewFirst ? [] : [['publishing', () => publishWaiting(d.db)] as [string, () => Promise<unknown>]]),
    ['auction', () => tx(d.db, async (c) => {
      const now = await lockAuction(c);
      await refundUnapproved(c, now);
      await announceDays(c, now);
      await sendReminders(c, now);
    })],
    ['stale checkouts', () => closeStaleCheckouts(d.db, d.provider)],
    ['refunds', () => processRefunds(d.db, d.provider)],
    ['email', () => deliverEmails(d.db, d.mailer, d.cfg.publicOrigin)],
    ['classification', () => classifyPending(d.db, d.ai, d.fetchPage)],
    ['cleanup', async () => { await forgetVisitors(d.db, d.cfg.siteTimezone); await forgetUnpaid(d.db); }],
  ];
  const timers = new Map<string, NodeJS.Timeout>();
  let stopped = false;
  return {
    async runOnce() { for (const [, job] of jobs) await job(); },
    start(everyMs = 3000) {
      for (const [name, job] of jobs) {
        const loop = async () => {
          try { await job(); } catch (e) { console.error(`job "${name}" failed`, (e as Error).message); }
          if (!stopped) timers.set(name, setTimeout(loop, name === 'cleanup' ? 3_600_000 : everyMs));
        };
        void loop();
      }
    },
    stop() { stopped = true; timers.forEach(clearTimeout); },
  };
}
