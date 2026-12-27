import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]] as const) blocked.addSubnet(a, p, 'ipv4');
/** Only global unicast (2000::/3), minus ranges that embed or tunnel IPv4. Everything else is refused. */
const v6Global = new net.BlockList();
v6Global.addSubnet('2000::', 3, 'ipv6');
for (const [a, p] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) blocked.addSubnet(a, p, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return !blocked.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return v6Global.check(ip, 'ipv6') && !blocked.check(ip, 'ipv6');
  return false;
}

/** Normalises an advertiser's website address, or throws a message they can act on. */
export function parseWebsite(input: string): string {
  const text = input.trim();
  let u: URL;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(text) && !/^[^/]+:\d+/.test(text) ? text : `https://${text}`); } catch { throw new Error('Enter a website address such as https://example.com.'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('The website address must start with http:// or https://.');
  if (u.username || u.password) throw new Error('Remove the username or password from the website address.');
  if (u.port) throw new Error('Remove the port number from the website address.');
  if (net.isIP(u.hostname.replace(/^\[|\]$/g, '')) || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(u.hostname) || /\.(local|internal|localhost|test|invalid|example)$/i.test(u.hostname)) {
    throw new Error('Use a public domain name, such as https://example.com.');
  }
  if (u.href.length > 500) throw new Error('The website address is too long.');
  u.hash = '';
  return u.href;
}

/**
 * Fetches a page an outsider chose. Resolves once, checks every address, and connects to the checked
 * address, so DNS cannot answer differently the second time. Redirects are checked the same way.
 */
export async function fetchSite(url: string, resolve = lookup, hops = 3): Promise<Site> {
  const u = new URL(parseWebsite(url));
  const addrs = await resolve(u.hostname, { all: true });
  if (!addrs.length || !addrs.every((a) => isPublicAddress(a.address))) throw new Error('website resolves to a non-public address');
  const pinned = addrs[0]!;
  const mod = u.protocol === 'https:' ? https : http;
  const res = await new Promise<http.IncomingMessage>((ok, fail) => {
    const req = mod.get(u, {
      signal: AbortSignal.timeout(8000),
      headers: { 'user-agent': 'ThronedaySiteReview/1.0', accept: 'text/html' },
      lookup: (_h: string, o: any, cb: any) => (o.all ? cb(null, [pinned]) : cb(null, pinned.address, pinned.family)),
    } as https.RequestOptions, ok);
    req.on('error', fail);
  });
  if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
    res.destroy();
    if (hops <= 0) throw new Error('too many redirects');
    return fetchSite(new URL(res.headers.location, u).href, resolve, hops - 1);
  }
  if (res.statusCode !== 200 || !/text\/html|application\/xhtml/.test(res.headers['content-type'] ?? '')) {
    res.destroy();
    throw new Error(`website answered ${res.statusCode} ${res.headers['content-type'] ?? ''}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res) {
    chunks.push(chunk);
    if ((size += chunk.length) > 512_000) break;
  }
  return readSite(Buffer.concat(chunks).toString('utf8'));
}

export type Site = { text: string; name: string | null; description: string | null };

const plain = (s: string | undefined, max: number) => {
  const t = (s ?? '').replace(/<[^>]*>/g, ' ').replace(/&(?:amp|#38);/g, '&').replace(/&(?:quot|#34);/g, '"').replace(/&(?:apos|#0?39|#x27|rsquo);/gi, "'").replace(/&nbsp;/g, ' ')
    .replace(/[\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1).replace(/\s+\S*$/, '')}…` : t;
};
/** What a page says about itself: its name, its description, and its text. An administrator checks all of it. */
export function readSite(html: string): Site {
  const meta = new Map<string, string>();
  for (const [tag] of html.matchAll(/<meta\b[^>]*>/gi)) {
    const key = /(?:name|property)\s*=\s*["']?([\w:]+)/i.exec(tag)?.[1]?.toLowerCase();
    const value = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (key && value && !meta.has(key)) meta.set(key, value[1] ?? value[2] ?? '');
  }
  const name = plain(meta.get('og:site_name') || meta.get('og:title') || /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1], 80);
  const description = plain(meta.get('description') || meta.get('og:description'), 200);
  return { text: htmlToText(html), name: name.length >= 2 ? name : null, description: description.length >= 10 ? description : null };
}

export function htmlToText(html: string): string {
  const metas = [...html.matchAll(/<meta\b[^>]*>/gi)].map((m) => m[0])
    .filter((m) => /(name|property)\s*=\s*["']?(description|og:title|og:description)\b/i.test(m))
    .map((m) => /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m)).map((m) => m?.[1] ?? m?.[2] ?? '');
  const body = html.replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1\s*>/gi, ' ').replace(/<[^>]+>/g, ' ');
  return [...metas, body].join(' ').replace(/&(nbsp|amp|quot|#39|lt|gt);/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 8000);
}
