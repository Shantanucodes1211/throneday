import { createHash, randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Db } from './db.ts';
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

/**
 * Makes this account an administrator. Whoever can read the deployment's settings already controls the site,
 * so the code keeps working: it is also the way back in when an administrator is locked out.
 */
export const codeMatches = (code: string, expected: string | null) => expected !== null && timingSafeEqual(sha(code.trim()), sha(expected));
export async function claimAdmin(db: Db, advertiserId: string, code: string, expected: string | null) {
  const ok = codeMatches(code, expected);
  const done = ok && (await db.query('update advertisers set is_admin = true where id = $1 and password_hash is not null', [advertiserId])).rowCount;
  if (!done) throw new UserError(403, 'setup_refused', 'That code is not right. In Render, open Environment and copy the value of ADMIN_SETUP_CODE with its copy button.');
}

export const SESSION_DAYS = 14;
export const GUEST_DAYS = 365; // a company has no password to come back with
export type User = { id: string; email: string | null; is_admin: boolean; email_verified_at: Date | null; notify_bidding: boolean; notify_service: boolean };

async function startSession(db: Db, advertiserId: string, forDays = SESSION_DAYS) {
  const token = randomBytes(32).toString('base64url');
  await db.query(`insert into sessions (token_hash, advertiser_id, expires_at) values ($1, $2, now() + $3 * interval '1 day')`, [sha(token), advertiserId, forDays]);
  return token;
}

export async function register(db: Db, email: string, password: string) {
  const hash = await hashPassword(password);
  const r = await db.query('insert into advertisers (email, password_hash) values ($1, $2) on conflict do nothing returning id', [email.trim(), hash]);
  if (!r.rowCount) throw new UserError(409, 'email_taken', 'An account with this email already exists. Log in instead.');
  const id = r.rows[0].id as string;
  return { id, token: await startSession(db, id) };
}

/** A company without an account: just an id and a session, made when it first bids. */
export async function createGuest(db: Db) {
  const id = (await db.query('insert into advertisers default values returning id')).rows[0].id as string;
  return { id, token: await startSession(db, id, GUEST_DAYS) };
}

/** Makes a private link key. The five newest work, so a lost link can be replaced. */
export async function createAccessKey(db: Db, advertiserId: string) {
  const key = randomBytes(32).toString('base64url');
  await db.query('insert into access_keys (token_hash, advertiser_id) values ($1, $2)', [sha(key), advertiserId]);
  await db.query('delete from access_keys where advertiser_id = $1 and token_hash not in (select token_hash from access_keys where advertiser_id = $1 order by created_at desc limit 5)', [advertiserId]);
  return key;
}
export async function useAccessKey(db: Db, key: string, current: User | null, replace: boolean) {
  const r = (await db.query('select a.id from access_keys k join advertisers a on a.id = k.advertiser_id where k.token_hash = $1 and a.password_hash is null', [sha(key)])).rows[0];
  if (!r) throw new UserError(404, 'bad_link', 'This private link does not work. It may have been replaced by a newer one.');
  // Someone else's link must not quietly swap the page this browser belongs to.
  if (current && current.id !== r.id && !replace) {
    const inUse = current.email || (await db.query('select 1 from payments where advertiser_id = $1 and confirmed_at is not null limit 1', [current.id])).rowCount;
    if (inUse) throw new UserError(409, 'already_in_use', 'This browser already belongs to another page with bids. Opening the link replaces it.');
  }
  return startSession(db, r.id, GUEST_DAYS);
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
