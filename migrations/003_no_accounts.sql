-- Companies no longer sign up. They enter a link and pay. Only administrators have an email and password.
alter table advertisers alter column email drop not null, alter column password_hash drop not null,
  add constraint email_and_password_together check ((email is null) = (password_hash is null)),
  add constraint admins_have_a_password check (not is_admin or password_hash is not null);

-- Private links that open a company's page on another device. Only the hash is stored.
create table access_keys (
  token_hash bytea primary key,
  advertiser_id uuid not null references advertisers on delete cascade,
  created_at timestamptz not null default clock_timestamp()
);
create index access_keys_advertiser_idx on access_keys (advertiser_id);

-- The same link is the same business, with or without https, www or a final slash.
alter table businesses
  add column url_key text generated always as (regexp_replace(regexp_replace(url, '^https?://(www\.)?', ''), '/$', '')) stored,
  add column auto_details boolean not null default false;
create index businesses_url_key_idx on businesses (url_key);
