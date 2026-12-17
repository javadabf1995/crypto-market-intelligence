create or replace view public.v_market_signal_performance
with (security_invoker = true)
as
select o.asset_class,o.provider,o.timeframe,o.horizon_minutes,
  count(*) filter(where o.status='COMPLETED') as completed_outcomes,
  count(*) filter(where o.status='COMPLETED' and o.net_return_pct>0) as winning_outcomes,
  case when count(*) filter(where o.status='COMPLETED')=0 then null else
    100.0*count(*) filter(where o.status='COMPLETED' and o.net_return_pct>0)/count(*) filter(where o.status='COMPLETED') end as win_rate_pct,
  avg(o.gross_return_pct) filter(where o.status='COMPLETED') as avg_gross_return_pct,
  avg(o.net_return_pct) filter(where o.status='COMPLETED') as avg_net_return_pct,
  percentile_cont(0.5) within group(order by o.net_return_pct) filter(where o.status='COMPLETED') as median_net_return_pct,
  avg(o.mfe_pct) filter(where o.status='COMPLETED') as avg_mfe_pct,
  avg(o.mae_pct) filter(where o.status='COMPLETED') as avg_mae_pct,
  count(*) filter(where o.status like 'PENDING%') as pending_outcomes,
  count(*) filter(where o.status='CENSORED') as censored_outcomes
from public.market_signal_outcomes o
group by o.asset_class,o.provider,o.timeframe,o.horizon_minutes;
