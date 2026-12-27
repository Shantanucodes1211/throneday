# Throneday

A 24-hour sponsored bidding marketplace. Node 22 and TypeScript (no build step), PostgreSQL 16, Stripe Checkout, plain HTML, CSS and JavaScript.

Payments run in a sandbox by default: no card, no real money. Live payments are locked. See [docs/PRODUCTION.md](docs/PRODUCTION.md).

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

Open http://localhost:3000. Outside production the database schema is applied at startup. To review ads, register on the site, then run this and open `/admin`:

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

## The rules, and where they live

| Rule | Where |
| --- | --- |
| A campaign lasts exactly 24 hours. Top-ups never move the end. | database constraint `exactly_24_hours`; `src/auction.ts` |
| Time comes from the database clock, read after taking the auction lock. | `clock()` in `src/db.ts` |
| Expired campaigns are excluded by every read, even if background jobs stop. | `ranking()` in `src/auction.ts` |
| Overtaking an active leader takes EUR 10 more. Ties rank by who got there first. | `rerank()` in `src/auction.ts` |
| One leader at a time: a single row holds it, and locking that row serialises all changes. | `auction_state` table |
| Paid bids are checked again at confirmation, then applied or refunded. | `onPaid()` and `deliver()` in `src/payments.ts` |
| Each provider event takes effect once, in the same transaction that records it. | `handleWebhook()` |
| Bid totals are always recomputed from payments. | `recompute()` in `src/auction.ts` |
| Relevance decides who appears in search. Bids only decide the order. | `src/matching.ts` |

Choices the brief left open:

- The smallest opening bid is EUR 10.
- An amount above the leader but less than EUR 10 above is refused, because it could not take first place. If a race still produces one, the leader keeps first place until someone reaches EUR 10 more.
- If the leader's own money is refunded or charged back, the highest remaining bid leads, without the EUR 10 rule.
- The 24 hours start at payment or approval, whichever comes later, so waiting for review costs no time.
- A top-up confirmed after the campaign ended is always refunded.
- Suspending an advertiser ends the campaign without an automatic refund.
- Weekly and monthly visitors are sums of daily visitors. Visitor ids change daily, so repeat visitors across days cannot be recognised.
