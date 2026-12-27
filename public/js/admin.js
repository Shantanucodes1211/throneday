import { $, api, config, dayName, eur, h, when } from './common.js';

const main = $('main');
const title = main.querySelector('.title');
const { categories } = await config();
const REASON = { amount_mismatch: 'Wrong amount received', duplicate_campaign: 'Paid twice', ad_not_approved: 'Not approved', bidding_closed: 'Paid after closing', not_approved_in_time: 'Not checked in time', left_ranking: 'Left the ranking', suspended: 'Suspended', position_unavailable: 'First place gone', cancelled_by_advertiser: 'Cancelled' };

async function decide(id, decision, cats, note, out, text = {}) {
  try { await api(`/api/admin/businesses/${id}/review`, { decision, categories: cats, note, ...text }); await load(); } catch (e) { out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, e.message)); }
}
function card(b) {
  const out = h('div');
  const f = h('form', { class: 'panel', onsubmit: (e) => { e.preventDefault(); decide(b.id, 'approve', new FormData(f).getAll('cat'), f.note.value, out, { name: f.elements.name.value, description: f.elements.description.value }); } },
    h('h2', {}, b.name),
    h('p', {}, h('a', { href: b.url, target: '_blank', rel: 'noopener noreferrer nofollow' }, b.url)),
    h('div', { class: 'field' }, h('label', {}, 'Name people will see', h('input', { name: 'name', minLength: 2, maxLength: 80, required: true, value: b.name }))),
    h('div', { class: 'field' }, h('label', {}, 'Description people will see', h('textarea', { name: 'description', rows: 2, minLength: 10, maxLength: 200, required: true }, b.description))),
    h('p', { class: 'note small' }, `${b.held_cents ? `${eur(b.held_cents)} paid and waiting. Approve before midnight to put it in tomorrow’s ranking, or it is refunded.` : 'Not paid yet.'} Submitted ${when(b.created_at)}.`),
    h('fieldset', {}, h('legend', {}, 'Categories, one to three'), h('p', { class: 'note small' }, b.classified_by && b.classified_by !== 'in progress' ? `Suggested from: ${b.classified_by}.` : 'Suggestions are still being prepared.'),
      h('div', { class: 'cats' }, Object.entries(categories).map(([id, label]) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'cat', value: id, checked: b.suggested_categories.includes(id) }), label)))),
    h('div', { class: 'field' }, h('label', {}, 'Note to the advertiser, if you reject', h('input', { name: 'note', maxLength: 500 }))),
    h('div', { class: 'actions' }, h('button', { class: 'btn' }, 'Approve'), h('button', { class: 'btn quiet', type: 'button', onclick: () => decide(b.id, 'reject', [], f.note.value, out) }, 'Reject')), out);
  return f;
}
/** Only administrators have a password. */
function signIn() {
  const out = h('div');
  const send = (path) => async () => {
    if (!f.reportValidity()) return;
    try { await api(path, { email: f.email.value, password: f.password.value, ...(path.endsWith('register') && f.code.value ? { code: f.code.value } : {}) }); await load(); } catch (e) { out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, e.message)); }
  };
  const f = h('form', { class: 'panel narrow', onsubmit: (ev) => { ev.preventDefault(); send('/api/login')(); } }, h('h2', {}, 'Administrator login'),
    h('div', { class: 'field' }, h('label', {}, 'Email', h('input', { name: 'email', type: 'email', autocomplete: 'email', required: true }))),
    h('div', { class: 'field' }, h('label', {}, 'Password', h('input', { name: 'password', type: 'password', autocomplete: 'current-password', minLength: 10, required: true })), h('p', { class: 'note small' }, 'At least 10 characters.')),
    h('details', { class: 'edit' }, h('summary', {}, 'First time here?'), h('div', { class: 'field' }, h('label', {}, 'Setup code', h('input', { name: 'code', type: 'password', autocomplete: 'off' })), h('p', { class: 'note small' }, 'In Render, open Environment and copy the value of ADMIN_SETUP_CODE.')),
      h('button', { class: 'btn quiet', type: 'button', onclick: send('/api/register') }, 'Create the administrator login')),
    h('div', { class: 'actions' }, h('button', { class: 'btn' }, 'Log in')), out);
  return f;
}
const STATUS = { held: 'Waiting for approval', applied: 'In the ranking', refund_due: 'Being returned', refund_sent: 'Being returned', refunded: 'Returned', refund_failed: 'Return failed, do it in Stripe' };
/** One published company: correct its text, or take it down. */
function company(b) {
  const out = h('div');
  const f = h('form', { class: 'narrow', onsubmit: async (ev) => {
    ev.preventDefault();
    try { await api(`/api/admin/businesses/${b.id}/text`, { name: f.elements.name.value, description: f.elements.description.value, categories: new FormData(f).getAll('cat') }); await load(); } catch (e) { out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, e.message)); }
  } },
  h('div', { class: 'field' }, h('label', {}, 'Name', h('input', { name: 'name', minLength: 2, maxLength: 80, required: true, value: b.name }))),
  h('div', { class: 'field' }, h('label', {}, 'Description', h('textarea', { name: 'description', rows: 2, minLength: 10, maxLength: 200, required: true }, b.description))),
  h('fieldset', {}, h('legend', {}, 'Categories, one to three'), h('div', { class: 'cats' }, Object.entries(categories).map(([id, label]) => h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'cat', value: id, checked: b.categories.includes(id) }), label)))),
  h('div', { class: 'actions' }, h('button', { class: 'btn' }, 'Save'),
    h('button', { class: 'btn quiet', type: 'button', onclick: () => { if (confirm(`Remove ${b.name} and block its website? It leaves today's ranking at once, without a refund. A bid for tomorrow is refunded.`)) decide(b.id, 'suspend', [], 'Removed by an administrator.', out); } }, 'Remove from site')), out);
  return h('details', { class: 'edit' }, h('summary', {}, `${b.name}, ${b.url}`), f);
}
async function load() {
  try {
    const d = await api('/api/admin/overview');
    main.replaceChildren(title,
      ...d.pending.map(card),
      h('section', { class: 'panel scroll' }, h('h2', {}, 'Payments'), d.payments.length ? h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Paid', 'Company', 'For', 'Amount', 'Status'].map((t) => h('th', {}, t)))),
        h('tbody', {}, d.payments.map((p) => h('tr', {}, h('td', {}, when(p.confirmed_at)), h('td', {}, p.name, h('br'), h('span', { class: 'note small' }, p.url)), h('td', {}, dayName(p.day)), h('td', {}, eur(p.amount_cents)),
          h('td', {}, STATUS[p.status], p.status === 'applied' && p.refunded_cents ? `, ${eur(p.refunded_cents)} refunded` : '', p.disputed_cents ? `, ${eur(p.disputed_cents)} disputed` : '', p.invoice && h('span', {}, ' ', h('a', { href: `/api/payments/${p.id}/invoice`, target: '_blank', rel: 'noopener' }, 'Invoice'))))))) : h('p', {}, 'No payments yet. They show up here by themselves.')),
      h('section', { class: 'panel scroll' }, h('h2', {}, 'Refunds in progress'), d.refunds.length ? h('table', { class: 'data' }, h('thead', {}, h('tr', {}, ['Business', 'Amount', 'Why', 'Status', 'Attempts', 'Last error'].map((t) => h('th', {}, t)))),
        h('tbody', {}, d.refunds.map((r) => h('tr', {}, [r.name, eur(r.amount_cents), REASON[r.refund_reason] ?? '', { refund_due: 'Queued', refund_sent: 'Sent', refund_failed: 'Failed, refund by hand' }[r.status], String(r.refund_attempts), r.refund_error ?? ''].map((t) => h('td', {}, t)))))) : h('p', {}, 'None.')),
      h('section', { class: 'panel' }, h('h2', {}, 'Companies'), ...(d.approved.length ? d.approved.map(company) : [h('p', {}, 'None yet.')])));
  } catch (e) {
    if (e.status === 401) return main.replaceChildren(title, signIn());
    if (e.status !== 404) return main.replaceChildren(title, h('p', { class: 'msg bad' }, e.message));
    const out = h('div');
    const f = h('form', { class: 'panel narrow', onsubmit: async (ev) => {
      ev.preventDefault();
      try { await api('/api/admin/claim', { code: f.code.value }); await load(); } catch (err) { out.replaceChildren(h('p', { class: 'msg bad', role: 'alert' }, err.message)); }
    } }, h('h2', {}, 'Set up the administrator'), h('p', {}, 'This login isn’t an administrator yet. In Render, open Environment, copy the value of ADMIN_SETUP_CODE, and paste it here.'),
    h('div', { class: 'field' }, h('label', {}, 'Setup code', h('input', { name: 'code', type: 'password', autocomplete: 'off', required: true }))), h('button', { class: 'btn' }, 'Make me the administrator'),
    h('p', {}, h('button', { class: 'btn quiet', type: 'button', onclick: async () => { await api('/api/logout', {}); await load(); } }, 'Use another login')), out);
    main.replaceChildren(title, f);
  }
}
await load();
