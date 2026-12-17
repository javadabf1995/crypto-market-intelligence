create table if not exists public.market_move_event_studies (
 id bigserial primary key,
 instrument_key text not null,
 provider text not null,
 market_type text,
 timeframe text not null default '5m',
 horizon_minutes integer not null check (horizon_minutes in (60,240,1440)),
 sample_type text not null check (sample_type in ('EVENT','CONTROL')),
 window_start_at timestamptz not null,
 window_end_at timestamptz not null,
 forward_return_pct numeric,
 features jsonb not null default '{}'::jsonb,
 created_at timestamptz not null default now(),
 unique(instrument_key,timeframe,horizon_minutes,window_start_at)
);
create index if not exists idx_move_event_studies_horizon_type on public.market_move_event_studies(horizon_minutes,sample_type,window_start_at desc);
alter table public.market_move_event_studies enable row level security;
revoke all on public.market_move_event_studies from anon,authenticated;
grant select,insert,update,delete on public.market_move_event_studies to service_role;
grant usage,select on sequence public.market_move_event_studies_id_seq to service_role;

create or replace view public.v_market_move_event_factor_comparison
with (security_invoker=true) as
with base as (
 select horizon_minutes,sample_type,forward_return_pct,
  features->>'trend_state' trend_state,
  features->>'mtf_alignment' mtf_alignment,
  features->>'structure_state' structure_state,
  nullif(features->>'volume_ratio','')::numeric volume_ratio,
  nullif(features->>'momentum_pct','')::numeric momentum_pct,
  nullif(features->>'rsi14','')::numeric rsi14
 from public.market_move_event_studies
), factors as (
 select horizon_minutes,sample_type,forward_return_pct,'روند EMA' factor,coalesce(trend_state,'UNKNOWN') factor_value from base
 union all select horizon_minutes,sample_type,forward_return_pct,'هم‌جهتی تایم‌فریم',coalesce(mtf_alignment,'UNKNOWN') from base
 union all select horizon_minutes,sample_type,forward_return_pct,'ساختار بازار',coalesce(structure_state,'UNKNOWN') from base
 union all select horizon_minutes,sample_type,forward_return_pct,'نسبت حجم',case when volume_ratio is null then 'UNKNOWN' when volume_ratio<1 then '<1' when volume_ratio<1.5 then '1-1.5' when volume_ratio<2 then '1.5-2' when volume_ratio<3 then '2-3' else '>=3' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'مومنتوم 5m',case when momentum_pct is null then 'UNKNOWN' when momentum_pct<0 then '<0' when momentum_pct<0.5 then '0-0.5' when momentum_pct<1.5 then '0.5-1.5' when momentum_pct<3 then '1.5-3' else '>=3' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'RSI',case when rsi14 is null then 'UNKNOWN' when rsi14<40 then '<40' when rsi14<50 then '40-50' when rsi14<60 then '50-60' when rsi14<70 then '60-70' else '>=70' end from base
)
select horizon_minutes,factor,factor_value,
 count(*) filter(where sample_type='EVENT') event_samples,
 count(*) filter(where sample_type='CONTROL') control_samples,
 avg(forward_return_pct) filter(where sample_type='EVENT') avg_event_return_pct,
 avg(forward_return_pct) filter(where sample_type='CONTROL') avg_control_return_pct
from factors group by horizon_minutes,factor,factor_value;
revoke all on public.v_market_move_event_factor_comparison from anon,authenticated;
grant select on public.v_market_move_event_factor_comparison to service_role;