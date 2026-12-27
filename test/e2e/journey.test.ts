import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync } from 'node:fs';
import { UA, world, type World } from '../helpers.ts';

const { chromium } = createRequire(import.meta.url)('playwright');
const PORT = 3111, ORIGIN = `http://localhost:${PORT}`, SHOTS = new URL('../../test-artifacts/', import.meta.url).pathname;
mkdirSync(SHOTS, { recursive: true });
let w: World, browser: any;
let site = { text: '', name: '', description: '' };
const problems: string[] = [];

before(async () => {
  w = await world({ env: { PUBLIC_ORIGIN: ORIGIN, ADMIN_SETUP_CODE: 'a-long-setup-code' }, fetchPage: async () => site });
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
  page.on('console', (m: any) => { if (m.type() === 'error' && !/40[1349]/.test(m.text())) problems.push(m.text()); });
  return page;
}
/** Everything a company has to do: a link, an amount, pay. */
async function enter(page: any, url: string, minus = 0) {
  await page.goto(ORIGIN);
  await page.getByRole('button', { name: /^Pay €/ }).waitFor();
  for (let i = 0; i < minus; i++) await page.locator('#less').click();
  await page.locator('#claim [name=url]').fill(url);
  await page.getByRole('button', { name: /^Pay €/ }).click();
  await page.getByRole('button', { name: /simulated/ }).click();
  await page.getByText(/^Payment of .* confirmed/).waitFor({ timeout: 15000 });
}
async function pay(page: any, euros?: number) {
  if (euros) await page.locator('.bidform [name=euros]').fill(String(euros));
  await page.locator('.bidform button').click();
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
  assert.equal(await visitor.locator('#claim input').count(), 1, 'the link is the only thing to fill in');
  await visitor.goto(`${ORIGIN}/advertise`);
  await visitor.getByRole('button', { name: 'Pay €10' }).waitFor();
  assert.equal(await visitor.locator('input').count(), 1, 'no sign-up, no login');
  await visitor.screenshot({ path: `${SHOTS}advertise-new.png` });
  await visitor.goto(ORIGIN);

  const anna = await person(), ben = await person(), boss = await person();
  site = { text: 'Bakery', name: 'Harbour Bakery', description: 'Fresh sourdough bread, cakes and coffee, delivered in the city.' };
  await anna.goto(ORIGIN);
  for (let i = 0; i < 14; i++) await anna.locator('#extra').click();
  await anna.locator('#claim [name=url]').fill('harbourbakery.com');
  await anna.getByRole('button', { name: 'Pay €150' }).click();
  await anna.getByRole('button', { name: /simulated/ }).click();
  await anna.getByText('You’d be #1 for Tuesday 12 January.').waitFor();
  await w.worker.runOnce();

  // The administrator is the only one who logs in.
  await w.db.query('update advertisers set is_admin = false');
  await boss.goto(`${ORIGIN}/admin`);
  await boss.locator('[name=email]').fill('boss@mail.dev');
  await boss.locator('[name=password]').fill('a long password');
  await boss.getByRole('button', { name: /First time here/ }).click();
  await boss.locator('[name=code]').fill('a-long-setup-code');
  await boss.getByRole('button', { name: 'Make me the administrator' }).click();
  const card = boss.locator('form.panel').first();
  await card.waitFor();
  assert.equal(await card.locator('[name=name]').inputValue(), 'Harbour Bakery', 'read from the website');
  assert.ok(await card.getByLabel('Restaurants and food').isChecked(), 'the category was suggested');
  await boss.screenshot({ path: `${SHOTS}admin.png` });
  await card.getByRole('button', { name: 'Approve' }).click();
  await visitor.locator('#tomorrow-board .name', { hasText: 'Harbour Bakery' }).waitFor(); // arrives without a reload

  site = { text: 'Coffee', name: 'Kiln Coffee', description: 'Specialty coffee roaster with weekly deliveries and a small cafe.' };
  await enter(ben, 'kilncoffee.com', 6); // €160 is first place; six steps down is €100
  await ben.getByText('You’d be #2 for Tuesday 12 January.').waitFor();
  await w.worker.runOnce();
  await boss.reload();
  await boss.locator('form.panel').first().getByRole('button', { name: 'Approve' }).click();
  await boss.getByText('Nothing is waiting for review.').waitFor();
  await ben.goto(`${ORIGIN}/advertise`);
  await ben.getByText('First place costs €60 more right now. €60 would make you #1.').waitFor();
  assert.equal((await ben.locator('.rank').innerText()).replace(/\s+/g, ' '), '#2 of 2 for Tuesday 12 January');
  await ben.getByRole('button', { name: 'Get my private link' }).click();
  const link = await ben.getByLabel('Your private link', { exact: true }).last().inputValue();
  await ben.screenshot({ path: `${SHOTS}advertise.png`, fullPage: true });
  const phone = await person();
  await phone.goto(link);
  await phone.locator('.rank').waitFor();
  assert.ok(!phone.url().includes('key='), 'the key leaves the address bar');
  // The same link from a browser that has never bid: only the difference is charged.
  const colleague = await person();
  await colleague.goto(ORIGIN);
  await colleague.locator('#claim [name=url]').fill('https://www.kilncoffee.com');
  await colleague.getByRole('button', { name: 'Pay €160' }).click();
  await colleague.getByRole('heading', { name: '€60' }).waitFor();
  await colleague.getByRole('button', { name: /simulated/ }).click();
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
