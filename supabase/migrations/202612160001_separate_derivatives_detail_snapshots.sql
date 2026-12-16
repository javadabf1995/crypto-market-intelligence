create table if not exists public.market_derivatives_detail_snapshots (
  instrument_key text not null references public.market_instruments(instrument_key) on delete cascade,
  observed_at timestamptz not null,
  open_interest numeric,
  long_short_ratio numeric,
  long_account numeric,
  short_account numeric,
  source_metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  primary key (instrument_key, observed_at)
);
create index if not exists market_derivatives_detail_latest_idx
  on public.market_derivatives_detail_snapshots (instrument_key, observed_at desc);
create index if not exists market_derivatives_detail_coverage_idx
  on public.market_derivatives_detail_snapshots (observed_at desc)
  where open_interest is not null and long_short_ratio is not null;
alter table public.market_derivatives_detail_snapshots enable row level security;
revoke all on public.market_derivatives_detail_snapshots from anon, authenticated;
grant all on public.market_derivatives_detail_snapshots to service_role;
insert into public.market_derivatives_detail_snapshots
  (instrument_key, observed_at, open_interest, long_short_ratio, long_account, short_account, source_metadata)
select instrument_key, observed_at, open_interest, long_short_ratio, long_account, short_account,
       jsonb_build_object('backfilled_from','market_derivatives_snapshots')
from public.market_derivatives_snapshots
where open_interest is not null or long_short_ratio is not null
on conflict (instrument_key, observed_at) do nothing;