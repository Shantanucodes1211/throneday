-- Bidding moves from rolling 24-hour campaigns to days: bid today, be shown all day tomorrow.
-- Each campaign row is now one business's bid for one day.

alter table campaigns add column day date, add column starts_at timestamptz, add column ends_at timestamptz;

-- Rolling campaigns become history. Unpaid ones are closed. Paid ones still waiting for approval get a start
-- in the past, so the closing job refunds them.
update campaigns set
  starts_at = coalesce(activated_at, created_at),
  ends_at = coalesce(expires_at, created_at + interval '24 hours'),
  day = (coalesce(activated_at, created_at) at time zone 'Europe/Berlin')::date;

drop index one_live_campaign_per_business, campaigns_active_idx, campaigns_archive_idx;
alter table campaigns drop constraint exactly_24_hours, drop constraint campaigns_status_check;
alter table campaigns drop column activated_at cascade, drop column expires_at cascade, drop column best_position;
update campaigns set status = case status when 'active' then 'finished' when 'expired' then 'finished' when 'pending_payment' then 'cancelled' else status end;

alter table campaigns
  alter column day set not null, alter column starts_at set not null, alter column ends_at set not null,
  add constraint campaigns_status_check check (status in ('pending_payment','awaiting_approval','entered','finished','withdrawn','cancelled')),
  add constraint campaigns_window check (ends_at > starts_at),
  add constraint campaigns_entered_paid check (status <> 'entered' or eligible_cents > 0);
create unique index one_bid_per_business_and_day on campaigns (business_id, day) where status in ('awaiting_approval','entered');
create index campaigns_ranking_idx on campaigns (starts_at) where status = 'entered';
create index campaigns_waiting_idx on campaigns (starts_at) where status = 'awaiting_approval';
create index campaigns_history_idx on campaigns (day desc) where status in ('entered','finished');

-- One leader per day. The single auction_state row stays as the lock that puts all changes in order.
create table auction_days (
  day date primary key,
  leader_campaign_id uuid references campaigns,
  announced_at timestamptz
);
alter table auction_state drop column leader_campaign_id;

alter table auction_events drop constraint auction_events_type_check;
alter table auction_events add constraint auction_events_type_check
  check (type in ('entered','contribution','became_first','outbid','won_day','adjusted','withdrawn','activated','expired'));
