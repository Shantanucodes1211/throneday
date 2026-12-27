/** Random auctions checked after every step against a separate, deliberately simple model of the rules. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { HOUR, world } from './helpers.ts';

type C = { name: string; total: number; reached: number; payments: { id: string; amount: number; refunded: number }[] };
type Side = { day: string; leader: C | null; entries: Map<string, C> };

for (const seed of [1, 2, 3]) {
  it(`matches the model for 120 random steps (seed ${seed})`, async () => {
    const w = await world();
    try {
      let x = seed * 7919;
      const rnd = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * n); };
      const firms = [];
      for (let i = 0; i < 6; i++) firms.push(await w.business(`Firm${i}`));
      const fresh = (day: string): Side => ({ day, leader: null, entries: new Map() });
      const start = await w.board();
      let shown = fresh(start.today.day), open = fresh(start.tomorrow.day);
      const order = (s: Side) => {
        const rest = [...s.entries.values()].filter((c) => c !== s.leader).sort((a, b) => b.total - a.total || a.reached - b.reached);
        return s.leader ? [s.leader, ...rest] : rest;
      };
      const settle = (s: Side, protect: boolean) => {
        const top = [...s.entries.values()].sort((a, b) => b.total - a.total || a.reached - b.reached)[0] ?? null;
        if (s.leader && s.entries.has(s.leader.name) && protect && top!.total < s.leader.total + 1000) return;
        s.leader = top;
      };
      for (let step = 0; step < 120; step++) {
        const f = firms[rnd(firms.length)]!;
        const action = rnd(12);
        if (action < 2) {
          w.advance((1 + rnd(9)) * HOUR);
          const s = await w.board();
          if (s.today.day !== shown.day) { shown = open; open = fresh(s.tomorrow.day); }
        } else if (action < 3) await w.worker.runOnce();
        else if (action < 5) {
          const side = rnd(2) ? shown : open;
          const own = side.entries.get(f.name);
          if (own) {
            const p = own.payments[rnd(own.payments.length)]!;
            const add = Math.min(p.amount - p.refunded, (1 + rnd(30)) * 100);
            if (add > 0) {
              p.refunded += add; own.total -= add; own.reached = step;
              await w.webhook('charge.refunded', { payment_intent: `pi_sandbox_${p.id}`, amount_refunded: p.refunded, metadata: { payment_id: p.id } });
              const wasLeader = side.leader === own;
              if (own.total === 0) side.entries.delete(f.name);
              settle(side, !wasLeader);
            }
          }
        } else {
          const own = open.entries.get(f.name);
          const euros = 10 + rnd(60);
          const r = await w.bid(f, euros, { kind: own ? 'topup' : 'initial' });
          const total = euros * 100 + (own?.total ?? 0);
          const lead: C | null = open.leader;
          const gap: boolean = lead !== null && lead !== own && total > lead.total && total < lead.total + 1000;
          assert.equal(r.status, gap ? 409 : 200, r.body);
          if (gap) continue;
          assert.equal((await w.paid(r.json.paymentId, euros)).outcome, 'applied');
          const pay = { id: r.json.paymentId, amount: euros * 100, refunded: 0 };
          if (own) { own.total = total; own.reached = step; own.payments.push(pay); }
          else open.entries.set(f.name, { name: f.name, total, reached: step, payments: [pay] });
          settle(open, true);
        }
        const live = await w.board();
        for (const [side, got] of [[shown, live.today], [open, live.tomorrow]] as const) {
          assert.equal(got.day, side.day);
          assert.deepEqual(got.campaigns.map((c: any) => [c.position, c.name, c.bidCents]), order(side).map((c, i) => [i + 1, c.name, c.total]), `step ${step}, ${got.day}`);
        }
        assert.equal(live.tomorrow.minimumWinningCents, (open.leader?.total ?? 0) + 1000);
      }
    } finally { await w.close(); }
  });
}
