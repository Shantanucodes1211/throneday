-- Test-mode webhook the site registered for itself. Live webhook secrets come from the environment only.
create table stripe_webhooks (
  url text not null,
  key_hash text not null,
  endpoint_id text not null,
  secret text not null,
  created_at timestamptz not null default clock_timestamp(),
  primary key (url, key_hash)
);
