import { api, dayName, eur, h } from './common.js';

/**
 * The whole purchase: link, amount, pay. The price starts at what first place costs and can go up, or down
 * to the smallest bid for a lower place.
 */
export function claimForm(cfg) {
  let live;
  let day;
  let chosen = null; // null follows the price of first place
  let key = crypto.randomUUID();
  const price = h('output', { id: 'price', 'aria-live': 'polite' }, '…');
  const less = h('button', { class: 'step', id: 'less', type: 'button', 'aria-label': 'Bid 10 euros less', onclick: () => step(-1000) }, '−');
  const more = h('button', { class: 'step', id: 'extra', type: 'button', 'aria-label': 'Bid 10 euros more', onclick: () => step(1000) }, '+');
  const lead = h('span', {}, 'Claim #1 tomorrow for');
  const btn = h('button', { class: 'btn' }, 'Pay');
  const out = h('div');

  const cents = () => chosen ?? live.tomorrow.minimumWinningCents;
  const first = () => cents() >= live.tomorrow.minimumWinningCents;
  /** The rank this total would get; amounts just short of the leader's EUR 10 step are never offered. */
  const rank = () => (first() ? 1 : Math.max(2, 1 + live.tomorrow.campaigns.filter((c) => c.bidCents >= cents()).length));
  function step(by) {
    if (!live) return;
    const win = live.tomorrow.minimumWinningCents;
    let next = Math.max(cfg.openingBidCents, cents() + by);
    if (next < win && next > win - cfg.incrementCents) next = by < 0 ? win - cfg.incrementCents : win;
    chosen = next === win ? null : next;
    show();
  }
  function show() {
    price.textContent = eur(cents());
    lead.textContent = `Claim #${rank()} tomorrow for`;
    less.disabled = cents() <= cfg.openingBidCents;
    btn.textContent = `Pay ${eur(cents())}`;
  }
  const f = h('form', { onsubmit: async (ev) => {
    ev.preventDefault();
    if (!live) return;
    btn.disabled = true;
    out.replaceChildren();
    try {
      const d = new FormData(f);
      const r = await api('/api/start', { url: d.get('url'), day, totalCents: cents(), missed: 'keep', acceptTerms: true, termsVersion: cfg.termsVersion, idempotencyKey: key });
      location.assign(r.checkoutUrl);
    } catch (e) {
      if (e.code !== 'offline') key = crypto.randomUUID(); // same key after a lost answer: never two checkouts
      day = live.tomorrow.day; // if midnight passed, the message says so and the next try is for the new day
      out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, e.message));
      btn.disabled = false;
    }
  } },
  h('div', { class: 'price' }, lead, h('span', { class: 'stepper' }, less, price, more)),
  h('div', { class: 'line' }, h('input', { name: 'url', inputmode: 'url', autocomplete: 'url', required: true, maxLength: 500, 'aria-label': 'Your company’s website', placeholder: 'Your company’s website' }), btn),
  h('p', { class: 'agree small' }, 'By paying you accept the ', h('a', { href: '/terms', target: '_blank' }, 'advertising terms'), '. For businesses only. If someone outbids you, you keep a lower rank.'),
  out);
  return {
    el: f,
    update(s) {
      const newDay = live && live.tomorrow.day !== s.tomorrow.day;
      live = s;
      day ??= s.tomorrow.day;
      if (newDay) {
        day = s.tomorrow.day;
        chosen = null;
        out.replaceChildren(h('p', { class: 'msg' }, `Bidding for ${dayName(s.today.day)} just closed. You’re now bidding for ${dayName(day)}.`));
      }
      // Someone's new bid must not leave a chosen amount in the gap that cannot win.
      if (chosen !== null && chosen < s.tomorrow.minimumWinningCents && chosen > s.tomorrow.minimumWinningCents - cfg.incrementCents) chosen = null;
      show();
    },
  };
}
