import { $, api, dayName, eur, h, num } from './common.js';
let next = '';
async function more() {
  const d = await api(`/api/archive${next ? `?before=${next}` : ''}`);
  $('days').append(...d.days.map((day) => h('section', { class: 'panel scroll' }, h('h2', {}, dayName(day.day)), h('table', { class: 'data' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Rank'), h('th', {}, 'Business'), h('th', { class: 'num' }, 'Opening bid'), h('th', { class: 'num' }, 'Added'), h('th', { class: 'num' }, 'Final bid'), h('th', { class: 'num' }, 'Clicks'))),
    h('tbody', {}, day.campaigns.map((c) => h('tr', {}, h('td', {}, `#${c.position}`), h('td', {}, c.name), h('td', { class: 'num' }, eur(c.initialCents)), h('td', { class: 'num' }, eur(c.additionalCents)), h('td', { class: 'num' }, eur(c.finalBidCents)), h('td', { class: 'num' }, num(c.validClicks)))))))));
  next = d.next;
  $('more').hidden = !next;
  $('none').hidden = $('days').children.length > 0;
}
$('more').addEventListener('click', more);
more();
