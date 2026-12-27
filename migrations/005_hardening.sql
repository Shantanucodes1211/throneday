-- A second daily hash of the network address alone, so one address cannot pose as many visitors or clicks.
alter table daily_visitors add column net bytea;
create index daily_visitors_net_idx on daily_visitors (day, net);
alter table clicks add column net bytea;
create index clicks_net_idx on clicks (campaign_id, net, at) where valid;
