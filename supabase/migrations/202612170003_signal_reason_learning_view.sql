create or replace view public.v_market_signal_reason_performance
with (security_invoker = true)
as
select o.asset_class,o.provider,o.timeframe,o.horizon_minutes,
 reason_item->>'reason' as reason,
 count(*) filter(where o.status='COMPLETED') as completed_outcomes,
 count(*) filter(where o.status='COMPLETED' and o.net_return_pct>0) as winning_outcomes,
 count(*) filter(where o.status='COMPLETED' and o.net_return_pct<=0) as losing_outcomes,
 case when count(*) filter(where o.status='COMPLETED')=0 then null else
  100.0*count(*) filter(where o.status='COMPLETED' and o.net_return_pct>0)/count(*) filter(where o.status='COMPLETED') end as win_rate_pct,
 avg(o.net_return_pct) filter(where o.status='COMPLETED') as avg_net_return_pct,
 avg(o.mfe_pct) filter(where o.status='COMPLETED') as avg_mfe_pct,
 avg(o.mae_pct) filter(where o.status='COMPLETED') as avg_mae_pct
from public.market_signal_outcomes o
join public.market_signal_evaluations e on e.id=o.signal_evaluation_id
cross join lateral jsonb_array_elements(coalesce(e.reasons,'[]'::jsonb)) reason_item
where jsonb_typeof(coalesce(e.reasons,'[]'::jsonb))='array'
group by o.asset_class,o.provider,o.timeframe,o.horizon_minutes,reason_item->>'reason';
revoke all on public.v_market_signal_reason_performance from anon, authenticated;
grant select on public.v_market_signal_reason_performance to service_role;