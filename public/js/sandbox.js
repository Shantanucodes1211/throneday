import { $, api, eur, h } from './common.js';
const main = $('main');
const session = new URLSearchParams(location.search).get('session') ?? '';
const url = `/api/sandbox/checkout?session=${encodeURIComponent(session)}`;
const out = h('div');
const act = (action) => async (ev) => {
  ev.target.disabled = true;
  try { await api(url, { action }); location.assign(`/advertise?checkout=${action === 'pay' ? 'done' : 'cancelled'}`); } catch (e) { out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, e.message)); }
};
try {
  const p = await api(url);
  main.append(h('div', { class: 'panel narrow' }, h('h2', {}, eur(p.amount_cents)), h('p', {}, p.kind === 'initial' ? 'Opening bid for a 24-hour campaign' : 'Additional bid. It does not extend the campaign.'),
    p.open ? h('div', { class: 'actions' }, h('button', { class: 'btn', onclick: act('pay') }, `Pay ${eur(p.amount_cents)} (simulated)`), h('button', { class: 'btn quiet', onclick: act('cancel') }, 'Cancel')) : h('p', { class: 'msg' }, 'This checkout is closed. '), out, h('p', {}, h('a', { href: '/advertise' }, 'Back to your advertising'))));
} catch (e) { main.append(h('p', { class: 'msg bad' }, e.message)); }
