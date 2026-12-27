# Before taking real money

The server refuses to start with `PAYMENTS_MODE=stripe_live` until the first four items are done. That lock is in `src/config.ts`.

## Blockers

1. **Terms.** `/terms` is a draft that no lawyer has read. Have it reviewed for your country, including whether you sell to consumers, withdrawal rights, sponsored-ranking disclosure, and suspension without refund. Then publish it and change `TERMS_VERSION`.
2. **Security review.** Nobody independent has reviewed the code. Then set `LIVE_SECURITY_REVIEWED_BY`.
3. **Business sign-off.** Set `LIVE_PAYMENTS_AUTHORIZED_BY` and `LIVE_TERMS_REVIEWED_BY` to the people responsible.
4. **HTTPS and hosting.** Production requires an `https://` `PUBLIC_ORIGIN`. Set `TRUST_PROXY_HOPS` to the exact number of proxies in front of the app; too high lets visitors fake their address.
5. **Stripe has never been contacted.** Requests and signatures were tested against a local stand-in. Run the whole flow with `PAYMENTS_MODE=stripe_test` and real test keys, including a refund, a dispute and a delayed webhook. Point a webhook at `/webhooks/payments` with: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`, `checkout.session.expired`, `charge.refunded`, `refund.failed`, `charge.dispute.created`, `charge.dispute.closed`.
6. **Tax and invoices.** Stripe creates an invoice for every payment and a credit note for every automatic refund. Seller name, address and tax number come from the Stripe account's settings, so fill those in. Set `INVOICE_FOOTER` to the VAT note your tax adviser gives you. No VAT is calculated: if you have to charge it, that still has to be built. Above EUR 250 the payer must enter an address; below it is optional. Stripe charges for invoices, so check its prices.
7. **Privacy notice and legal notice.** Neither page exists. If `AI_MATCHING` is on, website text and unmatched searches go to Anthropic; say so.

## Unchecked ads

Ads publish themselves, so anyone who pays can put a link and its site's text on the front page. Look at `/admin` often and remove scams or unlawful content quickly. `REVIEW_ADS=first` brings approval back. Refunds cost you: Stripe may keep its fee on the original payment.

## Switching to real payments

After every blocker above is done:

1. Create a new, paid PostgreSQL database. The server refuses to go live on one that holds test payments.
2. In Stripe's live mode, create a secret key and a webhook to `https://<your site>/webhooks/payments` with the events listed above.
3. Set in the hosting environment: `NODE_ENV=production`, `PAYMENTS_MODE=stripe_live`, `PUBLIC_ORIGIN`, `DATABASE_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `INVOICE_FOOTER`, `LIVE_PAYMENTS_AUTHORIZED_BY`, `LIVE_SECURITY_REVIEWED_BY`, `LIVE_TERMS_REVIEWED_BY`, and a paid plan.
4. Start with `npm run migrate && npm start`.
5. Pay one real bid of EUR 10 yourself, check the ranking, the invoice and the payout, then tell others.

## Missing features

- Companies have no email on file, so rank changes only show on their page. Stripe can email payment receipts if you switch that on. A company that loses both its browser and its private link needs help by hand.
- Password reset for administrators.
- Two-step login for administrators, and a stored log of their decisions (they are only in the server log).
- Reconciliation. If Stripe gives up on a webhook after its retries, that payment has to be found by hand.
- Alerts. Watch for refunds with status `refund_failed` or many attempts (shown in `/admin`), and for webhook errors.
- Backups. Set up point-in-time recovery for PostgreSQL and try a restore.

## Not tested

- AI matching against the real Claude API. It is off by default; keyword matching is used, and also takes over if the AI fails. The default model, Claude Opus 5.6, needs 30-day data retention.
- Sending email through a real mail server.
- Reading advertisers' websites over the open internet.
- Load. All auction changes queue behind one lock, which is simple and correct; measure it before a big launch.

## Deploying

Run `npm run migrate`, then `npm start`. Several instances can share one database. Check `/healthz` and `/readyz`.
