import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DAY, HOUR, world, type World } from './helpers.ts';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });

const intent = (id: string) => `pi_sandbox_${id}`;
const refundEvent = (id: string, euros: number, full = false) => ({ id: 'ch', payment_intent: intent(id), amount_refunded: euros * 100, refunded: full, metadata: { payment_id: id } });

describe('duplicates', () => {
  it('counts a payment once however often and however concurrently it is reported', async () => {
    const a = await w.business('Alpha');
    const b = await w.bid(a, 50);
    const same = await Promise.all(Array.from({ length: 8 }, () => w.paid(b.json.paymentId, 50, 'evt_same')));
    assert.equal(same.filter((r) => r.outcome === 'applied').length, 1);
    assert.equal(same.filter((r) => r.outcome === 'duplicate').length, 7);
    assert.equal((await w.paid(b.json.paymentId, 50, 'evt_other')).outcome, 'ignored:already_confirmed');
    assert.equal((await w.board()).highestBidCents, 5000);
    assert.equal((await w.call('GET', '/api/stats')).json.lifetime.confirmedCents, 5000);
  });

  it('a double-clicked bid opens one checkout; a reused key with another amount is refused', async () => {
    const a = await w.business('Alpha');
    const key = randomUUID();
    const r = await Promise.all([1, 2, 3].map(() => w.bid(a, 50, { key })));
    assert.equal(new Set(r.map((x) => x.json.paymentId)).size, 1);
    assert.equal((await w.bid(a, 60, { key })).status, 422);
  });

  it('refunds the second of two opening payments for one business', async () => {
    const a = await w.business('Alpha');
    const one = await w.bid(a, 50), two = await w.bid(a, 70);
    await w.paid(one.json.paymentId, 50);
    assert.equal((await w.paid(two.json.paymentId, 70)).outcome, 'refund:duplicate_campaign');
    assert.equal((await w.board()).highestBidCents, 5000);
  });
});

describe('changes during checkout', () => {
  it('leader changed: refunds or keeps, as the advertiser chose beforehand', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), c = await w.business('Gamma'), d = await w.business('Delta');
    await w.pay(a, 100);
    const wantsRefund = await w.bid(b, 110, { target: 'first', fallback: 'refund' });
    const keeps = await w.bid(c, 110, { target: 'first', fallback: 'keep' });
    await w.pay(d, 200, { target: 'first' });
    assert.equal((await w.paid(wantsRefund.json.paymentId, 110)).outcome, 'refund:position_unavailable');
    assert.equal((await w.paid(keeps.json.paymentId, 110)).outcome, 'applied');
    assert.deepEqual(await w.names(), ['Delta', 'Gamma', 'Alpha']);
    await w.worker.runOnce();
    await new Promise((r) => setTimeout(r, 100));
    const p = await w.payment(wantsRefund.json.paymentId);
    assert.deepEqual([p.status, p.refunded_cents], ['refunded', 11000]);
    assert.ok((await w.notices(b)).includes('refunded'));
  });

  it('leader expired: the payment still wins first', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    await w.pay(a, 100);
    w.advance(DAY - 60_000);
    const bid = await w.bid(b, 110, { target: 'first', fallback: 'refund' });
    w.advance(60_000);
    assert.equal((await w.paid(bid.json.paymentId, 110)).outcome, 'applied');
    assert.deepEqual(await w.names(), ['Beta']);
  });

  it('own campaign expired: a late top-up is refunded, never applied, even if "keep" was chosen', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 100);
    w.advance(DAY - 60_000);
    const bid = await w.bid(a, 40, { kind: 'topup', fallback: 'keep' });
    w.advance(60_001);
    assert.equal((await w.paid(bid.json.paymentId, 40)).outcome, 'refund:campaign_expired');
    assert.equal((await w.campaign(a)).eligible_cents, 10000);
    assert.equal((await w.call('GET', '/api/stats')).json.lifetime.confirmedCents, 10000);
    const n = (await w.db.query(`select body from notifications where type = 'refund_due'`)).rows[0].body;
    assert.match(n, /all €40 back because the campaign had already ended/);
  });

  it('a late top-up is not credited to a newer campaign', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 100);
    const old = await w.bid(a, 40, { kind: 'topup' });
    w.advance(DAY);
    await w.pay(a, 20);
    assert.equal((await w.paid(old.json.paymentId, 40)).outcome, 'refund:campaign_expired');
    assert.equal((await w.board()).highestBidCents, 2000);
  });

  it('closes open top-up checkouts when the campaign ends', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 100);
    const open = await w.bid(a, 40, { kind: 'topup' });
    w.advance(DAY);
    await w.worker.runOnce();
    const session = `cs_sandbox_${open.json.paymentId}`;
    assert.equal((await w.call('POST', `/api/sandbox/checkout?session=${session}`, a.cookie, { action: 'pay' })).json.error, 'checkout_closed');
  });

  it('a delayed opening payment gets its full 24 hours from confirmation', async () => {
    const a = await w.business('Alpha');
    const bid = await w.bid(a, 50);
    await w.webhook('checkout.session.expired', { metadata: { payment_id: bid.json.paymentId } });
    assert.equal((await w.campaign(a)).status, 'cancelled');
    w.advance(30 * HOUR);
    assert.equal((await w.paid(bid.json.paymentId, 50)).outcome, 'applied');
    const c = await w.campaign(a);
    assert.equal(c.expires_at - c.activated_at, DAY);
    assert.deepEqual(await w.names(), ['Alpha']);
  });
});

describe('refunds and chargebacks', () => {
  it('a partial refund lowers the bid and can cost the lead', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    const pa = await w.pay(a, 150); await w.pay(b, 145);
    await w.webhook('charge.refunded', refundEvent(pa.paymentId, 10));
    const live = await w.board();
    assert.deepEqual(live.campaigns.map((c: any) => [c.name, c.bidCents]), [['Beta', 14500], ['Alpha', 14000]]);
    assert.equal(live.minimumWinningCents, 15500);
    const s = (await w.call('GET', '/api/stats')).json.lifetime;
    assert.deepEqual([s.confirmedCents, s.reversedCents, s.payments], [28500, 1000, 2]);
  });

  it('someone else\'s refund does not hand first place to a bid in the gap', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), c = await w.business('Gamma');
    const pa = await w.pay(a, 100);
    const late = await w.bid(c, 115, { target: 'first' });
    await w.pay(b, 110, { target: 'first' });
    await w.paid(late.json.paymentId, 115);
    await w.webhook('charge.refunded', refundEvent(pa.paymentId, 10));
    assert.deepEqual((await w.names())[0], 'Beta');
  });

  it('refund events out of order never raise a bid back up', async () => {
    const a = await w.business('Alpha');
    const p = await w.pay(a, 100);
    await w.webhook('charge.refunded', refundEvent(p.paymentId, 60));
    await w.webhook('charge.refunded', refundEvent(p.paymentId, 20));
    assert.equal((await w.board()).highestBidCents, 4000);
  });

  it('a chargeback removes the bid at once; winning it restores the same 24 hours', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    const p = await w.pay(a, 150); await w.pay(b, 50);
    const before = await w.campaign(a);
    await w.webhook('charge.dispute.created', { payment_intent: intent(p.paymentId), amount: 15000, status: 'needs_response' });
    assert.deepEqual(await w.names(), ['Beta']);
    assert.equal((await w.call('GET', '/api/stats')).json.lifetime.confirmedCents, 5000);
    w.advance(HOUR);
    await w.webhook('charge.dispute.closed', { payment_intent: intent(p.paymentId), amount: 15000, status: 'won' });
    assert.deepEqual(await w.names(), ['Alpha', 'Beta']);
    assert.equal(+(await w.campaign(a)).expires_at, +before.expires_at);
  });

  it('a chargeback after expiry corrects the totals and does not touch the ranking', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    const p = await w.pay(a, 150);
    w.advance(DAY);
    await w.pay(b, 50);
    await w.webhook('charge.dispute.created', { payment_intent: intent(p.paymentId), amount: 15000 });
    assert.deepEqual(await w.names(), ['Beta']);
    assert.equal((await w.campaign(a)).status, 'expired');
    assert.equal((await w.call('GET', '/api/stats')).json.lifetime.confirmedCents, 5000);
  });

  it('a refund that overtakes its own payment confirmation starts nothing', async () => {
    const a = await w.business('Alpha');
    const bid = await w.bid(a, 50);
    await w.webhook('charge.refunded', refundEvent(bid.json.paymentId, 50, true));
    assert.equal((await w.paid(bid.json.paymentId, 50)).outcome, 'ignored:already_reversed');
    assert.deepEqual(await w.names(), []);
  });

  it('rejecting or cancelling before the start refunds in full', async () => {
    const a = await w.business('Alpha', { approve: false }), b = await w.business('Beta', { approve: false });
    const pa = await w.pay(a, 50), pb = await w.pay(b, 60);
    await w.review(a, 'reject');
    const c = await w.campaign(b);
    assert.equal((await w.call('POST', `/api/campaigns/${c.id}/cancel`, a.cookie)).status, 409, 'not someone else\'s');
    assert.equal((await w.call('POST', `/api/campaigns/${c.id}/cancel`, b.cookie)).status, 200);
    await w.worker.runOnce();
    await new Promise((r) => setTimeout(r, 100));
    for (const p of [pa, pb]) assert.equal((await w.payment(p.paymentId)).status, 'refunded');
    assert.equal((await w.call('GET', '/api/stats')).json.lifetime.confirmedCents, 0);
  });

  it('retries a failing refund and shows it to the admin', async () => {
    const a = await w.business('Alpha', { approve: false });
    const p = await w.pay(a, 50);
    await w.review(a, 'reject');
    const real = w.provider.refund;
    w.provider.refund = async () => { throw new Error('provider down'); };
    await w.worker.runOnce();
    const o = (await w.call('GET', '/api/admin/overview', w.boss.cookie)).json.refunds[0];
    assert.deepEqual([o.status, o.refund_error, o.refund_attempts], ['refund_due', 'provider down', 1]);
    w.provider.refund = real;
    w.advance(5 * 60_000);
    await w.worker.runOnce();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal((await w.payment(p.paymentId)).status, 'refunded');
  });
});

describe('webhook security', () => {
  it('rejects a missing, forged or altered signature', async () => {
    const a = await w.business('Alpha');
    const bid = await w.bid(a, 50);
    const { body, signature } = w.sandbox!.sign('checkout.session.completed', w.sandbox!.paid(bid.json.paymentId, 5000));
    assert.equal((await w.rawWebhook(body, '')).status, 400);
    assert.equal((await w.rawWebhook(body, signature.replace(/.$/, (c) => (c === '0' ? '1' : '0')))).status, 400);
    assert.equal((await w.rawWebhook(body.replace('5000', '9000'), signature)).status, 400);
    assert.deepEqual(await w.names(), []);
    assert.equal((await w.rawWebhook(body, signature)).status, 200);
  });

  it('refunds when the amount received is not the amount bid', async () => {
    const a = await w.business('Alpha');
    const bid = await w.bid(a, 500);
    assert.equal((await w.paid(bid.json.paymentId, 5)).outcome, 'refund:amount_mismatch');
    assert.deepEqual(await w.names(), []);
  });

  it('rolls back completely when processing fails, so the retry succeeds', async () => {
    const a = await w.business('Alpha');
    const bid = await w.bid(a, 50);
    await w.db.query('alter table auction_events rename to hidden');
    const quiet = console.error; console.error = () => {};
    assert.equal((await w.paid(bid.json.paymentId, 50, 'evt_retry')).status, 500);
    console.error = quiet;
    await w.db.query('alter table hidden rename to auction_events');
    assert.equal((await w.payment(bid.json.paymentId)).status, 'created');
    assert.equal((await w.paid(bid.json.paymentId, 50, 'evt_retry')).outcome, 'applied');
  });
});
