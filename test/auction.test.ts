import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { HOUR, MINUTE, world, type World } from './helpers.ts';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });
const MIDNIGHT = '2027-01-11T23:00:00.000Z'; // Tuesday 12 January, 00:00 in Berlin

describe('bid today, shown tomorrow', () => {
  it('runs the whole cycle: bid, lock at midnight, show all day, start again from zero', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    await w.pay(a, 50); await w.pay(b, 80);
    let s = await w.board();
    assert.deepEqual([s.today.day, s.tomorrow.day, s.tomorrow.closesAt], ['2027-01-11', '2027-01-12', MIDNIGHT]);
    assert.deepEqual([await w.shown(), await w.names()], [[], ['Beta', 'Alpha']]);

    w.goTo('2027-01-11T23:00:00Z');
    s = await w.board(); // no background job has run
    assert.equal(s.today.day, '2027-01-12');
    assert.deepEqual(s.today.campaigns.map((c: any) => [c.position, c.name, c.bidCents]), [[1, 'Beta', 8000], [2, 'Alpha', 5000]]);
    assert.deepEqual([s.tomorrow.campaigns, s.tomorrow.minimumWinningCents], [[], 1000]);

    await w.pay(a, 20);
    assert.deepEqual([await w.shown(), await w.names()], [['Beta', 'Alpha'], ['Alpha']], 'a new bid is for the next day only');
    w.goTo('2027-01-12T23:00:00Z');
    assert.deepEqual(await w.shown(), ['Alpha']);
    assert.equal((await w.board()).today.campaigns[0].bidCents, 2000, 'yesterday\'s money does not carry over');
  });

  it('switches exactly at midnight', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50);
    w.goTo('2027-01-11T22:59:58.500Z');
    assert.deepEqual([await w.shown(), await w.names()], [[], ['Alpha']]);
    w.goTo('2027-01-11T23:00:00Z');
    assert.deepEqual([await w.shown(), await w.names()], [['Alpha'], []]);
  });

  it('gives a business a place today and a separate bid for tomorrow at the same time', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50); w.goTo('2027-01-12T10:00:00Z'); await w.pay(a, 30);
    const me = (await w.call('GET', '/api/me', a.cookie)).json;
    assert.deepEqual(me.bids.map((b: any) => [b.when, b.position, b.eligible_cents]), [['tomorrow', 1, 3000], ['today', 1, 5000]]);
  });

  it('refuses a second bid for the same day', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50);
    assert.equal((await w.bid(a, 60)).json.error, 'bid_exists');
  });
});

describe('days in the site timezone', () => {
  for (const [name, start, hours] of [['spring', '2027-03-26T11:00:00Z', [24, 23, 24]], ['autumn', '2027-10-29T10:00:00Z', [24, 25, 24]]] as const) {
    it(`runs midnight to midnight across the ${name} clock change, with no gap or overlap`, async () => {
      await w.close(); w = await world({ start });
      let previousEnd: string | null = null;
      for (const h of hours) {
        const { today, tomorrow } = await w.board();
        assert.equal(today.endsAt, tomorrow.startsAt);
        if (previousEnd) assert.equal(tomorrow.startsAt, previousEnd);
        assert.equal((Date.parse(tomorrow.endsAt) - Date.parse(tomorrow.startsAt)) / HOUR, h, tomorrow.day);
        previousEnd = tomorrow.endsAt;
        w.goTo(tomorrow.startsAt); w.advance(HOUR);
      }
    });
  }
  it('does not depend on the database session timezone', async () => {
    await w.db.query(`alter role current_user set timezone = 'Pacific/Auckland'`);
    try { await w.close(); w = await world(); assert.equal((await w.board()).tomorrow.closesAt, MIDNIGHT); } finally { await w.db.query('alter role current_user reset timezone'); }
  });
});

describe('overtaking', () => {
  it('charges only the difference: EUR 100 bid, EUR 150 leader, EUR 160 needed, EUR 60 due', async () => {
    const lead = await w.business('Lead'), own = await w.business('Own');
    await w.pay(lead, 150); await w.pay(own, 100);
    const me = (await w.call('GET', '/api/me', own.cookie)).json;
    assert.deepEqual([me.minimumWinningCents, me.bids[0].position, me.bids[0].toFirstCents], [16000, 2, 6000]);
    assert.equal((await w.bid(own, 59, { kind: 'topup', target: 'first' })).json.error, 'below_winning_bid');
    await w.pay(own, 60, { kind: 'topup', target: 'first' });
    assert.deepEqual(await w.names(), ['Own', 'Lead']);
    const c = await w.campaign(own);
    assert.deepEqual([c.initial_bid_cents, c.additional_cents, c.eligible_cents], [10000, 6000, 16000]);
  });
  it('needs EUR 10 more, refuses to sell the gap, and ranks a tie second', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    await w.pay(a, 150);
    for (const euros of [151, 159]) assert.equal((await w.bid(b, euros)).json.error, 'below_increment');
    assert.equal((await w.bid(b, 160, { target: 'first' })).status, 200);
    await w.pay(b, 150);
    assert.deepEqual(await w.names(), ['Alpha', 'Beta']);
  });
  it('raising a bid does not change its day', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50);
    const before = await w.campaign(a);
    await w.pay(a, 500, { kind: 'topup' });
    const now = await w.campaign(a);
    assert.deepEqual([now.day, +now.starts_at, +now.ends_at, now.eligible_cents], [before.day, +before.starts_at, +before.ends_at, 55000]);
  });
});

describe('ads that need checking', () => {
  it('shows the advertiser the rank they would get, and nobody else sees them until approval', async () => {
    const a = await w.business('Alpha'), n = await w.business('Newbie', { approve: false });
    await w.pay(a, 50);
    assert.equal((await w.pay(n, 40)).outcome, 'held');
    assert.deepEqual(await w.names(), ['Alpha']);
    const mine = (await w.call('GET', '/api/me', n.cookie)).json.bids[0];
    assert.deepEqual([mine.status, mine.position], ['awaiting_approval', 2]);
    await w.review(n, 'approve');
    assert.deepEqual(await w.names(), ['Alpha', 'Newbie']);
  });
  it('refunds a bid that was not approved before closing, whether the job or the admin gets there first', async () => {
    const a = await w.business('Alpha', { approve: false }), b = await w.business('Beta', { approve: false });
    const pa = await w.pay(a, 50);
    const pb = await w.pay(b, 60);
    w.goTo('2027-01-11T23:00:01Z');
    await w.review(a, 'approve');
    assert.equal((await w.payment(pa.paymentId)).refund_reason, 'not_approved_in_time');
    await w.worker.runOnce(); await w.worker.runOnce();
    assert.equal((await w.payment(pb.paymentId)).refund_reason, 'not_approved_in_time');
    assert.deepEqual(await w.shown(), []);
    assert.equal((await w.pay(a, 10)).outcome, 'applied', 'an approved ad needs no second check');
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
    const list = (await w.board()).tomorrow.campaigns;
    assert.deepEqual(list.map((c: any) => c.position), list.map((_: any, i: number) => i + 1));
    assert.equal(list[0].bidCents, 11000);
    const refunded = out.filter((o) => o.outcome === 'refund:position_unavailable').length;
    assert.ok(refunded === 4 || refunded === 5);
    assert.equal(list.length, 11 - refunded);
  });
  it('keeps the EUR 10 rule when a race leaves a paid bid in the gap', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), c = await w.business('Gamma');
    await w.pay(a, 100);
    const late = await w.bid(c, 115, { target: 'first', fallback: 'keep' });
    await w.pay(b, 110, { target: 'first' });
    await w.paid(late.json.paymentId, 115);
    assert.deepEqual(await w.names(), ['Beta', 'Gamma', 'Alpha']);
    assert.deepEqual([(await w.board()).tomorrow.minimumWinningCents, (await w.board()).tomorrow.campaigns[1].toFirstCents], [12000, 500]);
    w.goTo('2027-01-11T23:00:00Z');
    assert.deepEqual(await w.shown(), ['Beta', 'Gamma', 'Alpha'], 'the locked order is the order everyone saw');
  });
});

describe('archive', () => {
  it('keeps each past day with its final ranking, and pages through them', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    for (let i = 0; i < 16; i++) { await w.pay(a, 20 + i); if (i === 0) await w.pay(b, 30); w.advance(24 * HOUR); }
    const one = (await w.call('GET', '/api/archive')).json;
    assert.equal(one.days.length, 14);
    const two = (await w.call('GET', `/api/archive?before=${one.next}`)).json;
    assert.deepEqual([two.days.length, two.next], [1, null], 'the day being shown is not in the archive yet');
    assert.deepEqual(two.days[0].campaigns.map((c: any) => [c.position, c.name, c.finalBidCents]), [[1, 'Beta', 3000], [2, 'Alpha', 2000]]);
    assert.equal((await w.call('GET', '/api/archive?before=2027-02-31')).status, 400);
  });
});

describe('notifications', () => {
  it('sends the right messages once, and stops bidding messages when switched off', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta'), quiet = await w.business('Quiet');
    await w.call('POST', '/api/preferences', quiet.cookie, { bidding: false, service: true });
    await w.pay(quiet, 50); await w.pay(a, 100, { target: 'first' }); await w.pay(b, 110, { target: 'first' });
    assert.deepEqual((await w.notices(a)).sort(), ['became_first', 'entered', 'outbid', 'payment_confirmed']);
    const outbid = (await w.db.query(`select subject, body from notifications where type = 'outbid'`)).rows[0];
    assert.equal(outbid.subject, 'Alpha is now #2 for Tuesday 12 January');
    assert.match(outbid.body, /Another €20 would have put you back in first/);
    for (const t of ['2027-01-11T22:01:00Z', '2027-01-11T22:51:00Z', '2027-01-11T23:00:01Z', '2027-01-12T23:00:01Z']) { w.goTo(t); await w.worker.runOnce(); await w.worker.runOnce(); }
    const all = await w.notices(a);
    for (const t of ['one_hour_left', 'ten_minutes_left', 'live', 'finished']) assert.equal(all.filter((x) => x === t).length, 1, t);
    assert.equal((await w.db.query(`select body from notifications where type = 'live' and advertiser_id = $1`, [a.id])).rows[0].body.slice(0, 46), 'Bidding is closed and you\'re #2 of 3 with €100');
    assert.deepEqual((await w.notices(quiet)).sort(), ['entered', 'finished', 'live', 'payment_confirmed']);
    assert.equal(w.mails.filter((m) => m.to === a.email && m.subject.includes('is now #2')).length, 1);
  });
  it('does not announce a day that is already over', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50);
    w.advance(5 * 24 * HOUR);
    await w.worker.runOnce();
    const n = await w.notices(a);
    assert.ok(!n.includes('live') && n.includes('finished'));
  });
  it('never emails an unverified address', async () => {
    const a = await w.business('Alpha');
    await w.db.query('update advertisers set email_verified_at = null where id = $1', [a.id]);
    await w.pay(a, 50);
    w.mails.length = 0;
    w.advance(MINUTE);
    await w.worker.runOnce();
    assert.equal(w.mails.length, 0);
    const link = await w.account();
    await w.db.query('update advertisers set email_verified_at = null where id = $1', [link.id]);
    const path = /http\S+/.exec(w.mails.find((m) => m.to === link.email)!.text)![0].replace('http://localhost:3000', '');
    assert.equal((await w.call('GET', path)).headers.location, '/advertise?email=verified');
    assert.equal((await w.call('GET', path)).headers.location, '/advertise?email=expired');
  });
});
