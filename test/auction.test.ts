import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, HOUR, world, type World } from './helpers.ts';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });

describe('24-hour validity', () => {
  it('lasts exactly 24 hours from activation, to the millisecond', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50);
    const c = await w.campaign(a);
    assert.equal(c.expires_at - c.activated_at, DAY);
    const now = new Date((await w.board()).serverTime).getTime();
    w.advance(c.expires_at.getTime() - now - 2000);
    assert.deepEqual(await w.names(), ['Alpha']);
    w.advance(2000);
    assert.deepEqual(await w.names(), []);
  });

  it('is 24 elapsed hours across both daylight-saving changes, whatever the database session timezone', async () => {
    const c = await w.db.connect();
    try {
      await c.query('begin');
      await c.query(`set local timezone = 'Europe/Berlin'`);
      const a = await w.business('Alpha');
      const id = (await c.query('insert into campaigns (business_id) values ($1) returning id', [a.businessId])).rows[0].id;
      for (const start of ['2027-03-27T12:00:00Z', '2027-10-30T12:00:00Z']) {
        const r = (await c.query(`update campaigns set activated_at = $2, expires_at = $2::timestamptz + interval '24 hours' where id = $1 returning activated_at, expires_at`, [id, start])).rows[0];
        assert.equal(r.expires_at - r.activated_at, DAY);
        // The schema itself refuses a calendar "day", which is 23 or 25 hours here.
        await c.query('savepoint s');
        await assert.rejects(c.query(`update campaigns set expires_at = activated_at + interval '1 day' where id = $1`, [id]), /exactly_24_hours/);
        await c.query('rollback to s');
      }
    } finally { await c.query('rollback'); c.release(); }
  });

  it('starts only when the payment is confirmed AND the ad is approved', async () => {
    const a = await w.business('Alpha', { approve: false });
    const b = await w.bid(a, 50);
    assert.deepEqual(await w.names(), []);
    assert.equal((await w.paid(b.json.paymentId, 50)).outcome, 'held');
    assert.deepEqual(await w.names(), []);
    assert.equal((await w.campaign(a)).activated_at, null);
    w.advance(5 * HOUR);
    await w.review(a, 'approve');
    const c = await w.campaign(a);
    assert.equal(c.status, 'active');
    const left = c.expires_at.getTime() - new Date((await w.board()).serverTime).getTime();
    assert.ok(left > DAY - 5000 && left <= DAY, 'waiting for approval costs no advertising time');
  });

  it('expires each campaign on its own clock', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    await w.pay(a, 50);
    w.advance(6 * HOUR);
    await w.pay(b, 30);
    w.advance(18 * HOUR);
    assert.deepEqual(await w.names(), ['Beta']);
    w.advance(6 * HOUR);
    assert.deepEqual(await w.names(), []);
  });
});

describe('overtaking', () => {
  it('charges only the difference: EUR 100 bid, EUR 150 leader, EUR 160 needed, EUR 60 due', async () => {
    const lead = await w.business('Lead'), own = await w.business('Own');
    await w.pay(lead, 150);
    await w.pay(own, 100);
    const me = (await w.call('GET', '/api/me', own.cookie)).json;
    assert.equal(me.minimumWinningCents, 16000);
    assert.equal(me.campaigns[0].toFirstCents, 6000);
    assert.equal((await w.bid(own, 59, { kind: 'topup', target: 'first' })).json.error, 'below_winning_bid');
    await w.pay(own, 60, { kind: 'topup', target: 'first' });
    assert.deepEqual(await w.names(), ['Own', 'Lead']);
    const c = await w.campaign(own);
    assert.deepEqual([c.initial_bid_cents, c.additional_cents, c.eligible_cents], [10000, 6000, 16000]);
    assert.equal((await w.board()).minimumWinningCents, 17000);
  });

  it('needs EUR 10 more, and refuses to sell an amount in the gap', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    await w.pay(a, 150);
    for (const euros of [151, 159]) assert.equal((await w.bid(b, euros)).json.error, 'below_increment');
    assert.equal((await w.bid(b, 160, { target: 'first' })).status, 200);
    await w.pay(b, 150);
    assert.deepEqual(await w.names(), ['Alpha', 'Beta'], 'a tie does not overtake');
  });

  it('a top-up never moves the expiry', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50);
    const before = await w.campaign(a);
    w.advance(20 * HOUR);
    await w.pay(a, 500, { kind: 'topup' });
    const now = await w.campaign(a);
    assert.equal(+now.expires_at, +before.expires_at);
    assert.equal(+now.activated_at, +before.activated_at);
    assert.equal(now.eligible_cents, 55000);
  });
});

describe('expiry', () => {
  it('promotes the next bidder and recalculates the minimum with no background job running', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), c = await w.business('Gamma');
    await w.pay(a, 200);
    w.advance(HOUR);
    await w.pay(b, 80); await w.pay(c, 120);
    w.advance(23 * HOUR); // the worker never ran; the database still says Alpha is active and leading
    assert.equal((await w.campaign(a)).status, 'active');
    const live = await w.board();
    assert.deepEqual(live.campaigns.map((x: any) => [x.position, x.name]), [[1, 'Gamma'], [2, 'Beta']]);
    assert.equal(live.minimumWinningCents, 13000);
    assert.equal((await w.call('GET', `/go/${(await w.campaign(a)).id}`)).headers.location, '/?ended=1#leaderboard');
    await w.worker.runOnce();
    assert.equal((await w.campaign(a)).status, 'expired');
    assert.ok((await w.notices(c)).includes('became_first'));
    assert.deepEqual(await w.names(), ['Gamma', 'Beta'], 'the job agrees with the live read');
  });

  it('records late promotions at the moments they happened', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), c = await w.business('Gamma');
    await w.pay(a, 200); w.advance(HOUR); await w.pay(b, 100); w.advance(HOUR); await w.pay(c, 50);
    w.advance(3 * DAY);
    await w.worker.runOnce();
    const ev = (await w.db.query(`select b.name, e.type, e.occurred_at from auction_events e join campaigns c on c.id = e.campaign_id join businesses b on b.id = c.business_id
       where e.type in ('expired','became_first') order by e.id offset 1`)).rows;
    assert.deepEqual(ev.map((e) => `${e.name} ${e.type}`), ['Alpha expired', 'Beta became_first', 'Beta expired', 'Gamma became_first', 'Gamma expired']);
    assert.equal(+ev[1].occurred_at, +ev[0].occurred_at);
  });

  it('gives a new campaign nothing from the old one, and renews nothing by itself', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 300);
    w.advance(DAY);
    await w.worker.runOnce();
    assert.equal((await w.bid(a, 10, { kind: 'topup' })).json.error, 'campaign_expired');
    assert.equal((await w.db.query('select count(*) as n from payments')).rows[0].n, 1);
    await w.pay(a, 20);
    const live = await w.board();
    assert.deepEqual(live.campaigns.map((c: any) => c.bidCents), [2000]);
    assert.equal(live.minimumWinningCents, 3000);
    const arch = (await w.call('GET', '/api/archive')).json.campaigns;
    assert.deepEqual(arch.map((c: any) => [c.name, c.finalBidCents, c.status]), [['Alpha', 30000, 'expired']]);
  });
});

describe('one leader', () => {
  it('ten businesses paying the same winning bid at once leave exactly one first and nothing lost', async () => {
    const first = await w.business('Holder');
    await w.pay(first, 100);
    const rivals = [];
    for (let i = 0; i < 10; i++) rivals.push(await w.business(`Rival${i}`));
    const bids = await Promise.all(rivals.map((r, i) => w.bid(r, 110, { target: 'first', fallback: i % 2 ? 'keep' : 'refund' })));
    const out = await Promise.all(bids.map((b) => w.paid(b.json.paymentId, 110)));
    const live = await w.board();
    assert.equal(live.campaigns.filter((c: any) => c.position === 1).length, 1);
    assert.equal(new Set(live.campaigns.map((c: any) => c.position)).size, live.campaigns.length);
    assert.equal(live.campaigns[0].bidCents, 11000);
    const refunded = out.filter((o) => o.outcome === 'refund:position_unavailable').length;
    assert.ok(refunded === 4 || refunded === 5);
    assert.equal(live.campaigns.length, 1 + 10 - refunded);
  });

  it('keeps the EUR 10 rule when a race leaves a paid bid in the gap', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), c = await w.business('Gamma');
    await w.pay(a, 100);
    const late = await w.bid(c, 115, { target: 'first', fallback: 'keep' });
    await w.pay(b, 110, { target: 'first' });
    await w.paid(late.json.paymentId, 115);
    assert.deepEqual(await w.names(), ['Beta', 'Gamma', 'Alpha']);
    const live = await w.board();
    assert.equal(live.minimumWinningCents, 12000);
    assert.equal(live.campaigns[1].toFirstCents, 500);
    await w.pay(c, 5, { kind: 'topup', target: 'first' });
    assert.deepEqual(await w.names(), ['Gamma', 'Beta', 'Alpha']);
  });
});

describe('notifications', () => {
  it('sends the right messages once, and stops bidding messages when switched off', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), quiet = await w.business('Quiet');
    await w.call('POST', '/api/preferences', quiet.cookie, { bidding: false, service: true });
    await w.pay(quiet, 50);
    await w.pay(a, 100, { target: 'first' });
    await w.pay(b, 110, { target: 'first' });
    assert.deepEqual((await w.notices(a)).sort(), ['activated', 'became_first', 'outbid', 'payment_confirmed']);
    const outbid = (await w.db.query(`select body from notifications where type = 'outbid'`)).rows[0].body;
    assert.match(outbid, /position 2 with €100.*Another €20 would have put you back in first/s);
    w.advance(23 * HOUR + 1000);
    await w.worker.runOnce(); await w.worker.runOnce();
    w.advance(50 * 60_000);
    await w.worker.runOnce(); await w.worker.runOnce();
    w.advance(HOUR);
    await w.worker.runOnce(); await w.worker.runOnce();
    const all = await w.notices(a);
    for (const t of ['one_hour_left', 'ten_minutes_left', 'expired']) assert.equal(all.filter((x) => x === t).length, 1, t);
    assert.deepEqual((await w.notices(quiet)).sort(), ['activated', 'expired', 'payment_confirmed']);
    assert.equal(w.mails.filter((m) => m.to === a.email && m.subject.includes('no longer in first')).length, 1);
  });

  it('never emails an unverified address', async () => {
    const a = await w.business('Alpha');
    await w.db.query('update advertisers set email_verified_at = null where id = $1', [a.id]);
    await w.pay(a, 50);
    w.mails.length = 0;
    await w.worker.runOnce();
    assert.equal(w.mails.length, 0);
    const link = await w.account();
    const mail = w.mails.find((m) => m.to === link.email)!;
    await w.db.query('update advertisers set email_verified_at = null where id = $1', [link.id]);
    const path = /http\S+/.exec(mail.text)![0].replace('http://localhost:3000', '');
    assert.equal((await w.call('GET', path)).headers.location, '/advertise?email=verified');
    assert.equal((await w.call('GET', path)).headers.location, '/advertise?email=expired');
  });
});
