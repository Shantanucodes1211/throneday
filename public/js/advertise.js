import { $, api, config, countdown, dayName, eur, h, onLive, serverNow, syncClock, when } from './common.js';

const main = $('main');
const title = main.querySelector('.title');
const cfg = await config();
const params = new URLSearchParams(location.search);
const wanted = { url: params.get('url') ?? '', euros: Number.parseInt(params.get('euros'), 10) || 0 }; // carried over from the front page
history.replaceState(null, '', location.pathname + location.hash);
let me;
let live;

const say = (el, text, bad = true) => el.replaceChildren(text ? h('p', { class: `msg${bad ? ' bad' : ''}`, role: bad ? 'alert' : 'status' }, text) : '');
/** Runs a form's action once at a time and shows what went wrong next to it. */
function form(props, onsubmit, ...children) {
  const out = h('div');
  const f = h('form', { ...props, onsubmit: async (ev) => {
    ev.preventDefault();
    const btn = f.querySelector('button.btn:not([type=button])');
    btn.disabled = true;
    say(out, '');
    try { await onsubmit(Object.fromEntries(new FormData(f)), f); } catch (e) { say(out, e.message); if (e.status === 409) await load(false); } finally { btn.disabled = false; }
  } }, ...children, out);
  return f;
}
const field = (label, input, hint) => h('div', { class: 'field' }, h('label', {}, label, input), hint && h('p', { class: 'note small' }, hint));

function loggedOut() {
  const creds = (mode) => [
    field('Email', h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true })),
    field('Password', h('input', { name: 'password', type: 'password', autocomplete: mode === 'register' ? 'new-password' : 'current-password', minLength: 10, required: true }), mode === 'register' ? 'At least 10 characters.' : null)];
  main.replaceChildren(title, h('div', { class: 'two' },
    h('div', { class: 'panel' }, h('h2', {}, 'Create an account'), form({ id: 'register' }, async (d) => { await api('/api/register', d); await load(); }, creds('register'), h('button', { class: 'btn' }, 'Create account'))),
    h('div', { class: 'panel' }, h('h2', {}, 'Log in'), form({ id: 'login' }, async (d) => { await api('/api/login', d); await load(); }, creds('login'), h('button', { class: 'btn' }, 'Log in')))));
}

function bidForm(b, bid) {
  const topup = Boolean(bid);
  const own = bid?.eligible_cents ?? 0;
  const day = me.tomorrow.day; // the day this form is for, even if it is still open after midnight
  const toFirst = () => (live?.tomorrow.minimumWinningCents ?? me.minimumWinningCents) - own;
  const leading = bid?.position === 1;
  let key = crypto.randomUUID();
  const amount = h('input', { name: 'euros', type: 'number', min: topup ? 1 : cfg.openingBidCents / 100, step: 1, inputmode: 'numeric', required: true, value: String(Math.max(topup ? 0 : wanted.euros, (leading ? cfg.incrementCents : toFirst()) / 100)) });
  const now = h('p', { class: 'note small', 'aria-live': 'polite' });
  const btn = h('button', { class: 'btn' });
  const fallback = h('fieldset', {}, h('legend', {}, 'What if someone takes first place while you’re paying?'),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: 'fallback', value: 'keep', checked: true }), 'Keep my bid and give me the best spot it gets'),
    h('label', { class: 'check' }, h('input', { type: 'radio', name: 'fallback', value: 'refund' }), 'Skip the bid and refund me in full'));
  /** The rank this amount would get right now. */
  const rank = (total) => {
    const others = (live?.tomorrow.campaigns ?? []).filter((c) => c.id !== bid?.id);
    return 1 + others.filter((c) => c.bidCents >= total || (c.position === 1 && total < c.bidCents + cfg.incrementCents)).length;
  };
  const update = () => {
    const need = toFirst();
    const cents = Math.round(Number(amount.value) * 100) || 0;
    const first = leading ? 'You’re in first place. Adding more makes you harder to beat.' : `First place costs ${eur(need)} ${topup ? 'more ' : ''}right now.`;
    now.textContent = live && cents && !leading ? `${first} ${eur(cents)} would make you #${rank(own + cents)}.` : first;
    fallback.hidden = leading || cents < need;
    btn.textContent = cents ? `Continue to pay ${eur(cents)}` : 'Continue to payment';
  };
  const f = form({}, async (d) => {
    const cents = Math.round(Number(d.euros) * 100);
    const target = !leading && cents >= toFirst() ? 'first' : 'any';
    try {
      const r = await api('/api/bids', { businessId: b.id, day, kind: topup ? 'topup' : 'initial', amountCents: cents, target, fallback: target === 'first' ? d.fallback : 'keep', acceptTerms: d.terms === 'on', termsVersion: cfg.termsVersion, idempotencyKey: key });
      location.assign(r.checkoutUrl);
    } catch (e) { if (e.code !== 'offline') key = crypto.randomUUID(); throw e; } // same key after a lost answer: never two checkouts
  },
  field(topup ? 'Add to your bid (whole euros)' : 'Your bid (whole euros)', amount), now, fallback,
  h('p', {}, h('strong', {}, 'Good to know before you pay')),
  h('ul', { class: 'plain' },
    h('li', {}, 'This is for ', h('strong', {}, dayName(day)), '. Bidding closes ', when(me.tomorrow.startsAt), ', in ', countdown(me.tomorrow.startsAt), '.'),
    h('li', {}, 'Other businesses can outbid you until then. You keep a place in the ranking, just a lower one, and being outbid isn’t refunded.'),
    b.ad_status !== 'approved' && h('li', {}, 'We check every new ad first. If we don’t approve yours before bidding closes, you get a full refund.'),
    h('li', {}, 'If your payment comes through after bidding closes, you get all of it back.'),
    h('li', {}, 'We never renew or charge you automatically.')),
  h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'terms', required: true }), h('span', {}, 'I have read and accept the ', h('a', { href: '/terms', target: '_blank' }, 'advertising terms'), '.')),
  btn);
  amount.addEventListener('input', update);
  f.updateNeed = update;
  f.className = 'bidform';
  update();
  return f;
}

function businessPanel(b) {
  const mine = me.bids.filter((x) => x.business_id === b.id);
  const today = mine.find((x) => x.when === 'today' && x.status === 'entered');
  const bid = mine.find((x) => x.when === 'tomorrow' && ['entered', 'awaiting_approval'].includes(x.status));
  const panel = h('section', { class: 'panel', 'aria-label': b.name }, h('h2', {}, b.name), h('p', { class: 'note' }, b.url));
  if (today) panel.append(h('p', { class: 'msg' }, h('strong', {}, `You’re #${today.position} today.`), ` ${today.valid_clicks} ${today.valid_clicks === 1 ? 'click' : 'clicks'} so far, and you’re up until ${when(today.ends_at)}.`));
  if (['rejected', 'suspended'].includes(b.ad_status)) {
    panel.append(h('p', { class: 'msg bad' }, `This advertisement was ${b.ad_status} and cannot bid. ${b.review_note ?? ''}`));
  } else if (bid?.status === 'awaiting_approval') {
    panel.append(h('p', { class: 'msg' }, h('strong', {}, `You’d be #${bid.position} for ${dayName(bid.day)}.`), ` We’ve got your ${eur(bid.held_cents)} and we’re checking your ad. Your place counts once it’s approved.`),
      form({}, async () => { await api(`/api/bids/${bid.id}/cancel`, {}); await load(); }, h('button', { class: 'btn quiet' }, 'Changed your mind? Cancel for a full refund')));
  } else if (bid) {
    panel.append(h('div', { class: 'two' },
      h('div', {}, h('p', { class: 'rank' }, h('b', {}, `#${bid.position}`), h('span', {}, `of ${me.bidders} for ${dayName(bid.day)}`)),
        h('dl', { class: 'facts' },
          h('dt', {}, 'First place'), h('dd', {}, bid.toFirstCents ? `${eur(bid.toFirstCents)} more` : 'It’s yours for now'),
          h('dt', {}, 'Your bid'), h('dd', {}, eur(bid.eligible_cents)), h('dt', {}, 'Opening bid'), h('dd', {}, eur(bid.initial_bid_cents)), h('dt', {}, 'Added since'), h('dd', {}, eur(bid.additional_cents)),
          h('dt', {}, 'Bidding closes in'), h('dd', {}, countdown(bid.starts_at)))),
      h('div', {}, h('h3', {}, 'Raise your bid'), bidForm(b, bid))));
  } else {
    panel.append(h('h3', {}, `Bid for ${dayName(me.tomorrow.day)}`), bidForm(b));
  }
  return panel;
}

const PAY = { held: 'Paid, we’re checking your ad', applied: 'Added to your bid', refund_due: 'Refund on its way', refund_sent: 'Refund on its way', refunded: 'Refunded', refund_failed: 'Refund delayed, we’re on it' };
function render() {
  const addBusiness = h('section', { class: 'panel' }, h('h2', {}, me.businesses.length ? 'Add another business' : 'Add your business'),
    form({ class: 'narrow', id: 'add' }, async (d) => { await api('/api/businesses', d); await load(); },
      field('Business name', h('input', { name: 'name', minLength: 2, maxLength: 80, required: true })),
      field('Website', h('input', { name: 'url', inputmode: 'url', placeholder: 'https://', required: true, value: me.businesses.length ? '' : wanted.url })),
      field('What do you do?', h('textarea', { name: 'description', rows: 3, minLength: 10, maxLength: 200, required: true }), 'People see this on the leaderboard, and it helps us match you to searches. Up to 200 characters.'),
      h('button', { class: 'btn' }, 'Add business')));
  const prefs = h('section', { class: 'panel', id: 'notifications' }, h('h2', {}, 'Notifications'),
    !me.emailVerified && form({}, async (_d, f) => { await api('/api/verify-email/resend', {}); f.replaceChildren(h('p', { class: 'msg' }, 'Sent. Open the link in the email.')); },
      h('p', { class: 'msg' }, `Confirm ${me.email} to get these by email too. For now they only show up here.`), h('button', { class: 'btn quiet' }, 'Send me the link again')),
    form({}, async (_d, f) => { await api('/api/preferences', { bidding: f.bidding.checked, service: f.service.checked }); f.querySelector('output').textContent = 'Saved.'; },
      h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'bidding', checked: me.preferences.bidding }), 'Tell me when I take first place, get outbid, or bidding closes in an hour or ten minutes'),
      h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'service', checked: me.preferences.service }), 'Tell me my final rank, how my day went, and if my ad isn’t approved'),
      h('p', { class: 'note small' }, 'We always send payment and refund confirmations.'),
      h('p', {}, h('button', { class: 'btn' }, 'Save'), ' ', h('output'))),
    h('ol', { class: 'activity' }, me.notifications.map((n) => h('li', {}, h('details', {}, h('summary', {}, n.subject), h('p', { class: 'note' }, n.body)), h('time', { datetime: n.created_at }, when(n.created_at))))));
  const payments = me.payments.length > 0 && h('section', { class: 'panel' }, h('h2', {}, 'Payments'), h('div', { class: 'scroll' }, h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Confirmed'), h('th', {}, 'Day'), h('th', {}, 'For'), h('th', { class: 'num' }, 'Amount'), h('th', {}, 'Status'))),
    h('tbody', {}, me.payments.map((p) => h('tr', {}, h('td', {}, p.confirmed_at ? when(p.confirmed_at) : ''), h('td', {}, dayName(p.day)), h('td', {}, p.kind === 'initial' ? 'Opening bid' : 'Added to bid'), h('td', { class: 'num' }, eur(p.amount_cents)),
      h('td', {}, PAY[p.status], p.status === 'applied' && p.refunded_cents ? `, ${eur(p.refunded_cents)} refunded` : '', p.disputed_cents ? `, ${eur(p.disputed_cents)} disputed` : '')))))));
  main.replaceChildren(title,
    h('p', {}, `Logged in as ${me.email}. `, me.isAdmin && h('a', { href: '/admin' }, 'Review advertisements'), ' ', h('button', { class: 'btn quiet', type: 'button', onclick: async () => { await api('/api/logout', {}); loggedOut(); } }, 'Log out')),
    notice, ...me.businesses.map(businessPanel), addBusiness, ...(payments ? [payments] : []), prefs);
}

const notice = h('div');
async function load(rerender = true) {
  try { me = await api('/api/me'); syncClock(me.serverTime); if (rerender) render(); } catch (e) { if (e.status === 401) loggedOut(); else if (rerender) main.replaceChildren(title, h('p', { class: 'msg bad' }, e.message)); }
}

if (params.get('email')) say(notice, params.get('email') === 'verified' ? 'Your email is confirmed.' : 'That link has expired or was already used. Send a new one under Notifications.', params.get('email') !== 'verified');
if (params.get('checkout') === 'cancelled') say(notice, 'You cancelled, so nothing was charged.', false);
if (params.get('checkout') === 'done') {
  // Returning from checkout proves nothing; only the provider's confirmation does. Wait for it here.
  say(notice, 'Checking your payment. This usually takes a few seconds.', false);
  const seen = me?.payments.length;
  (async () => {
    for (let i = 0; i < 20; i++) {
      await load();
      const p = me?.payments[0];
      if (p && p.confirmed_at && serverNow() - Date.parse(p.confirmed_at) < 120_000 && seen !== me.payments.length) {
        say(notice, `Payment of ${eur(p.amount_cents)} confirmed. ${PAY[p.status]}.`, p.status.startsWith('refund'));
        return;
      }
      await new Promise((r) => setTimeout(r, 1500));
    }
    say(notice, 'Your payment is taking longer than usual. It will show up under Payments, so please don’t pay twice.', false);
  })();
} else await load();

// Follow the auction. Positions refresh when they change, but never while someone is filling in a form.
let state = '';
onLive((s) => {
  live = s;
  const next = JSON.stringify([s.tomorrow.day, s.tomorrow.campaigns.map((c) => [c.id, c.bidCents])]);
  if (state && next !== state && me && !main.querySelector('form:focus-within')) load();
  state = next;
  for (const f of document.querySelectorAll('.bidform')) f.updateNeed();
});
