import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { UA, world, type World } from '../helpers.ts';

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

const now = async () => { await w.db.query(`select pg_notify('auction','')`); };

it('runs from bidding today to being shown tomorrow, in the browser', async () => {
  const visitor = await person();
  await visitor.goto(ORIGIN);
  await visitor.getByRole('heading', { name: 'Bid today. Compete for the top.' }).waitFor();
  await visitor.getByText('Nobody booked today').waitFor();
  await visitor.getByText('No bids for tomorrow yet').waitFor();
  await visitor.getByText('Test mode.').waitFor();
  await visitor.screenshot({ path: `${SHOTS}home-empty.png` });
  assert.ok(await visitor.locator('#less').isDisabled());
  await visitor.locator('#extra').click();
  assert.equal(await visitor.locator('#price').innerText(), '€20');
  await visitor.locator('#claim [name=url]').fill('carried.com');
  await visitor.getByRole('button', { name: 'Bid for tomorrow' }).click();
  await visitor.locator('#register').waitFor();
  await visitor.goto(ORIGIN);

  const anna = await person(), ben = await person(), boss = await person();
  await signUp(anna, 'anna@mail.dev', 'Harbour Bakery', 'Fresh sourdough bread, cakes and coffee, delivered in the city.');
  await pay(anna, 150);
  await anna.getByText('You’d be #1 for Tuesday 12 January.').waitFor();
  await signUp(boss, 'boss@mail.dev', 'Boss Office', 'Just an office for the administrator.');
  await w.db.query(`update advertisers set is_admin = true where email = 'boss@mail.dev'`);
  await w.worker.runOnce();
  await boss.goto(`${ORIGIN}/admin`);
  const card = boss.locator('form.panel', { hasText: 'Harbour Bakery' });
  assert.ok(await card.getByLabel('Restaurants and food').isChecked(), 'the category was suggested');
  await card.getByRole('button', { name: 'Approve' }).click();
  await visitor.locator('#tomorrow-board .name', { hasText: 'Harbour Bakery' }).waitFor(); // arrives without a reload

  await signUp(ben, 'ben@mail.dev', 'Kiln Coffee', 'Specialty coffee roaster with weekly deliveries and a small cafe.');
  await ben.locator('.bidform [name=euros]').fill('155');
  await ben.getByText('€155 would make you #2.').waitFor();
  await ben.locator('.bidform [name=terms]').check();
  await ben.getByRole('button', { name: /^Continue to pay/ }).click();
  await ben.getByText(/short of the €160 needed/).waitFor();
  await pay(ben, 100);
  await ben.getByText('You’d be #2 for Tuesday 12 January.').waitFor();
  await boss.reload();
  const kiln = boss.locator('form.panel', { hasText: 'Kiln Coffee' });
  if (!(await kiln.getByLabel('Restaurants and food').isChecked())) await kiln.getByLabel('Restaurants and food').check();
  await kiln.getByRole('button', { name: 'Approve' }).click();
  await ben.goto(`${ORIGIN}/advertise`);
  await ben.getByText('First place costs €60 more right now. €60 would make you #1.').waitFor();
  assert.equal((await ben.locator('.rank').innerText()).replace(/\s+/g, ' '), '#2 of 2 for Tuesday 12 January');
  await ben.screenshot({ path: `${SHOTS}advertise.png`, fullPage: true });
  await pay(ben);
  await visitor.locator('#tomorrow-board .lot').first().getByText('Kiln Coffee').waitFor();
  await visitor.locator('#next', { hasText: '€170' }).waitFor();

  // Ben leaves a form open; the clock passes midnight on the open front page.
  w.goTo('2027-01-11T22:59:57Z'); await now();
  await visitor.locator('#closing .clock.soon').waitFor();
  await visitor.locator('#today-board .lot').first().getByText('Kiln Coffee').waitFor();
  await visitor.getByText('No bids for tomorrow yet').waitFor();
  await w.worker.runOnce();
  await ben.goto(`${ORIGIN}/advertise`);
  await ben.getByText('You’re #1 today.').waitFor();
  await ben.getByRole('heading', { name: 'Bid for Wednesday 13 January' }).waitFor();
  w.goTo('2027-01-12T10:00:00Z');
  await pay(ben, 40);
  await pay(anna, 30);

  await visitor.locator('#search input').fill('coffee');
  await visitor.getByRole('button', { name: 'Search' }).click();
  await visitor.locator('.result').first().getByText('Kiln Coffee').waitFor();
  assert.equal(await visitor.locator('.result .tag').first().innerText(), 'Sponsored');
  await visitor.getByRole('button', { name: 'Pets' }).click();
  await visitor.getByText('Nobody in Pets here').first().waitFor();
  await visitor.getByRole('button', { name: 'All', exact: true }).click();
  await visitor.locator('#tomorrow-board .lot').nth(1).waitFor();
  const clock = visitor.locator('#closing .clock');
  const t1 = await clock.innerText(); await visitor.waitForTimeout(1300);
  assert.match(t1, /^\d\dh \d\dm \d\ds$/); assert.notEqual(await clock.innerText(), t1);
  await visitor.waitForTimeout(500);
  await visitor.screenshot({ path: `${SHOTS}home.png`, fullPage: true });

  // A visitor whose own clock is a day wrong, in another timezone, sees the same time left.
  const wrong = await person({ timezoneId: 'America/New_York', viewport: { width: 390, height: 844 }, isMobile: true });
  await wrong.addInitScript(() => { const now = Date.now; Date.now = () => now() + 86_400_000; });
  await wrong.goto(ORIGIN);
  await wrong.locator('#activity li').first().waitFor();
  const secs = async (p: any) => { const [h, m, s] = (await p.locator('#closing .clock').innerText()).match(/\d+/g).map(Number); return h * 3600 + m * 60 + s; };
  assert.ok(Math.abs((await secs(wrong)) - (await secs(visitor))) <= 2);
  assert.match(await wrong.locator('#closing small').innerText(), /18:00 (GMT-5|EST), midnight in Berlin/);
  assert.equal(await wrong.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scrolling on a phone');
  await wrong.screenshot({ path: `${SHOTS}phone.png`, fullPage: true });

  w.goTo('2027-01-12T23:00:01Z');
  await visitor.goto(`${ORIGIN}/archive`);
  await visitor.getByRole('heading', { name: 'Tuesday 12 January' }).waitFor();
  assert.match(await visitor.locator('#days tbody tr').first().innerText(), /#1\s+Kiln Coffee\s+€100\s+€60\s+€160/);
  await visitor.screenshot({ path: `${SHOTS}archive.png` });
  assert.deepEqual(problems, []);
});
