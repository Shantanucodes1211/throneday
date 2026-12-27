import { $, api, eur, h, num, when } from './common.js';
let next = '';
async function more() {
  const d = await api(`/api/archive${next ? `?before=${encodeURIComponent(next)}` : ''}`);
  $('rows').append(...d.campaigns.map((c) => h('tr', {},
    h('td', {}, c.name, c.status === 'withdrawn' ? ' (left early)' : ''), h('td', {}, `${when(c.activatedAt)} to ${when(c.expiresAt)}`),
    h('td', { class: 'num' }, eur(c.initialCents)), h('td', { class: 'num' }, eur(c.additionalCents)), h('td', { class: 'num' }, eur(c.finalBidCents)), h('td', { class: 'num' }, String(c.bestPosition ?? '')), h('td', { class: 'num' }, num(c.validClicks)))));
  next = d.next;
  $('more').hidden = !next;
  $('none').hidden = $('rows').children.length > 0;
}
$('more').addEventListener('click', more);
more();
