# Throneday

Companies bid today for their rank on tomorrow's sponsored front page. Highest total wins. Node 22 and TypeScript (no build step), PostgreSQL 16, Stripe Checkout, plain HTML, CSS and JavaScript.

Payments run in a sandbox by default: no card, no real money. Live payments are locked. See [docs/PRODUCTION.md](docs/PRODUCTION.md).

## Put a test version online

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/Shantanucodes1211/throneday)

This creates the site and its database from `render.yaml`, on the free plan and with simulated payments. Afterwards:

1. In Render, open the `throneday` service, then Environment, and copy `ADMIN_SETUP_CODE`.
2. Go to `/admin` on your site, create the administrator login, and enter the code. It works once.

To use Stripe's test mode, set `PAYMENTS_MODE` to `auto` and `STRIPE_SECRET_KEY` to your test key (`sk_test_...`) in Render's Environment page. The site registers its own webhook.

The free database is deleted some time after 30 days unless you upgrade it, and free services cannot send email through SMTP.

## Run it

```bash
npm install
```
```bash
createuser throneday --pwprompt --createdb && createdb -O throneday throneday_dev
```
```bash
npm start
```

Open http://localhost:3000. Outside production the database schema is applied at startup. To review ads, create a login at `/admin`, then run this:

```bash
npm run make-admin -- you@example.com
```

Settings are listed in `.env.example`. Node does not load it by itself: use `node --env-file=.env src/main.ts`.

## Test it

```bash
npm run typecheck
```
```bash
npm test
```
```bash
npm run test:e2e
```

Tests need PostgreSQL and a role that may create databases (`TEST_DATABASE_SERVER`, default `postgres://throneday:throneday@localhost:5432`). They only ever wipe databases named `throneday_*_test`. The browser test needs Playwright with Chromium.

## How a day works

1. All day Monday, companies bid and pay for Tuesday and see their rank so far.
2. At midnight in `SITE_TIMEZONE` (default Berlin), bidding for Tuesday closes and the ranking is final.
3. All day Tuesday that ranking is on the front page, while bidding for Wednesday is open.
4. At the next midnight Wednesday takes over and Tuesday moves to the archive.

## The rules, and where they live

| Rule | Where |
| --- | --- |
| Each bid belongs to one day, with its start and end stored. Days run midnight to midnight, so 23 or 25 hours when the clocks change. | `days()` in `src/auction.ts` |
| What is open or shown is decided by comparing those times with the clock. No background job is involved. | `openRanking()`, `shownRanking()` in `src/auction.ts` |
| Time comes from the database, read after taking the auction lock. | `lockAuction()` in `src/auction.ts` |
| Taking first place costs EUR 10 more than the leader's total. Ties rank by who got there first. | `rerank()` in `src/auction.ts` |
| Paid bids are checked again at confirmation, then applied or refunded. | `onPaid()` and `deliver()` in `src/payments.ts` |
| Each provider event takes effect once, in the same transaction that records it. | `handleWebhook()` in `src/payments.ts` |
| Totals are always recomputed from payments. | `recompute()` in `src/auction.ts` |
| Relevance decides who appears in search. Bids only decide the order. | `src/matching.ts` |

Details worth knowing:

- Companies have no accounts. They enter a link and pay. A cookie remembers them, and a private link opens their page elsewhere.
- The same link is the same business, whoever pays. A second bid tops it up and costs only the difference.
- An ad's name and description are read from its website. The administrator can correct them.
- The smallest bid is EUR 10. Raising a bid charges only the difference.
- Being outbid means a lower rank, not a refund.
- An amount above the leader but less than EUR 10 above is refused, because it could not take first place. If a race still produces one, the leader keeps first place until someone reaches EUR 10 more.
- A payment confirmed after closing is refunded. It never moves to another day.
- A paid ad publishes itself. Administrators see payments at `/admin`, and can edit or remove an ad afterwards. Set `REVIEW_ADS=first` to approve each new website before it appears; bids not approved by midnight are then refunded.
- A final ranking takes no more bids, but refunds, chargebacks and suspensions still remove money or businesses from it.
- Suspending an advertiser refunds the bid for tomorrow, but not the day being shown.
- The day in a bid request must be the day open for bidding, so a form left open past midnight cannot buy the wrong day.
- Changing `SITE_TIMEZONE` while bids are open would move the day boundaries under them. Change it only with no open bids.
- Weekly and monthly visitors are sums of daily visitors.
