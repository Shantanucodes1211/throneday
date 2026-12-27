import { $, ago, api, config, countdown, drain, eur, h, num, onLive, showToday, when } from './common.js';

let live;
const labels = (await config().catch(() => ({ categories: {} }))).categories;
$('ended').hidden = !new URLSearchParams(location.search).has('ended');

const go = (id, from) => ({ href: `/go/${id}?from=${from}`, rel: 'sponsored noopener', target: '_blank' });

const hue = (name) => [...name].reduce((n, c) => (n * 31 + c.codePointAt(0)) % 360, 7);

function row(c, s) {
  const li = h('li', { class: `lot r${c.position}` },
    c.position === 1 && h('a', { class: 'take', href: `/advertise?euros=${s.minimumWinningCents / 100}` }, `Claim this rank for ${eur(s.minimumWinningCents)}`),
    h('span', { class: 'pos', 'aria-label': `Position ${c.position}` }, `#${c.position}`),
    h('span', { class: 'tile', 'aria-hidden': 'true' }, [...c.name][0].toUpperCase()),
    h('div', { class: 'info' }, h('div', { class: 'name' }, h('a', go(c.id, 'leaderboard'), c.name)), h('p', { class: 'about', title: c.description }, c.description),
      h('p', { class: 'meta' }, h('b', {}, labels[c.categories[0]] ?? ''), h('span', {}, c.host), h('span', {}, `${num(c.validClicks)} ${c.validClicks === 1 ? 'click' : 'clicks'}`), h('span', {}, c.toFirstCents ? `${eur(c.toFirstCents)} more takes first` : 'Leading'))),
    h('div', { class: 'side time' }, h('div', { class: 'amount' }, eur(c.bidCents)), countdown(c.expiresAt), h('small', {}, `Ends ${when(c.expiresAt, true)}`)),
    h('span', { class: 'drain' }));
  li.querySelector('.tile').style.setProperty('--hue', hue(c.name));
  drain(li, c.expiresAt);
  return li;
}

let category = null;
function board() {
  const rows = live.campaigns.filter((c) => !category || c.categories.includes(category));
  $('board').replaceChildren(...(rows.length ? rows.map((c) => row(c, live))
    : [h('li', { class: 'empty' }, live.campaigns.length
      ? [h('h3', {}, `Nobody in ${labels[category]} is bidding right now`), h('p', {}, h('a', { href: '/advertise' }, 'Be the first one in'))]
      : [h('h3', {}, 'Nobody is bidding right now'), h('p', {}, `${eur(live.minimumWinningCents)} gets you first place.`)])]));
}
const pill = (id, label) => h('button', { type: 'button', 'aria-pressed': String(category === id), onclick: () => { category = id; pills(); if (live) board(); } }, label);
const pills = () => {
  const at = $('pills').scrollLeft;
  $('pills').replaceChildren(pill(null, 'All'), ...Object.entries(labels).map(([id, l]) => pill(id, l)));
  $('pills').scrollLeft = at;
};
pills();

/* The claim price starts at the winning bid and never drops below it. */
let extra = 0;
function price() {
  if (!live) return;
  const cents = live.minimumWinningCents + extra;
  $('price').textContent = eur(cents);
  $('less').disabled = extra === 0;
  $('claim').euros.value = String(cents / 100);
}
$('less').addEventListener('click', () => { extra = Math.max(0, extra - 1000); price(); });
$('extra').addEventListener('click', () => { extra += 1000; price(); });

let shown = '';
let refreshing;
onLive((s) => {
  const { serverTime, ...state } = s;
  const key = JSON.stringify(state);
  if (key === shown) return;
  shown = key;
  live = s;
  price();
  $('next').replaceChildren(s.campaigns.length ? 'Next winning bid: ' : 'Opening bid: ', h('strong', {}, eur(s.minimumWinningCents)));
  board();
  clearTimeout(refreshing);
  refreshing = setTimeout(figures, 300);
});

const table = (caption, rows) => h('table', {}, h('caption', {}, caption), h('tbody', {}, rows.map(([k, v]) => h('tr', {}, h('th', { scope: 'row' }, k), h('td', {}, v)))));
const said = {
  activated: (e) => `came in with ${eur(e.bidCents)}`, contribution: (e) => `added ${eur(e.amountCents)} and is now at ${eur(e.bidCents)}`,
  became_first: (e) => `took first place with ${eur(e.bidCents)}`, outbid: () => 'got outbid', expired: (e) => `finished on ${eur(e.bidCents)}`,
  adjusted: (e) => `is at ${eur(e.bidCents)} after a payment change`, withdrawn: () => 'left the auction',
};
async function figures() {
  try {
    const [s, a] = await Promise.all([api('/api/stats'), api('/api/activity')]);
    $('figures').replaceChildren(
      table('Bidding now', [['Businesses bidding', num(live?.activeAdvertisers ?? 0)], ['Highest bid', live?.highestBidCents ? eur(live.highestBidCents) : 'None'], ['Next winning bid', live ? eur(live.minimumWinningCents) : '']]),
      table('People who visited', [['Today', num(s.visitors.today)], ['Yesterday', num(s.visitors.yesterday)], ['Last 7 days', num(s.visitors.last7Days)], ['Last 30 days', num(s.visitors.last30Days)]]),
      table(s.mode === 'stripe_live' ? 'Since launch' : 'Since launch (test money)', [['Paid by advertisers', eur(s.lifetime.confirmedCents)], ['Refunded or charged back', eur(s.lifetime.reversedCents)], ['Clicks sent to advertisers', num(s.lifetime.validClicks)]]));
    showToday(s.visitors.today);
    $('figures-note').textContent = `We count each person once a day and don't use cookies. Someone who comes back tomorrow counts again in the longer totals. Our day starts at midnight in ${s.timezone.split('/').pop().replace('_', ' ')}.${s.visitors.measuredSince ? ` Counting since ${new Date(`${s.visitors.measuredSince}T12:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}.` : ''}`;
    $('activity').replaceChildren(...(a.events.length ? a.events.slice(0, 7).map((e) => h('li', {}, h('span', {}, h('strong', {}, e.name), ' ', said[e.type](e)), h('time', { datetime: e.at, title: when(e.at, true) }, ago(e.at))))
      : [h('li', {}, 'No bids yet. Yours could be the first.')]));
  } catch { $('figures-note').textContent = 'The numbers didn’t load. We’ll try again in a minute.'; }
}
setInterval(figures, 60_000);

$('search').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const q = new FormData(ev.target).get('q').trim();
  if (!q) return;
  const out = $('results');
  try {
    const r = await api(`/api/search?q=${encodeURIComponent(q)}`);
    out.replaceChildren(r.results.length
      ? h('ol', { class: 'results' }, r.results.map((b) => h('li', { class: 'result' },
        h('div', {}, h('span', { class: 'tag' }, 'Sponsored'), h('a', go(b.id, 'search'), h('strong', {}, b.name)), h('small', {}, b.description), h('small', {}, b.categories.map((c) => labels[c] ?? c).join(', '))),
        h('small', {}, `Bid: ${eur(b.bidCents)}`))))
      : h('p', { class: 'msg' }, `Nobody advertising right now fits “${q}”, so we're leaving this empty.`));
  } catch (e) { out.replaceChildren(h('p', { class: 'msg bad' }, e.message)); }
});
