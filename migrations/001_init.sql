-- Throneday schema. Money is integer euro cents. Every timestamp is timestamptz (stored as UTC).

create table advertisers (
  id uuid primary key default gen_random_uuid(),
  email text not null check (length(email) between 3 and 254),
  password_hash text not null,
  is_admin boolean not null default false,
  email_verified_at timestamptz,
  notify_bidding boolean not null default true,
  notify_service boolean not null default true,
  created_at timestamptz not null default clock_timestamp()
);
create unique index advertisers_email_key on advertisers (lower(email));

create table sessions (
  token_hash bytea primary key,
  advertiser_id uuid not null references advertisers on delete cascade,
  expires_at timestamptz not null
);
create index sessions_advertiser_idx on sessions (advertiser_id);

create table email_tokens (
  token_hash bytea primary key,
  advertiser_id uuid not null references advertisers on delete cascade,
  expires_at timestamptz not null
);
create index email_tokens_advertiser_idx on email_tokens (advertiser_id);

create table businesses (
  id uuid primary key default gen_random_uuid(),
  advertiser_id uuid not null references advertisers,
  name text not null check (length(name) between 2 and 80),
  url text not null check (url ~ '^https?://'),
  description text not null check (length(description) between 10 and 200),
  ad_status text not null default 'pending' check (ad_status in ('pending','approved','rejected','suspended')),
  suggested_categories text[] not null default '{}',
  categories text[] not null default '{}',
  classified_by text,
  classified_at timestamptz,
  review_note text,
  reviewed_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  check (ad_status <> 'approved' or cardinality(categories) > 0)
);
create index businesses_advertiser_idx on businesses (advertiser_id);
create index businesses_pending_idx on businesses (created_at) where ad_status = 'pending';

create table campaigns (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references businesses,
  status text not null default 'pending_payment'
    check (status in ('pending_payment','awaiting_approval','active','expired','withdrawn','cancelled')),
  end_reason text,
  activated_at timestamptz,
  expires_at timestamptz,
  initial_bid_cents bigint not null default 0 check (initial_bid_cents >= 0),
  additional_cents bigint not null default 0 check (additional_cents >= 0),
  eligible_cents bigint not null default 0 check (eligible_cents >= 0),
  eligible_reached_at timestamptz,
  best_position integer,
  created_at timestamptz not null default clock_timestamp(),
  check (eligible_cents <= initial_bid_cents + additional_cents),
  check ((activated_at is null) = (expires_at is null)),
  -- "24 hours", never "1 day": a day is 23 or 25 hours long across a DST change.
  constraint exactly_24_hours check (expires_at = activated_at + interval '24 hours'),
  check (status not in ('active','expired') or activated_at is not null),
  check (status <> 'active' or eligible_cents > 0)
);
create unique index one_live_campaign_per_business on campaigns (business_id) where status in ('awaiting_approval','active');
create index campaigns_business_idx on campaigns (business_id, created_at desc);
create index campaigns_active_idx on campaigns (expires_at) where status = 'active';
create index campaigns_archive_idx on campaigns (expires_at desc, id) where activated_at is not null;

create table payments (
  id uuid primary key default gen_random_uuid(),
  advertiser_id uuid not null references advertisers,
  campaign_id uuid not null references campaigns,
  kind text not null check (kind in ('initial','topup')),
  amount_cents bigint not null check (amount_cents > 0 and amount_cents % 100 = 0),
  currency text not null default 'eur' check (currency = 'eur'),
  -- created: checkout open, abandoned: checkout expired or failed, held: paid, ad not approved yet,
  -- applied: counts (or counted) toward the campaign, refund_*: paid but not deliverable
  status text not null default 'created'
    check (status in ('created','abandoned','held','applied','refund_due','refund_sent','refunded','refund_failed')),
  target text not null check (target in ('first','any')),
  fallback text not null check (fallback in ('keep','refund')),
  terms_version text not null,
  provider text not null,
  idempotency_key text not null check (length(idempotency_key) between 8 and 100),
  request_hash text not null,
  checkout_session_id text unique,
  checkout_url text,
  payment_intent text unique,
  refund_id text,
  refund_reason text,
  refund_attempts integer not null default 0,
  refund_next_attempt_at timestamptz,
  refund_error text,
  refunded_cents bigint not null default 0,
  disputed_cents bigint not null default 0,
  confirmed_at timestamptz,
  created_at timestamptz not null default clock_timestamp(),
  check (refunded_cents between 0 and amount_cents),
  check (disputed_cents between 0 and amount_cents),
  unique (advertiser_id, idempotency_key)
);
create index payments_campaign_idx on payments (campaign_id);
create index payments_open_idx on payments (campaign_id) where status = 'created';
create index payments_refund_idx on payments (refund_next_attempt_at) where status = 'refund_due';

-- Exactly one row. Locking it serialises every auction change; it is also why there can only be one leader.
create table auction_state (
  only_row boolean primary key default true check (only_row),
  leader_campaign_id uuid references campaigns
);
insert into auction_state default values;

create table webhook_events (
  event_id text primary key,
  provider text not null,
  type text not null,
  outcome text,
  received_at timestamptz not null default clock_timestamp()
);

-- Append-only public history of what happened in the auction.
create table auction_events (
  id bigint generated always as identity primary key,
  type text not null check (type in ('activated','contribution','became_first','outbid','expired','adjusted','withdrawn')),
  campaign_id uuid not null references campaigns,
  amount_cents bigint,
  eligible_cents bigint not null,
  occurred_at timestamptz not null
);
create index auction_events_recent_idx on auction_events (occurred_at desc, id desc);
create index auction_events_campaign_idx on auction_events (campaign_id);

create function forbid_change() returns trigger language plpgsql as $$
begin raise exception '% is append-only', tg_table_name; end $$;
create trigger auction_events_append_only before update or delete on auction_events
  for each row execute function forbid_change();

create table notifications (
  id bigint generated always as identity primary key,
  advertiser_id uuid not null references advertisers on delete cascade,
  type text not null,
  dedupe_key text not null,
  subject text not null,
  body text not null,
  created_at timestamptz not null,
  email_status text not null default 'queued' check (email_status in ('queued','sent','skipped','failed')),
  email_attempts integer not null default 0,
  email_next_attempt_at timestamptz not null default clock_timestamp(),
  unique (advertiser_id, dedupe_key)
);
create index notifications_inbox_idx on notifications (advertiser_id, id desc);
create index notifications_queue_idx on notifications (email_next_attempt_at) where email_status = 'queued';

-- Traffic. No cookies and no stored IP addresses: visitors are hashed with a salt that is replaced daily and then deleted.
create table traffic_salts (day date primary key, salt bytea not null);
create table daily_visitors (day date not null, visitor bytea not null, primary key (day, visitor));
create table daily_traffic (
  day date primary key,
  visitors bigint not null default 0,
  pageviews bigint not null default 0
);

create table clicks (
  id bigint generated always as identity primary key,
  campaign_id uuid not null references campaigns,
  placement text not null check (placement in ('leaderboard','hero','search')),
  visitor bytea not null,
  valid boolean not null,
  invalid_reason text,
  at timestamptz not null
);
create index clicks_campaign_idx on clicks (campaign_id, visitor, at);
