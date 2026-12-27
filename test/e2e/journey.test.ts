import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { DAY, HOUR, UA, world, type World } from '../helpers.ts';

const { chromium } = createRequire(import.meta.url)('playwright');
const PORT = 3111, ORIGIN = `http://localhost:${PORT}`, SHOTS = new URL('../../test-artifacts/', import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });
let w: World, browser: any;
const problems: string[] = [];

before(async () => {
  w = await world({ env: { PUBLIC_ORIGIN: ORIGIN } });
  await w.live.start();
  await w.app.listen({ port: PORT, host: '127.0.0.1' });
  browser = await chromium.launch();
});
after(async () => { await browser?.close(); await w?.close(); });

async function person(o: object = {}) {
  const ctx = await browser.newContext({ userAgent: UA, viewport: { width: 1280, height: 900 }, locale: 'en-GB', timezoneId: 'Europe/Berlin', ...o });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e: Error) => problems.push(e.message));
  page.on('console', (m: any) => { if (m.type() === 'error' && !/40[149]|409/.test(m.text())) problems.push(m.text()); });
  return page;
}
async function signUp(page: any, email: string, name: string, description: string) {
  await page.goto(`${ORIGIN}/advertise`);
  await page.locator('#register [name=email]').fill(email);
  await page.locator('#register [name=password]').fill('a long password');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.locator('#add [name=name]').fill(name);
  await page.locator('#add [name=url]').fill(`${name.toLowerCase().replace(/\W/g, '')}.com`);
  await page.locator('#add [name=description]').fill(description);
  await page.getByRole('button', { name: 'Add business' }).click();
  await page.getByRole('heading', { name, exact: true }).waitFor();
}
async function pay(page: any, euros?: number) {
  if (euros) await page.locator('.bidform [name=euros]').fill(String(euros));
  await page.locator('.bidform [name=terms]').check();
  await page.getByRole('button', { name: /^Continue to pay/ }).click();
  await page.getByRole('button', { name: /simulated/ }).click();
  await page.getByText(/^Payment of .* confirmed/).waitFor({ timeout: 15000 });
}

it('runs an auction from first bid to expiry in the browser', async () => {
  const visitor = await person();
  await visitor.goto(ORIGIN);
  await visitor.getByRole('heading', { name: 'Bid today. Compete for the top.' }).waitFor();
  await visitor.getByText('Nobody is bidding right now').waitFor();
  await visitor.getByText('Test mode.').waitFor();
  await visitor.screenshot({ path: `${SHOTS}home-empty.png` });

  // The front-page price steps by EUR 10, never below the winning bid, and carries over to the bid form.
  assert.ok(await visitor.locator('#less').isDisabled());
  await visitor.locator('#extra').click();
  assert.equal(await visitor.locator('#price').innerText(), '€20');
  await visitor.locator('#claim [name=url]').fill('carried.com');
  await visitor.getByRole('button', { name: 'Start your 24-hour bid' }).click();
  await visitor.locator('#register').waitFor();
  await visitor.goto(ORIGIN);

  const anna = await person(), ben = await person(), boss = await person();
  await signUp(anna, 'anna@mail.dev', 'Harbour Bakery', 'Fresh sourdough bread, cakes and coffee, delivered in the city.');
  await pay(anna, 150);
  await anna.getByText('Your 24 hours start when it’s approved.').waitFor();

  await signUp(boss, 'boss@mail.dev', 'Boss Office', 'Just an office for the administrator.');
  await w.db.query(`update advertisers set is_admin = true where email = 'boss@mail.dev'`);
  await w.worker.runOnce();
  await boss.goto(`${ORIGIN}/admin`);
  const card = boss.locator('form.panel', { hasText: 'Harbour Bakery' });
  assert.ok(await card.getByLabel('Restaurants and food').isChecked(), 'the category was suggested');
  await boss.screenshot({ path: `${SHOTS}admin.png` });
  await card.getByRole('button', { name: 'Approve' }).click();
  await visitor.locator('.lot .name', { hasText: 'Harbour Bakery' }).waitFor(); // arrives without a reload

  await signUp(ben, 'ben@mail.dev', 'Kiln Coffee', 'Specialty coffee roaster with weekly deliveries and a small cafe.');
  await ben.locator('.bidform [name=euros]').fill('155');
  await ben.locator('.bidform [name=terms]').check();
  await ben.getByRole('button', { name: /^Continue to pay/ }).click();
  await ben.getByText(/short of the €160 needed/).waitFor();
  await pay(ben, 100);
  await w.worker.runOnce();
  await boss.reload();
  await boss.locator('form.panel', { hasText: 'Kiln Coffee' }).getByRole('button', { name: 'Approve' }).click();
  await ben.goto(`${ORIGIN}/advertise`);
  await ben.getByText('First place costs €60 more right now.').waitFor();
  assert.equal(await ben.locator('.bidform [name=euros]').inputValue(), '60');
  await ben.getByText('Paying more doesn’t buy more time.').waitFor();
  await ben.screenshot({ path: `${SHOTS}advertise.png`, fullPage: true });
  w.advance(2 * HOUR);
  await pay(ben);
  await visitor.locator('.lot').first().getByText('Kiln Coffee').waitFor();
  await visitor.locator('#next', { hasText: '€170' }).waitFor();

  await visitor.locator('#search input').fill('coffee');
  await visitor.getByRole('button', { name: 'Search' }).click();
  await visitor.locator('.result').first().getByText('Kiln Coffee').waitFor();
  assert.equal(await visitor.locator('.result .tag').first().innerText(), 'Sponsored');
  await visitor.getByRole('button', { name: 'Pets' }).click();
  await visitor.getByText('Nobody in Pets is bidding right now').waitFor();
  await visitor.getByRole('button', { name: 'All', exact: true }).click();
  const clock = visitor.locator('.lot .clock').first();
  const t1 = await clock.innerText(); await visitor.waitForTimeout(1300);
  assert.match(t1, /^\d\dh \d\dm \d\ds$/); assert.notEqual(await clock.innerText(), t1);
  await visitor.waitForTimeout(500);
  await visitor.screenshot({ path: `${SHOTS}home.png`, fullPage: true });

  // A visitor whose own clock is a day wrong, in another timezone, sees the same time left.
  const wrong = await person({ timezoneId: 'America/New_York', viewport: { width: 390, height: 844 }, isMobile: true });
  await wrong.addInitScript(() => { const now = Date.now; Date.now = () => now() + 86_400_000; });
  await wrong.goto(ORIGIN);
  const secs = async (p: any) => { const [h, m, s] = (await p.locator('.lot .clock').first().innerText()).match(/\d+/g).map(Number); return h * 3600 + m * 60 + s; };
  assert.ok(Math.abs((await secs(wrong)) - (await secs(visitor))) <= 2);
  assert.match(await wrong.locator('.lot .time small').first().innerText(), /GMT-[45]|E[SD]T/);
  assert.equal(await wrong.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scrolling on a phone');
  await wrong.locator('#activity li').first().waitFor();
  await wrong.screenshot({ path: `${SHOTS}phone.png`, fullPage: true });

  await visitor.locator('#theme').click();
  await visitor.evaluate(() => scrollTo(0, 0));
  await visitor.screenshot({ path: `${SHOTS}dark.png` });
  await visitor.locator('#theme').click();

  // Both campaigns end; the open page notices by itself.
  const c = (await w.db.query('select max(expires_at) as m, min(expires_at) as n from campaigns')).rows[0];
  const now = +new Date((await w.board()).serverTime);
  w.advance(c.n - now - 3_000);
  await w.db.query(`select pg_notify('auction','')`);
  await visitor.locator('.lot.closing').first().waitFor();
  await visitor.screenshot({ path: `${SHOTS}closing.png` });
  w.advance(DAY);
  await w.db.query(`select pg_notify('auction','')`);
  await visitor.getByText('Nobody is bidding right now').waitFor();
  await w.worker.runOnce();
  await visitor.goto(`${ORIGIN}/archive`);
  await visitor.getByText('Harbour Bakery').waitFor();
  await visitor.screenshot({ path: `${SHOTS}archive.png` });
  await ben.goto(`${ORIGIN}/advertise`);
  await ben.getByText('A new one starts from zero.').waitFor();
  assert.deepEqual(problems, []);
});
