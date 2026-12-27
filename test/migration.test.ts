/** Upgrades a database that still holds rolling 24-hour campaigns. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { connect, migrate } from '../src/db.ts';
import { createDatabase, DB_URL } from './helpers.ts';

it('turns rolling campaigns into history without losing a payment', async () => {
  await createDatabase();
  const db = connect(DB_URL);
  try {
    await db.query('drop schema public cascade; create schema public');
    await db.query(await readFile(new URL('../migrations/001_init.sql', import.meta.url), 'utf8'));
    await db.query(`create table schema_migrations (name text primary key, applied_at timestamptz not null default now()); insert into schema_migrations (name) values ('001_init.sql')`);
    const a = (await db.query(`insert into advertisers (email, password_hash) values ('a@b.dev', 'x') returning id`)).rows[0].id;
    for (const [status, active] of [['active', true], ['expired', true], ['withdrawn', true], ['awaiting_approval', false], ['pending_payment', false], ['cancelled', false]] as const) {
      const b = (await db.query(`insert into businesses (advertiser_id, name, url, description) values ($1, $2, 'https://x.com', 'Ten characters') returning id`, [a, status])).rows[0].id;
      const c = (await db.query(`insert into campaigns (business_id, status, activated_at, expires_at, initial_bid_cents, eligible_cents) values ($1, $2, $3::timestamptz, $3::timestamptz + interval '24 hours', 1000, 1000) returning id`,
        [b, status, active ? '2026-12-20T10:00:00Z' : null])).rows[0].id;
      await db.query(`insert into payments (advertiser_id, campaign_id, kind, amount_cents, status, target, fallback, terms_version, provider, idempotency_key, request_hash) values ($1, $2, 'initial', 1000, $4, 'any', 'keep', 't', 'sandbox', $3, 'h')`,
        [a, c, `key-${status}`, status === 'awaiting_approval' ? 'held' : 'applied']);
    }
    await migrate(db); await migrate(db);
    const rows = (await db.query(`select b.name, c.status, c.day, c.starts_at < clock_timestamp() as started from campaigns c join businesses b on b.id = c.business_id order by b.name`)).rows;
    assert.deepEqual(rows.map((r) => [r.name, r.status]), [['active', 'finished'], ['awaiting_approval', 'awaiting_approval'], ['cancelled', 'cancelled'], ['expired', 'finished'], ['pending_payment', 'cancelled'], ['withdrawn', 'withdrawn']]);
    assert.ok(rows.every((r) => r.started), 'so the closing job refunds the one still waiting');
    assert.equal(rows[0].day, '2026-12-20');
    assert.equal((await db.query('select count(*) as n from payments')).rows[0].n, 6);
  } finally { await db.end(); }
});
