import type { ServerResponse } from 'node:http';
import pg from 'pg';
import type { Db } from './db.ts';
import { liveSnapshot, type LiveSnapshot } from './public.ts';

const MAX_STREAMS = 5000;
const MAX_PER_IP = 20;

/**
 * Pushes the leaderboard over server-sent events. Refreshes on Postgres NOTIFY (so every app instance hears
 * about every change), at the exact moment the next campaign expires, and every 15 seconds as a clock sync.
 */
export function createLive(db: Db, databaseUrl: string, mode: string) {
  const streams = new Map<ServerResponse, string>();
  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let again = false;
  let stopped = false;
  let listener: pg.Client | undefined;

  const write = (res: ServerResponse, s: LiveSnapshot) => {
    // A reader too slow to drain 1 MB is dropped; EventSource reconnects by itself.
    if (res.writableLength > 1_000_000) return res.destroy();
    res.write(`event: leaderboard\ndata: ${JSON.stringify(s)}\n\n`);
  };

  async function refresh() {
    if (stopped) return;
    if (running) { again = true; return; }
    running = true;
    clearTimeout(timer);
    let wait = 15_000;
    try {
      const s = await liveSnapshot(db, mode);
      for (const res of streams.keys()) write(res, s);
      for (const c of s.campaigns) wait = Math.min(wait, c.expiresAt.getTime() - s.serverTime.getTime() + 5);
    } catch (e) {
      console.error('leaderboard refresh failed', (e as Error).message);
      wait = 2000;
    }
    running = false;
    if (stopped) return;
    timer = setTimeout(refresh, again ? 100 : Math.max(20, wait));
    again = false;
  }

  async function listen() {
    if (stopped) return;
    const c = new pg.Client({ connectionString: databaseUrl, keepAlive: true });
    listener = c;
    let retried = false;
    const retry = (e?: Error) => {
      if (stopped || retried) return;
      retried = true;
      console.error('auction listener lost, reconnecting', e?.message ?? '');
      c.end().catch(() => {});
      setTimeout(listen, 2000).unref();
    };
    c.on('error', retry);
    c.on('end', () => retry());
    c.on('notification', refresh);
    try { await c.connect(); await c.query('listen auction'); await refresh(); } catch (e) { retry(e as Error); }
  }

  return {
    start: listen,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      for (const res of streams.keys()) res.end();
      await listener?.end().catch(() => {});
    },
    /** Returns false when full; the client then falls back to polling /api/live. */
    async add(res: ServerResponse, ip: string, headers: Record<string, string>) {
      if (streams.size >= MAX_STREAMS || [...streams.values()].filter((x) => x === ip).length >= MAX_PER_IP) return false;
      streams.set(res, ip);
      res.on('close', () => streams.delete(res));
      res.writeHead(200, { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
      try { write(res, await liveSnapshot(db, mode)); } catch { res.destroy(); }
      return true;
    },
  };
}
