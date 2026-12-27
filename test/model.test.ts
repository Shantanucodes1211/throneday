/** Random auctions checked after every step against a separate, deliberately simple model of the rules. */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, HOUR, world } from './helpers.ts';

type C = { name: string; total: number; reached: number; expires: number; payments: { id: string; amount: number; refunded: number }[] };

for (const seed of [1, 2, 3]) {
  it(`matches the model for 120 random steps (seed ${seed})`, async () => {
    const w = await world();
    try {
      let x = seed * 7919;
      const rnd = (n: number) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * n); };
      const firms = [];
      for (let i = 0; i < 6; i++) firms.push(await w.business(`Firm${i}`));
      const model = new Map<string, C>();
      let leader = null as C | null;
      let step = 0;
      const top = (list: C[]) => [...list].sort((a, b) => b.total - a.total || a.reached - b.reached)[0] ?? null;
      const expire = (now: number) => {
        for (const c of [...model.values()].filter((c) => c.expires <= now).sort((a, b) => a.expires - b.expires)) {
          model.delete(c.name);
          if (leader === c) leader = top([...model.values()].filter((o) => o.expires > c.expires));
        }
      };
      const settle = (protect: boolean) => {
        const t = top([...model.values()]);
        if (leader && model.has(leader.name) && protect && t!.total < leader.total + 1000) return;
        leader = t;
      };
      for (; step < 120; step++) {
        const f = firms[rnd(firms.length)]!;
        const action = rnd(10);
        expire(+new Date((await w.board()).serverTime));
        const own = model.get(f.name);
        if (action < 2) w.advance((1 + rnd(9)) * HOUR);
        else if (action < 3) await w.worker.runOnce();
        else if (action < 4 && own) {
          const p = own.payments[rnd(own.payments.length)]!;
          const add = Math.min(p.amount - p.refunded, (1 + rnd(30)) * 100);
          if (add > 0) {
            p.refunded += add;
            await w.webhook('charge.refunded', { payment_intent: `pi_sandbox_${p.id}`, amount_refunded: p.refunded, metadata: { payment_id: p.id } });
            const wasLeader = leader === own;
            own.total -= add; own.reached = step;
            if (own.total === 0) { model.delete(f.name); if (wasLeader) leader = null; }
            settle(!wasLeader);
          }
        } else {
          const euros = 10 + rnd(60);
          const r = await w.bid(f, euros, { kind: own ? 'topup' : 'initial' });
          const total = euros * 100 + (own?.total ?? 0);
          const gap: boolean = leader !== null && leader !== own && total > leader.total && total < leader.total + 1000;
          assert.equal(r.status, gap ? 409 : 200, r.body);
          if (gap) continue;
          assert.equal((await w.paid(r.json.paymentId, euros)).outcome, 'applied');
          const pay = { id: r.json.paymentId, amount: euros * 100, refunded: 0 };
          if (own) { own.total = total; own.reached = step; own.payments.push(pay); }
          else model.set(f.name, { name: f.name, total, reached: step, expires: +(await w.campaign(f)).expires_at, payments: [pay] });
          settle(true);
        }
        const live = await w.board();
        expire(+new Date(live.serverTime));
        const rest = [...model.values()].filter((c) => c !== leader).sort((a, b) => b.total - a.total || a.reached - b.reached);
        const want: unknown[] = [...(leader ? [leader] : []), ...rest].map((c: C, i) => [i + 1, c.name, c.total]);
        assert.deepEqual(live.campaigns.map((c: any) => [c.position, c.name, c.bidCents]), want, `step ${step}`);
        assert.equal(live.minimumWinningCents, (leader ? leader.total : 0) + 1000);
        for (const c of live.campaigns) assert.equal(+new Date(c.expiresAt) - +new Date(c.activatedAt), DAY);
      }
    } finally { await w.close(); }
  });
}
