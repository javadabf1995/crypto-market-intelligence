alter table public.market_derivatives_snapshots
  alter column trade_count_24h type numeric
  using trade_count_24h::numeric;
