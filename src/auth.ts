import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Db } from './db.ts';
import { tx } from './db.ts';
import { UserError } from './errors.ts';

const PARAMS: ScryptOptions = { N: 2 ** 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const derive = (pw: string, salt: Buffer) =>
  new Promise<Buffer>((ok, fail) => scrypt(pw.normalize('NFKC'), salt, 32, PARAMS, (e, k) => (e ? fail(e) : ok(k))));
const sha = (t: string) => createHash('sha256').update(t).digest();

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('base64')}$${(await derive(pw, salt)).toString('base64')}`;
}
async function verifyPassword(pw: string, stored: string) {
  const [, salt, key] = stored.split('$');
  return timingSafeEqual(await derive(pw, Buffer.from(salt!, 'base64')), Buffer.from(key!, 'base64'));
}
const decoy = hashPassword(randomBytes(16).toString('hex')); // an unknown email costs the same time as a wrong password

/** Makes this user the first administrator. Works only with the deployment's own code, and only until there is one. */
export async function claimAdmin(db: Db, advertiserId: string, code: string, expected: string | null) {
  const ok = expected !== null && timingSafeEqual(sha(code), sha(expected));
  const done = ok && (await tx(db, async (c) => {
    await c.query('select pg_advisory_xact_lock(727002)');
    return (await c.query('update advertisers set is_admin = true where id = $1 and not exists (select 1 from advertisers where is_admin)', [advertiserId])).rowCount;
  }));
  if (!done) throw new UserError(403, 'setup_refused', 'That code is not right, or this site already has an administrator.');
}

export const SESSION_DAYS = 14;
export type User = { id: string; email: string; is_admin: boolean; email_verified_at: Date | null; notify_bidding: boolean; notify_service: boolean };

async function startSession(db: Db, advertiserId: string) {
  const token = randomBytes(32).toString('base64url');
  await db.query(`insert into sessions (token_hash, advertiser_id, expires_at) values ($1, $2, now() + $3 * interval '1 day')`, [sha(token), advertiserId, SESSION_DAYS]);
  return token;
}

export async function register(db: Db, email: string, password: string) {
  const hash = await hashPassword(password);
  const r = await db.query('insert into advertisers (email, password_hash) values ($1, $2) on conflict do nothing returning id', [email.trim(), hash]);
  if (!r.rowCount) throw new UserError(409, 'email_taken', 'An account with this email already exists. Log in instead.');
  const id = r.rows[0].id as string;
  return { id, token: await startSession(db, id) };
}

export async function login(db: Db, email: string, password: string) {
  const u = (await db.query('select id, password_hash from advertisers where lower(email) = lower($1)', [email.trim()])).rows[0];
  const ok = await verifyPassword(password, u?.password_hash ?? (await decoy));
  if (!u || !ok) throw new UserError(401, 'bad_credentials', 'The email or password is not right.');
  return startSession(db, u.id);
}

export async function sessionUser(db: Db, token: string | undefined): Promise<User | null> {
  if (!token) return null;
  return (await db.query(
    `select a.id, a.email, a.is_admin, a.email_verified_at, a.notify_bidding, a.notify_service
       from sessions s join advertisers a on a.id = s.advertiser_id where s.token_hash = $1 and s.expires_at > now()`, [sha(token)])).rows[0] ?? null;
}
export const logout = (db: Db, token: string) => db.query('delete from sessions where token_hash = $1', [sha(token)]);

export async function createEmailToken(db: Db, advertiserId: string) {
  const token = randomBytes(32).toString('base64url');
  await db.query(`insert into email_tokens (token_hash, advertiser_id, expires_at) values ($1, $2, now() + interval '24 hours')`, [sha(token), advertiserId]);
  return token;
}
export async function verifyEmail(db: Db, token: string) {
  const r = await db.query(
    `with t as (delete from email_tokens where token_hash = $1 and expires_at > now() returning advertiser_id)
     update advertisers a set email_verified_at = coalesce(email_verified_at, now()) from t where a.id = t.advertiser_id returning a.id`, [sha(token)]);
  return Boolean(r.rowCount);
}
