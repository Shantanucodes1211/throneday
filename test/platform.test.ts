import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { DAY, UA, world, type World } from './helpers.ts';
import { loadConfig, TERMS_VERSION } from '../src/config.ts';
import { htmlToText, fetchSite, isPublicAddress, readSite, parseWebsite } from '../src/sitefetch.ts';
import { topCategories } from '../src/taxonomy.ts';
import { classifyPending } from '../src/matching.ts';

let w: World;
beforeEach(async () => { w = await world(); });
afterEach(async () => { await w.close(); });

describe('advertiser isolation', () => {
  it('keeps every private object and action to its owner', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    const p = await w.pay(a, 50);
    const mine = (await w.call('GET', '/api/me', b.cookie)).body;
    for (const secret of [a.email, a.businessId, p.paymentId]) assert.ok(!mine.includes(secret));
    assert.equal((await w.bid({ ...b, businessId: a.businessId }, 60)).status, 404);
    assert.equal((await w.bid({ ...b, businessId: a.businessId }, 60, { kind: 'topup' })).status, 404);
    assert.equal((await w.call('GET', `/api/sandbox/checkout?session=cs_sandbox_${p.paymentId}`, b.cookie)).status, 404);
    assert.equal((await w.review(a, 'suspend')).status, 200);
  });
  it('needs a login, an admin role, and the right origin', async () => {
    const a = await w.business('Alpha', { approve: false });
    assert.equal((await w.call('GET', '/api/me')).status, 401);
    assert.equal((await w.call('GET', '/api/admin/overview', a.cookie)).status, 404);
    assert.equal((await w.call('POST', `/api/admin/businesses/${a.businessId}/review`, a.cookie, { decision: 'approve', categories: ['software'], note: '' })).status, 404);
    assert.equal((await w.call('POST', '/api/preferences', a.cookie, { bidding: false, service: false }, { origin: 'https://evil.example' })).status, 403);
  });
  it('refuses fields the form does not have, such as making yourself admin', async () => {
    assert.equal((await w.call('POST', '/api/register', '', { email: 'x@y.dev', password: 'long enough pw', is_admin: true })).status, 400);
  });
  it('requires accepted, current terms', async () => {
    const a = await w.business('Alpha');
    const base = { businessId: a.businessId, day: '2027-01-12', kind: 'initial', amountCents: 5000, target: 'any', fallback: 'keep', idempotencyKey: 'k'.repeat(12) };
    assert.equal((await w.call('POST', '/api/bids', a.cookie, { ...base, acceptTerms: false, termsVersion: TERMS_VERSION })).status, 400);
    assert.equal((await w.call('POST', '/api/bids', a.cookie, { ...base, acceptTerms: true, termsVersion: 'old' })).json.error, 'terms_changed');
  });
  it('publishes no email, id or payment detail', async () => {
    const a = await w.business('Alpha');
    const p = await w.pay(a, 50);
    for (const u of ['/api/live', '/api/stats', '/api/activity', '/api/archive', '/api/search?q=software']) {
      const { body } = await w.call('GET', u);
      for (const s of [a.email, a.id, a.businessId, p.paymentId]) assert.ok(!body.includes(s), u);
    }
  });
  it('suspending removes the ad from ranking and search immediately', async () => {
    const a = await w.business('Alpha'), b = await w.business('Beta');
    await w.pay(a, 90); await w.pay(b, 50);
    w.goTo('2027-01-12T09:00:00Z');
    await w.pay(a, 30);
    await w.review(a, 'suspend');
    assert.deepEqual([await w.shown(), await w.names()], [['Beta'], []]);
    const paid = (await w.db.query('select status, amount_cents from payments where advertiser_id = $1 order by amount_cents', [a.id])).rows;
    assert.deepEqual(paid.map((p) => [p.amount_cents, p.status]), [[3000, 'refund_due'], [9000, 'applied']], 'tomorrow is refunded, today is not');
    assert.equal((await w.bid(a, 90)).json.error, 'ad_not_eligible');
  });
});

describe('search', () => {
  it('filters by relevance first, then orders by active bid; money cannot buy relevance', async () => {
    const plumbS = await w.business('Pipeworks', { categories: ['home'] }), plumbL = await w.business('Drainpro', { categories: ['home'] });
    const rich = await w.business('Megabank', { categories: ['finance'], description: 'plumber plumber plumber boiler repair leak' });
    await w.pay(plumbS, 20); await w.pay(plumbL, 40); await w.pay(rich, 5000);
    assert.deepEqual((await w.call('GET', '/api/search?q=plumber')).json.results, [], 'tomorrow\'s bids are not ads yet');
    w.goTo('2027-01-12T09:00:00Z');
    const find = async (q: string) => (await w.call('GET', `/api/search?q=${encodeURIComponent(q)}`)).json.results.map((r: any) => r.name);
    assert.deepEqual(await find('emergency plumber'), ['Drainpro', 'Pipeworks']);
    assert.deepEqual(await find('megabank'), ['Megabank']);
    assert.deepEqual(await find('quantum chromodynamics'), []);
    w.advance(DAY);
    assert.deepEqual(await find('plumber'), []);
  });
  it('understands everyday queries in English and German', () => {
    for (const [q, c] of [['tax advisor near me', 'accounting'], ['Zahnarzt Berlin', 'health'], ['sushi delivery', 'food'], ['web hosting', 'it_services'], ['Umzug Köln', 'logistics']] as const) assert.ok(topCategories(q).includes(c), q);
  });
  it('uses AI categories when available, and keywords when AI fails; approval stays with a person', async () => {
    const a = await w.business('Alpha', { approve: false, description: 'Bakery with fresh bread and coffee' });
    await w.pay(a, 20);
    await classifyPending(w.db, async () => ['travel'], async () => ({ text: 'some page', name: 'Other', description: 'Something else entirely' }));
    let p = (await w.call('GET', '/api/admin/overview', w.boss.cookie)).json.pending[0];
    assert.deepEqual([p.suggested_categories, p.classified_by], [['travel'], 'AI, website']);
    await w.db.query('update businesses set classified_at = null');
    const quiet = console.warn; console.warn = () => {};
    await classifyPending(w.db, async () => { throw new Error('down'); }, async () => { throw new Error('unreachable'); });
    console.warn = quiet;
    p = (await w.call('GET', '/api/admin/overview', w.boss.cookie)).json.pending[0];
    assert.deepEqual([p.suggested_categories, p.classified_by], [['food'], 'keywords, ad text only']);
    assert.equal((await w.db.query('select ad_status from businesses where id = $1', [a.businessId])).rows[0].ad_status, 'pending');
  });
});

describe('traffic', () => {
  const view = (ip: string, ua = UA) => w.call('POST', '/api/pageview', '', {}, { 'x-forwarded-for': ip, 'user-agent': ua });
  const visitors = async () => (await w.call('GET', '/api/stats')).json.visitors;
  it('counts each visitor once a day, skips bots, and rolls days over', async () => {
    await Promise.all([view('1.1.1.1'), view('1.1.1.1'), view('1.1.1.1'), view('2.2.2.2')]);
    await view('3.3.3.3', 'Googlebot/2.1 (+http://www.google.com/bot.html)');
    assert.deepEqual([(await visitors()).today, (await visitors()).yesterday], [2, 0]);
    assert.equal((await w.db.query('select pageviews from daily_traffic')).rows[0].pageviews, 4);
    w.advance(DAY);
    await view('1.1.1.1');
    let v = await visitors();
    assert.deepEqual([v.today, v.yesterday, v.last7Days, v.last30Days], [1, 2, 3, 3]);
    w.advance(7 * DAY);
    v = await visitors();
    assert.deepEqual([v.today, v.yesterday, v.last7Days, v.last30Days], [0, 0, 0, 3]);
    await w.worker.runOnce();
    assert.equal((await w.db.query('select count(*) as n from daily_visitors')).rows[0].n, 0);
    assert.equal((await w.db.query('select count(*) as n from traffic_salts')).rows[0].n, 0);
    assert.equal((await visitors()).last30Days, 3);
  });
  it('starts a new day at midnight in the site timezone, not UTC', async () => {
    w.goTo('2027-01-11T22:59:00Z'); await view('1.1.1.1');
    w.goTo('2027-01-11T23:01:00Z'); await view('1.1.1.1');
    assert.deepEqual((await w.db.query('select day from daily_traffic order by day')).rows.map((r) => r.day), ['2027-01-11', '2027-01-12']);
  });
  it('one address cannot pose as many visitors or clicks by changing browsers', async () => {
    const a = await w.business('Alpha'); await w.pay(a, 50);
    for (let i = 0; i < 30; i++) await view('1.1.1.1', `${UA} v${i}`);
    assert.equal((await visitors()).today, 20);
    await view('1.1.1.1', `${UA} v3`); await view('2.2.2.2');
    assert.equal((await visitors()).today, 21);
    w.goTo('2027-01-12T09:00:00Z');
    const id = (await w.campaign(a)).id;
    for (let i = 0; i < 9; i++) await w.call('GET', `/go/${id}`, '', undefined, { 'user-agent': `${UA} v${i}` });
    assert.equal((await w.call('GET', '/api/stats')).json.lifetime.validClicks, 5);
  });
  it('uses the platform header for the address, so shared proxies do not mix visitors up', async () => {
    await w.close(); w = await world({ env: { RENDER: 'true', RATE_LIMITS: 'on' } });
    const from = (ip: string, proxy: string) => w.call('POST', '/api/pageview', '', {}, { 'cf-connecting-ip': ip, 'x-forwarded-for': proxy });
    for (const proxy of ['10.0.0.1', '10.0.0.2', '10.0.0.3']) await from('5.5.5.5', proxy);
    await from('6.6.6.6', '10.0.0.1');
    await from('2001:db8:1:2::1', '10.0.0.1'); await from('2001:db8:1:2:aaaa::9', '10.0.0.1');
    assert.equal((await visitors()).today, 3);
    const left = async (ip: string) => Number((await from(ip, '10.0.0.9')).headers['x-ratelimit-remaining']);
    assert.deepEqual([await left('7.7.7.7'), await left('7.7.7.7'), await left('8.8.4.4')], [119, 118, 119]);
  });
  it('a spoofed forwarding header does not invent visitors', async () => {
    for (let i = 0; i < 5; i++) await view(`9.9.9.${i}, 1.1.1.1`);
    assert.equal((await visitors()).today, 1);
  });
  it('counts only real, first clicks', async () => {
    const a = await w.business('Alpha');
    await w.pay(a, 50);
    assert.match(String((await w.call('GET', `/go/${(await w.campaign(a)).id}`)).headers.location), /ended=1/, 'no clicks before the day starts');
    w.goTo('2027-01-12T09:00:00Z');
    const go = `/go/${(await w.campaign(a)).id}?from=hero`;
    const click = (cookie = '', h: Record<string, string> = {}) => w.call('GET', go, cookie, undefined, h);
    assert.equal((await click()).headers.location, 'https://alpha.com/');
    await Promise.all([click(), click()]);
    await click('', { 'user-agent': 'curl/8' });
    await click('', { 'sec-purpose': 'prefetch', 'x-forwarded-for': '7.7.7.7' });
    await click(a.cookie, { 'x-forwarded-for': '8.8.8.8' });
    assert.equal((await w.call('GET', '/api/stats')).json.lifetime.validClicks, 1);
    w.advance(DAY);
    assert.match(String((await click()).headers.location), /ended=1/);
  });
});

describe('live stream', () => {
  it('pushes payments at once and the new day at midnight, with server time in every message', async () => {
    const a = await w.business('Alpha');
    await w.live.start();
    await w.app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = w.app.server.address() as { port: number };
    const seen: any[] = [];
    const req = http.get({ port, path: '/api/live/stream' }, (res) => {
      let buf = '';
      res.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n\n')) >= 0) { const m = /data: (.*)/.exec(buf.slice(0, i)); if (m) seen.push(JSON.parse(m[1]!)); buf = buf.slice(i + 2); } });
      res.on('error', () => {});
    });
    req.on('error', () => {});
    const until = async (f: (s: any) => boolean) => { for (let i = 0; i < 100; i++) { if (seen.length && f(seen.at(-1))) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(JSON.stringify(seen.at(-1))); };
    await until((s) => s.tomorrow.campaigns.length === 0);
    await w.pay(a, 50);
    await until((s) => s.tomorrow.campaigns[0]?.name === 'Alpha');
    w.goTo('2027-01-11T22:59:58.500Z');
    await w.db.query(`select pg_notify('auction','')`);
    await until((s) => s.serverTime > '2027-01-11T22:59:58');
    await until((s) => s.today.campaigns[0]?.name === 'Alpha');
    const at = Date.parse(seen.at(-1).serverTime) - Date.parse('2027-01-11T23:00:00Z');
    assert.ok(at >= 0 && at < 500, `pushed ${at} ms after midnight`);
    req.destroy();
  });
});

describe('first administrator', () => {
  it('needs the setup code, which also lets a locked-out owner back in', async () => {
    await w.close(); w = await world({ env: { ADMIN_SETUP_CODE: 'a-long-setup-code' } });
    const a = await w.account();
    const claim = (cookie: string, code: string) => w.call('POST', '/api/admin/claim', cookie, { code });
    assert.equal((await claim('', 'a-long-setup-code')).status, 401);
    assert.equal((await claim(a.cookie, 'wrong')).status, 403);
    assert.equal((await w.call('GET', '/api/admin/overview', a.cookie)).status, 404);
    assert.equal((await claim(a.cookie, ' a-long-setup-code ')).status, 200);
    assert.equal((await w.call('GET', '/api/admin/overview', a.cookie)).status, 200);
  });
  it('lets nobody make an account on a deployed site without the code', async () => {
    await w.close(); w = await world({ env: { ADMIN_SETUP_CODE: 'a-long-setup-code' } });
    const reg = (code?: string) => w.call('POST', '/api/register', '', { email: 'new@x.dev', password: 'long enough one', ...(code ? { code } : {}) });
    assert.equal((await reg()).status, 403); assert.equal((await reg('wrong')).status, 403);
    const ok = await reg('a-long-setup-code');
    assert.equal((await w.call('GET', '/api/admin/overview', String(ok.headers['set-cookie']).split(';')[0]!)).status, 200);
  });
  it('is switched off when no code is set', async () => {
    const a = await w.account();
    await w.db.query('update advertisers set is_admin = false');
    assert.equal((await w.call('POST', '/api/admin/claim', a.cookie, { code: 'null' })).status, 403);
    assert.throws(() => loadConfig({ ADMIN_SETUP_CODE: 'short' }), /16 characters/);
  });
});

describe('launch safety', () => {
  const live = { PAYMENTS_MODE: 'auto', PUBLIC_ORIGIN: 'https://throneday.example', STRIPE_SECRET_KEY: 'sk_live_x' };
  const signed = { ...live, LIVE_PAYMENTS_AUTHORIZED_BY: 'a', LIVE_SECURITY_REVIEWED_BY: 'b', LIVE_TERMS_REVIEWED_BY: 'c', LEGAL_NAME: 'n', LEGAL_ADDRESS: 'a', LEGAL_EMAIL: 'e' };
  it('will not take live payments until the owner signed off and the legal notice is filled in', () => {
    assert.throws(() => loadConfig(live), /LIVE_PAYMENTS_AUTHORIZED_BY.*LEGAL_EMAIL/);
    for (const k of Object.keys(signed).filter((k) => /^(LIVE|LEGAL)_/.test(k))) assert.throws(() => loadConfig({ ...signed, [k]: ' ' }), new RegExp(k));
    const cfg = loadConfig(signed);
    assert.deepEqual([cfg.paymentsMode, cfg.production, cfg.rateLimits], ['stripe_live', true, true]);
    assert.throws(() => loadConfig({ ...signed, PUBLIC_ORIGIN: 'http://x.dev' }), /https/);
    assert.throws(() => loadConfig({ ...signed, PAYMENTS_MODE: 'stripe_test' }), /does not match/);
    assert.throws(() => loadConfig({ NODE_ENV: 'production', PUBLIC_ORIGIN: 'https://throneday.example' }), /sandbox cannot run/);
  });
  it('fills the legal pages from the settings, safely', async () => {
    await w.close(); w = await world({ env: { LEGAL_NAME: 'Ada <b>Test</b>', LEGAL_ADDRESS: 'Weg 1 | 12345 Ort', LEGAL_EMAIL: 'ada@x.dev' } });
    const page = (await w.call('GET', '/impressum')).body;
    assert.ok(page.includes('Weg 1<br>12345 Ort') && page.includes('mailto:ada@x.dev') && !page.includes('<b>Test') && !page.includes('{{'));
    assert.ok(!(await w.call('GET', '/privacy')).body.includes('{{'));
  });
  it('gives shared links a full address and picture, and keeps test sites out of search engines', async () => {
    for (const path of ['/', '/index.html']) {
      const page = (await w.call('GET', path)).body;
      assert.ok(page.includes('content="http://localhost:3000/share.png"') && !page.includes('{{'));
    }
    assert.equal((await w.call('GET', '/share.png')).headers['content-type'], 'image/png');
    assert.match((await w.call('GET', '/robots.txt')).body, /Disallow: \/\n/);
    assert.match((await w.call('GET', '/sitemap.xml')).body, /<loc>http:\/\/localhost:3000\/archive<\/loc>/);
  });
  it('labels sandbox figures as sandbox', async () => assert.equal((await w.call('GET', '/api/stats')).json.mode, 'sandbox'));
});

describe('website review fetch', () => {
  it('blocks private, local and special addresses', () => {
    for (const ip of ['127.0.0.1', '10.1.1.1', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1', '64:ff9b::7f00:1', '2002:7f00:1::']) assert.equal(isPublicAddress(ip), false, ip);
    for (const ip of ['8.8.8.8', '93.184.216.34', '2606:4700::1111']) assert.equal(isPublicAddress(ip), true, ip);
  });
  it('refuses a name that resolves privately, even partly', async () => {
    await assert.rejects(fetchSite('https://rebind.com', (async () => [{ address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 }]) as any), /non-public/);
  });
  it('accepts normal addresses and refuses tricks', () => {
    assert.equal(parseWebsite('example.com'), 'https://example.com/');
    for (const bad of ['javascript:alert(1)', 'https://user:pw@site.com', 'http://127.0.0.1', 'http://2130706433', 'http://[::1]/', 'https://site.com:8080', 'http://localhost', 'http://x.internal']) assert.throws(() => parseWebsite(bad), Error, bad);
  });
  it('takes the name and description from the page, as plain text of a safe length', () => {
    assert.deepEqual(readSite('<title>Home | Kiln &amp; Co</title><meta name="description" content="Fresh coffee, roasted &quot;daily&quot;.">'), { text: 'Fresh coffee, roasted daily . Home | Kiln Co', name: 'Home | Kiln & Co', description: 'Fresh coffee, roasted "daily".' });
    assert.equal(readSite('<meta property="og:site_name" content="Kiln"><title>Long title</title>').name, 'Kiln');
    const odd = readSite(`<title>${'word '.repeat(60)}</title><meta name=description content="&lt;b&gt;short">`);
    assert.ok(odd.name!.length <= 80);
    assert.deepEqual(readSite('<p>nothing useful</p>').name, null);
  });
  it('reads visible text, not scripts', () => assert.equal(htmlToText('<meta name="description" content="Fresh bread"><script>casino</script><p>Bakery</p>'), 'Fresh bread Bakery'));
});
