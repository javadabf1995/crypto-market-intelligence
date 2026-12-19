drop view if exists public.v_market_move_event_factor_comparison;
create view public.v_market_move_event_factor_comparison
with (security_invoker=true) as
with base as (
 select horizon_minutes,sample_type,forward_return_pct,
  features->>'trend_state' trend_state, features->>'mtf_alignment' mtf_alignment,
  features->>'structure_state' structure_state,
  nullif(features->>'volume_ratio','')::numeric volume_ratio,
  nullif(features->>'momentum_pct','')::numeric momentum_pct,
  nullif(features->>'rsi14','')::numeric rsi14,
  nullif(features->'derivatives'->>'open_interest_change_1h_pct','')::numeric oi_change,
  nullif(features->'derivatives'->>'long_short_ratio','')::numeric ls_ratio,
  nullif(features->'derivatives'->>'funding_rate','')::numeric funding_rate,
  coalesce((features->'derivatives'->>'detail_fresh_30m')::boolean,false) detail_fresh,
  coalesce((features->'derivatives'->>'market_fresh_30m')::boolean,false) market_fresh
 from public.market_move_event_studies
 where sample_type='EVENT' or features ? 'control_match'
), factors as (
 select horizon_minutes,sample_type,forward_return_pct,'روند EMA' factor,coalesce(trend_state,'UNKNOWN') factor_value from base
 union all select horizon_minutes,sample_type,forward_return_pct,'هم‌جهتی تایم‌فریم',coalesce(mtf_alignment,'UNKNOWN') from base
 union all select horizon_minutes,sample_type,forward_return_pct,'ساختار بازار',coalesce(structure_state,'UNKNOWN') from base
 union all select horizon_minutes,sample_type,forward_return_pct,'نسبت حجم',case when volume_ratio is null then 'UNKNOWN' when volume_ratio<1 then '<1' when volume_ratio<1.5 then '1-1.5' when volume_ratio<2 then '1.5-2' when volume_ratio<3 then '2-3' else '>=3' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'مومنتوم 5m',case when momentum_pct is null then 'UNKNOWN' when momentum_pct<0 then '<0' when momentum_pct<0.5 then '0-0.5' when momentum_pct<1.5 then '0.5-1.5' when momentum_pct<3 then '1.5-3' else '>=3' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'RSI',case when rsi14 is null then 'UNKNOWN' when rsi14<40 then '<40' when rsi14<50 then '40-50' when rsi14<60 then '50-60' when rsi14<70 then '60-70' else '>=70' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'تغییر OI یک‌ساعته',case when oi_change is null then 'UNKNOWN' when oi_change< -2 then '<-2%' when oi_change<0 then '-2-0%' when oi_change<2 then '0-2%' when oi_change<5 then '2-5%' else '>=5%' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'نسبت Long/Short',case when ls_ratio is null then 'UNKNOWN' when ls_ratio<0.8 then '<0.8' when ls_ratio<1 then '0.8-1' when ls_ratio<1.2 then '1-1.2' else '>=1.2' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'نرخ Funding',case when funding_rate is null then 'UNKNOWN' when funding_rate<0 then '<0' when funding_rate<0.0001 then '0-0.01%' when funding_rate<0.0005 then '0.01-0.05%' else '>=0.05%' end from base
 union all select horizon_minutes,sample_type,forward_return_pct,'تازگی داده مشتقات',case when detail_fresh and market_fresh then 'هر دو تازه' when detail_fresh then 'OI/Long-Short تازه' when market_fresh then 'Funding تازه' else 'قدیمی/ناموجود' end from base
)
select horizon_minutes,factor,factor_value,
 count(*) filter(where sample_type='EVENT') event_samples,
 count(*) filter(where sample_type='CONTROL') control_samples,
 avg(forward_return_pct) filter(where sample_type='EVENT') avg_event_return_pct,
 avg(forward_return_pct) filter(where sample_type='CONTROL') avg_control_return_pct
from factors group by horizon_minutes,factor,factor_value;
revoke all on public.v_market_move_event_factor_comparison from anon,authenticated;
grant select on public.v_market_move_event_factor_comparison to service_role;