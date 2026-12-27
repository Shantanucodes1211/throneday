import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { world, type World } from './helpers.ts';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });
const me = async (cookie: string) => (await w.call('GET', '/api/me', cookie)).json;
const idOf = async () => (await w.db.query('select id from businesses order by created_at desc limit 1')).rows[0].id as string;

describe('bidding with just a link', () => {
  it('goes from link to payment to tomorrow\'s ranking without an account', async () => {
    const s = await w.start('kilncoffee.com', 40);
    assert.equal(s.status, 200, s.body);
    assert.match(s.json.checkoutUrl, /sandbox\/checkout/);
    assert.match(String(s.headers['set-cookie']), /HttpOnly.*SameSite=Lax/i);
    assert.equal((await w.paid(s.json.paymentId, 40)).outcome, 'held');
    await w.worker.runOnce();
    const mine = await me(s.cookie);
    assert.deepEqual([mine.email, mine.bids[0].position, mine.businesses[0].name], [null, 1, 'Read From Site']);
    const pending = (await w.call('GET', '/api/admin/overview', w.boss.cookie)).json.pending;
    assert.deepEqual(pending.map((p: any) => [p.url, p.held_cents]), [['https://kilncoffee.com/', 4000]]);
    await w.review({ businessId: await idOf() }, 'approve');
    assert.deepEqual(await w.names(), ['Read From Site']);
  });

  it('treats the same link as the same business and charges only the difference, whoever pays', async () => {
    const a = await w.business('Kiln');
    await w.pay(a, 40);
    for (const url of ['http://www.kiln.com', 'KILN.com/']) assert.equal((await w.start(url, 40)).json.error, 'not_higher');
    const s = await w.start('www.kiln.com', 70);
    const p = await w.payment(s.json.paymentId);
    assert.deepEqual([p.kind, p.amount_cents], ['topup', 3000]);
    assert.equal((await w.paid(p.id, 30)).outcome, 'applied');
    assert.deepEqual((await w.board()).tomorrow.campaigns.map((c: any) => [c.name, c.bidCents]), [['Kiln', 7000]]);
    const payer = await me(s.cookie);
    assert.deepEqual([payer.businesses.length, payer.businesses[0].own, payer.bids[0].position, payer.payments.length], [1, false, 1, 1]);
    assert.equal((await me(a.cookie)).payments.length, 1, 'the owner does not see who else paid');
    assert.equal((await w.start('kiln.com/shop', 20)).status, 200, 'another page is another ad');
  });

  it('an approved link needs no second check, from any browser', async () => {
    await w.business('Kiln');
    const s = await w.start('kiln.com', 40);
    assert.equal((await w.paid(s.json.paymentId, 40)).outcome, 'applied');
  });

  it('gives an unpaid visitor no hold on a link', async () => {
    await w.start('kiln.com', 500);
    const s = await w.start('kiln.com', 20);
    assert.equal((await w.paid(s.json.paymentId, 20)).outcome, 'held');
    assert.equal((await w.start('kiln.com', 40)).json.error, 'awaiting_approval', 'and one paid bid is not doubled');
  });

  it('refuses blocked websites, bad links, the gap, and unaccepted terms before any payment', async () => {
    const a = await w.business('Badco');
    await w.review(a, 'suspend');
    assert.equal((await w.start('badco.com', 40)).json.error, 'ad_not_eligible');
    for (const url of ['javascript:alert(1)', 'http://127.0.0.1', 'localhost']) assert.equal((await w.start(url, 40)).json.error, 'invalid_website', url);
    const b = await w.business('Leader'); await w.pay(b, 100);
    assert.equal((await w.start('new.com', 105)).json.error, 'below_increment');
    assert.equal((await w.call('POST', '/api/start', '', { url: 'x.com', totalCents: 1000, day: '2027-01-12', missed: 'keep', acceptTerms: false, termsVersion: 'x', idempotencyKey: '123456789' })).status, 400);
    assert.equal((await w.db.query('select count(*) as n from payments')).rows[0].n, 1);
  });

  it('honours "refund me" when first place is gone', async () => {
    const s = await w.start('one.com', 10, { missed: 'refund' });
    const b = await w.business('Leader'); await w.pay(b, 100);
    await w.paid(s.json.paymentId, 10);
    await w.review({ businessId: (await w.payment(s.json.paymentId) && (await w.db.query(`select id from businesses where url_key = 'one.com'`)).rows[0].id) }, 'approve');
    assert.equal((await w.payment(s.json.paymentId)).refund_reason, 'position_unavailable');
  });
});

describe('coming back without an account', () => {
  it('a private link opens the same page elsewhere, and only there', async () => {
    const s = await w.start('kiln.com', 40); await w.paid(s.json.paymentId, 40);
    const { link } = (await w.call('POST', '/api/private-link', s.cookie)).json;
    const key = link.split('#key=')[1];
    const opened = await w.call('POST', '/api/private-link/open', '', { key });
    const cookie = String(opened.headers['set-cookie']).split(';')[0]!;
    assert.equal((await me(cookie)).payments[0].id, s.json.paymentId);
    assert.equal((await w.call('POST', '/api/private-link/open', '', { key: 'x'.repeat(43) })).status, 404);
    assert.equal((await w.call('POST', '/api/private-link', '')).status, 401);
    assert.ok(!JSON.stringify((await w.db.query('select * from access_keys')).rows).includes(key), 'only a hash is stored');
  });
  it('does not let a stranger\'s link swap your page without asking', async () => {
    const mine = await w.start('mine.com', 40); await w.paid(mine.json.paymentId, 40);
    const theirs = await w.start('theirs.com', 20);
    const key = (await w.call('POST', '/api/private-link', theirs.cookie)).json.link.split('#key=')[1];
    for (const c of [mine.cookie, w.boss.cookie]) assert.equal((await w.call('POST', '/api/private-link/open', c, { key })).json.error, 'already_in_use');
    assert.equal((await w.call('POST', '/api/private-link/open', mine.cookie, { key, replace: true })).status, 200);
  });
  it('forgets links that were never paid after a week, and keeps everything that was', async () => {
    await w.start('never.com', 40);
    const p = await w.start('paid.com', 20); await w.paid(p.json.paymentId, 20);
    const count = async (t: string) => (await w.db.query(`select count(*) as n from ${t}`)).rows[0].n;
    await w.worker.runOnce();
    assert.equal(await count('businesses'), 2);
    w.advance(9 * 86_400_000);
    await w.worker.runOnce();
    assert.deepEqual([await count('businesses'), await count('payments'), await count('campaigns')], [1, 1, 1]);
    assert.equal((await me(p.cookie)).payments.length, 1);
  });
  it('never opens or creates an administrator', async () => {
    assert.equal((await w.call('POST', '/api/private-link', w.boss.cookie)).status, 409);
    await w.close(); w = await world({ env: { ADMIN_SETUP_CODE: 'a-long-setup-code' } });
    const s = await w.start('kiln.com', 40);
    assert.equal((await w.call('POST', '/api/admin/claim', s.cookie, { code: 'a-long-setup-code' })).status, 403);
    assert.equal((await w.call('GET', '/api/admin/overview', s.cookie)).status, 401);
  });
});

describe('no approval needed', () => {
  beforeEach(async () => { await w.close(); w = await world({ env: { REVIEW_ADS: '' } }); });
  it('publishes a paid ad at once, with its text and category from the website', async () => {
    const s = await w.start('kiln.com', 40);
    assert.equal((await w.paid(s.json.paymentId, 40)).outcome, 'applied');
    assert.deepEqual(await w.names(), ['kiln.com'], 'visible before the website was even read');
    await w.worker.runOnce();
    assert.deepEqual((await w.board()).tomorrow.campaigns.map((c: any) => [c.name, c.description, c.categories]), [['Read From Site', 'Read from the website itself.', ['other']]]);
    w.goTo('2027-01-11T23:00:01Z');
    assert.deepEqual(await w.shown(), ['Read From Site']);
  });
  it('shows nothing for an unpaid link', async () => {
    await w.start('kiln.com', 40); await w.worker.runOnce();
    assert.deepEqual(await w.names(), []);
    assert.equal((await w.call('GET', '/api/admin/overview', w.boss.cookie)).json.payments.length, 0);
  });
  it('publishes bids that were paid while approval was still required', async () => {
    await w.close(); w = await world();
    const s = await w.start('kiln.com', 40);
    assert.equal((await w.paid(s.json.paymentId, 40)).outcome, 'held');
    w.cfg.reviewFirst = false;
    const { publishWaiting } = await import('../src/payments.ts');
    await publishWaiting(w.db); await publishWaiting(w.db);
    assert.equal((await w.names()).length, 1);
  });
  it('lets the administrator follow payments, correct an ad, and remove one for good', async () => {
    const s = await w.start('kiln.com', 40); await w.paid(s.json.paymentId, 40);
    const o = (await w.call('GET', '/api/admin/overview', w.boss.cookie)).json;
    assert.deepEqual([o.payments[0].amount_cents, o.payments[0].status, o.payments[0].url], [4000, 'applied', 'https://kiln.com/']);
    const id = o.approved[0].id, text = { name: 'Kiln Coffee', description: 'Coffee roasted every day.', categories: ['food'] };
    assert.equal((await w.call('POST', `/api/admin/businesses/${id}/text`, s.cookie, text)).status, 401, 'companies cannot');
    assert.equal((await w.call('POST', `/api/admin/businesses/${id}/text`, w.boss.cookie, text)).status, 200);
    await w.worker.runOnce();
    assert.deepEqual((await w.board()).tomorrow.campaigns.map((c: any) => [c.name, c.categories]), [['Kiln Coffee', ['food']]], 'the website does not undo it');
    await w.review({ businessId: id }, 'suspend');
    assert.deepEqual(await w.names(), []);
    assert.equal((await w.start('www.kiln.com', 50)).json.error, 'ad_not_eligible');
  });
});
