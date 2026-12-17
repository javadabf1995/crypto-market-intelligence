-- Bound paper-outcome entry/exit timestamps to the candle timeframe.
-- Late prices are censored instead of being treated as fixed-horizon outcomes.
alter table public.market_signal_outcomes
  add column if not exists censor_reason text,
  add column if not exists censored_at timestamptz;

update public.market_signal_outcomes
set status='CENSORED',
    censor_reason=case
      when entry_at > signal_at + make_interval(mins => case timeframe when '1m' then 5 when '3m' then 15 when '5m' then 25 when '5min' then 25 when '15m' then 75 when '15min' then 75 when '30m' then 150 when '30min' then 150 when '1h' then 300 when '4h' then 1200 else 25 end)
        then 'ENTRY_PRICE_TOO_LATE'
      when exit_at > target_exit_at + make_interval(mins => case timeframe when '1m' then 1 when '3m' then 3 when '5m' then 5 when '5min' then 5 when '15m' then 15 when '15min' then 15 when '30m' then 30 when '30min' then 30 when '1h' then 60 when '4h' then 240 else 5 end)
        then 'EXIT_PRICE_TOO_LATE'
    end,
    censored_at=now(),updated_at=now()
where status='COMPLETED'
  and (
    entry_at > signal_at + make_interval(mins => case timeframe when '1m' then 5 when '3m' then 15 when '5m' then 25 when '5min' then 25 when '15m' then 75 when '15min' then 75 when '30m' then 150 when '30min' then 300 when '1h' then 300 when '4h' then 1200 else 25 end)
    or exit_at > target_exit_at + make_interval(mins => case timeframe when '1m' then 1 when '3m' then 3 when '5m' then 5 when '5min' then 5 when '15m' then 15 when '15min' then 15 when '30m' then 30 when '30min' then 30 when '1h' then 60 when '4h' then 240 else 5 end)
  );

create or replace function public.update_market_signal_outcomes()
returns table (out_created integer, out_entered integer, out_completed integer)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_created integer := 0;
  v_entered integer := 0;
  v_completed integer := 0;
begin
  insert into public.market_signal_outcomes(
    signal_evaluation_id,instrument_key,asset_class,provider,timeframe,
    signal_candle_open_at,signal_at,horizon_minutes,status,estimated_round_trip_cost_bps,cost_model
  )
  select s.id,s.instrument_key,s.asset_class,s.provider,s.timeframe,s.candle_open_at,s.observed_at,h.minutes,
    'PENDING_ENTRY',
    case s.asset_class when 'crypto' then 20 when 'equity' then 10 when 'forex' then 4 else 10 end,
    'fixed_round_trip_bps_assumption_v1'
  from public.market_signal_evaluations s
  cross join (values (60),(240),(1440)) as h(minutes)
  left join public.market_signal_outcomes o on o.signal_evaluation_id=s.id and o.horizon_minutes=h.minutes
  where s.is_signal=true and o.id is null
  on conflict(signal_evaluation_id,horizon_minutes) do nothing;
  get diagnostics v_created = row_count;

  with entries as (
    select o.id,c.candle_open_at,c.open
    from public.market_signal_outcomes o
    cross join lateral (
      select candle_open_at,open from public.market_candles c
      where c.instrument_key=o.instrument_key and c.timeframe=o.timeframe
        and c.is_closed=true and c.candle_open_at>o.signal_candle_open_at
        and c.candle_open_at<=o.signal_at + make_interval(mins => case o.timeframe when '1m' then 1 when '3m' then 3 when '5m' then 5 when '5min' then 5 when '15m' then 15 when '15min' then 15 when '30m' then 30 when '30min' then 30 when '1h' then 60 when '4h' then 240 else 5 end)
      order by c.candle_open_at asc limit 1
    ) c
    where o.status='PENDING_ENTRY'
  )
  update public.market_signal_outcomes o set
    entry_at=e.candle_open_at,entry_price=e.open,
    target_exit_at=e.candle_open_at+make_interval(mins=>o.horizon_minutes),
    status='PENDING_EXIT',updated_at=now()
  from entries e where o.id=e.id;
  get diagnostics v_entered = row_count;

  update public.market_signal_outcomes o set
    status='CENSORED',censor_reason='ENTRY_CANDLE_MISSING_OR_TOO_LATE',
    censored_at=now(),updated_at=now()
  where o.status='PENDING_ENTRY'
    and now() > o.signal_at + make_interval(mins => 2 * case o.timeframe when '1m' then 1 when '3m' then 3 when '5m' then 5 when '5min' then 5 when '15m' then 15 when '15min' then 15 when '30m' then 30 when '30min' then 30 when '1h' then 60 when '4h' then 240 else 5 end);

  with exits as (
    select o.id,e.candle_open_at,e.open as exit_price,
      extract(epoch from (e.candle_open_at-o.entry_at))/60 as actual_minutes,
      (select max(c.high) from public.market_candles c
       where c.instrument_key=o.instrument_key and c.timeframe=o.timeframe
         and c.is_closed and c.candle_open_at>=o.entry_at and c.candle_open_at<o.target_exit_at) as max_high,
      (select min(c.low) from public.market_candles c
       where c.instrument_key=o.instrument_key and c.timeframe=o.timeframe
         and c.is_closed and c.candle_open_at>=o.entry_at and c.candle_open_at<o.target_exit_at) as min_low
    from public.market_signal_outcomes o
    cross join lateral (
      select candle_open_at,open from public.market_candles c
      where c.instrument_key=o.instrument_key and c.timeframe=o.timeframe
        and c.is_closed and c.candle_open_at>=o.target_exit_at
        and c.candle_open_at<=o.target_exit_at + make_interval(mins => case o.timeframe when '1m' then 1 when '3m' then 3 when '5m' then 5 when '5min' then 5 when '15m' then 15 when '15min' then 15 when '30m' then 30 when '30min' then 30 when '1h' then 60 when '4h' then 240 else 5 end)
      order by c.candle_open_at asc limit 1
    ) e
    where o.status='PENDING_EXIT' and o.entry_price>0
  )
  update public.market_signal_outcomes o set
    exit_at=x.candle_open_at,exit_price=x.exit_price,actual_horizon_minutes=x.actual_minutes,
    gross_return_pct=(x.exit_price/o.entry_price-1)*100,
    net_return_pct=(x.exit_price/o.entry_price-1)*100-(o.estimated_round_trip_cost_bps/100),
    mfe_pct=case when x.max_high is null then null else (x.max_high/o.entry_price-1)*100 end,
    mae_pct=case when x.min_low is null then null else (x.min_low/o.entry_price-1)*100 end,
    status='COMPLETED',censor_reason=null,censored_at=null,updated_at=now()
  from exits x where o.id=x.id;
  get diagnostics v_completed = row_count;

  update public.market_signal_outcomes o set
    status='CENSORED',censor_reason='EXIT_CANDLE_MISSING_OR_TOO_LATE',
    censored_at=now(),updated_at=now()
  where o.status='PENDING_EXIT'
    and now() > o.target_exit_at + make_interval(mins => 2 * case o.timeframe when '1m' then 1 when '3m' then 3 when '5m' then 5 when '5min' then 5 when '15m' then 15 when '15min' then 15 when '30m' then 30 when '30min' then 30 when '1h' then 60 when '4h' then 240 else 5 end);

  return query select v_created,v_entered,v_completed;
end;
$$;

revoke all on function public.update_market_signal_outcomes() from public, anon, authenticated;
grant execute on function public.update_market_signal_outcomes() to service_role;
