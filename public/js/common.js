/** Builds an element. Text always goes in as text, never as HTML. */
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}
export const $ = (id) => document.getElementById(id);

export async function api(path, body) {
  let r;
  try {
    r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  } catch { throw Object.assign(new Error('You seem to be offline. Check your connection and try again.'), { code: 'offline' }); }
  const json = r.status === 204 ? null : await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(json?.message ?? 'That didn’t work. Try again.'), { status: r.status, code: json?.error, details: json });
  return json;
}

export const eur = (cents) => new Intl.NumberFormat('en-IE', { style: 'currency', currency: 'EUR', minimumFractionDigits: cents % 100 ? 2 : 0 }).format(cents / 100);
export const num = (n) => new Intl.NumberFormat('en-IE').format(n);
/** "Tuesday 12 January", from a plain YYYY-MM-DD. */
export const dayName = (day) => new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${day}T12:00:00Z`));
export const city = (timezone) => timezone.split('/').pop().replace('_', ' ');
/** Exact local time, with the timezone spelled out. */
export const when = (iso, seconds = false) => new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', ...(seconds ? { second: '2-digit' } : {}), timeZoneName: 'short' }).format(new Date(iso));

/** "3 minutes ago", measured on the server's clock. */
export function ago(iso) {
  const min = Math.floor((serverNow() - Date.parse(iso)) / 60_000);
  if (!(min >= 1)) return 'just now';
  const f = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  return min < 60 ? f.format(-min, 'minute') : min < 1440 ? f.format(-Math.floor(min / 60), 'hour') : f.format(-Math.floor(min / 1440), 'day');
}

/* Server time. The visitor's clock is never read: performance.now() only measures time since the last sync. */
let base = null;
export function syncClock(iso) { base = { server: Date.parse(iso), mono: performance.now() }; }
export const serverNow = () => (base ? base.server + performance.now() - base.mono : null);

export function remaining(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}h ${String(Math.floor(s / 60) % 60).padStart(2, '0')}m ${String(s % 60).padStart(2, '0')}s`;
}
const timeLeft = (iso, now = serverNow()) => (now == null ? '' : Date.parse(iso) > now ? remaining(Date.parse(iso) - now) : 'closed');
/** Keeps every [data-expires] element on the page counting down. */
function tick() {
  const now = serverNow();
  if (now != null) {
    for (const el of document.querySelectorAll('[data-expires]')) {
      const text = timeLeft(el.dataset.expires, now);
      if (el.textContent !== text) el.textContent = text;
      el.classList.toggle('soon', Date.parse(el.dataset.expires) - now <= 3_600_000);
    }
  }
  setTimeout(tick, 250);
}
export const countdown = (iso) => h('span', { class: 'clock', 'data-expires': iso, role: 'timer', 'aria-label': `Closes ${when(iso, true)}` }, timeLeft(iso));

/** Live leaderboard: server-sent events, or polling if the stream is refused. */
export function onLive(fn) {
  let polling;
  const got = (s) => { syncClock(s.serverTime); fn(s); };
  const poll = async () => { try { got(await api('/api/live')); } catch { /* the next poll tries again */ } };
  const connect = () => {
    const es = new EventSource('/api/live/stream');
    es.addEventListener('leaderboard', (e) => { clearInterval(polling); polling = undefined; got(JSON.parse(e.data)); });
    es.onerror = () => {
      polling ??= setInterval(poll, 5000);
      if (es.readyState === EventSource.CLOSED) setTimeout(connect, 30_000);
    };
  };
  connect();
  document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); }); // timers may have slept
}

$('theme').addEventListener('click', () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'light' : 'dark';
  try { localStorage.setItem('theme', root.dataset.theme); } catch { /* applies to this page only */ }
});
export function showToday(visitors) {
  $('today').replaceChildren(`${num(visitors)} ${visitors === 1 ? 'visitor' : 'visitors'} today, `, h('a', { href: '/#stats' }, 'see stats'));
}

let cfg;
export const config = () => (cfg ??= api('/api/config'));
tick();
config().then((c) => { $('testmode').hidden = c.mode === 'stripe_live';
  if (c.mode === 'stripe_test') $('testmode').textContent = 'Test mode. Nobody gets charged. Pay with the test card 4242 4242 4242 4242, any future date and any CVC, never a real card.'; }).catch(() => {});
api('/api/pageview', {}).then(() => api('/api/stats')).then((s) => showToday(s.visitors.today)).catch(() => {});
