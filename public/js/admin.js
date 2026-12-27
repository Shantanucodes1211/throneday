import { $, api, config, eur, h, when } from './common.js';

const main = $('main');
const title = main.querySelector('.title');
const { categories } = await config();
const REASON = { amount_mismatch: 'Wrong amount received', duplicate_campaign: 'Paid twice', ad_not_approved: 'Not approved', bidding_closed: 'Paid after closing', not_approved_in_time: 'Not checked in time', left_ranking: 'Left the ranking', suspended: 'Suspended', position_unavailable: 'First place gone', cancelled_by_advertiser: 'Cancelled' };

async function decide(id, decision, cats, note, out) {
  try { await api(`/api/admin/businesses/${id}/review`, { decision, categories: cats, note }); await load(); } catch (e) { out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, e.message)); }
}
function card(b) {
  const out = h('div');
  const f = h('form', { class: 'panel', onsubmit: (e) => { e.preventDefault(); decide(b.id, 'approve', new FormData(f).getAll('cat'), f.note.value, out); } },
    h('h2', {}, b.name),
    h('p', {}, h('a', { href: b.url, target: '_blank', rel: 'noopener noreferrer nofollow' }, b.url)), h('p', {}, b.description),
    h('p', { class: 'note small' }, `${b.held_cents ? `${eur(b.held_cents)} paid and waiting. Approve before midnight to put it in tomorrow’s ranking, or it is refunded.` : 'Not paid yet.'} Submitted ${when(b.created_at)} by ${b.email}.`),
    h('fieldset', {}, h('legend', {}, 'Categories, one to three'), h('p', { class: 'note small' }, b.classified_by && b.classified_by !== 'in progress' ? `Suggested from: ${b.classified_by}.` : 'Suggestions are still being prepared.'),
      h('div', { class: 'cats' }, Object.entries(categories).map(([id, label]) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'cat', value: id, checked: b.suggested_categories.includes(id) }), label)))),
    h('div', { class: 'field' }, h('label', {}, 'Note to the advertiser, if you reject', h('input', { name: 'note', maxLength: 500 }))),
    h('div', { class: 'actions' }, h('button', { class: 'btn' }, 'Approve'), h('button', { class: 'btn quiet', type: 'button', onclick: () => decide(b.id, 'reject', [], f.note.value, out) }, 'Reject')), out);
  return f;
}
async function load() {
  try {
    const d = await api('/api/admin/overview');
    main.replaceChildren(title,
      ...(d.pending.length ? d.pending.map(card) : [h('p', { class: 'panel' }, 'Nothing is waiting for review.')]),
      h('section', { class: 'panel scroll' }, h('h2', {}, 'Refunds in progress'), d.refunds.length ? h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Business', 'Amount', 'Why', 'Status', 'Attempts', 'Last error'].map((t) => h('th', {}, t)))),
        h('tbody', {}, d.refunds.map((r) => h('tr', {}, [r.name, eur(r.amount_cents), REASON[r.refund_reason] ?? '', { refund_due: 'Queued', refund_sent: 'Sent', refund_failed: 'Failed, refund by hand' }[r.status], String(r.refund_attempts), r.refund_error ?? ''].map((t) => h('td', {}, t)))))) : h('p', {}, 'None.')),
      h('section', { class: 'panel scroll' }, h('h2', {}, 'Approved'), d.approved.length ? h('table', { class: 'data' }, h('tbody', {}, d.approved.map((b) => {
        const out = h('div');
        return h('tr', {}, h('td', {}, b.name), h('td', {}, b.url), h('td', {}, b.categories.map((c) => categories[c]).join(', ')), h('td', {}, h('button', { class: 'btn quiet', onclick: () => { if (confirm(`Suspend ${b.name}? It leaves today's ranking at once, without a refund. A bid for tomorrow is refunded.`)) decide(b.id, 'suspend', [], 'Suspended by an administrator.', out); } }, 'Suspend'), out));
      }))) : h('p', {}, 'None yet.')));
  } catch (e) {
    if (e.status === 401) return main.replaceChildren(title, h('p', { class: 'msg' }, h('a', { href: '/advertise' }, 'Log in or create an account'), ' first, then come back to this page.'));
    if (e.status !== 404) return main.replaceChildren(title, h('p', { class: 'msg bad' }, e.message));
    const out = h('div');
    const f = h('form', { class: 'panel narrow', onsubmit: async (ev) => {
      ev.preventDefault();
      try { await api('/api/admin/claim', { code: f.code.value }); await load(); } catch (err) { out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, err.message)); }
    } }, h('h2', {}, 'Set up the administrator'), h('p', {}, 'This account isn’t an administrator. If you just installed the site, enter its setup code. It works once.'),
    h('div', { class: 'field' }, h('label', {}, 'Setup code', h('input', { name: 'code', type: 'password', autocomplete: 'off', required: true }))), h('button', { class: 'btn' }, 'Make me the administrator'), out);
    main.replaceChildren(title, f);
  }
}
await load();
