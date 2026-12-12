-- Optimize market quality audit by deriving candle counts, last close and gaps
-- from one ordered pass over closed candles instead of scanning market_candles twice.
create or replace function public.run_market_quality_audit()
returns table (out_run_id uuid, out_instruments_checked integer, out_candles_checked bigint, out_issues_count integer)
language plpgsql
security invoker
set search_path = public, pg_temp
as $$
declare
  v_run_id uuid := gen_random_uuid();
  v_instruments integer := 0;
  v_candles bigint := 0;
  v_issues integer := 0;
begin
  insert into public.market_quality_runs(run_id,status) values (v_run_id,'running');

  with ordered as (
    select c.instrument_key,c.timeframe,c.candle_open_at,c.candle_close_at,c.volume,
      lag(c.candle_open_at) over (
        partition by c.instrument_key,c.timeframe order by c.candle_open_at
      ) as previous_at,
      count(*) over (partition by c.instrument_key) as candle_count,
      max(c.candle_close_at) over (partition by c.instrument_key) as last_closed_at,
      count(*) filter (where c.volume is null)
        over (partition by c.instrument_key) as null_volume_count
    from public.market_candles c
    where c.is_closed
  ),
  per_timeframe as (
    select o.instrument_key,o.timeframe,
      max(o.candle_count) as candle_count,
      max(o.last_closed_at) as last_closed_at,
      max(o.null_volume_count) as null_volume_count,
      count(*) filter (
        where i.asset_class='crypto' and o.previous_at is not null
          and extract(epoch from (o.candle_open_at-o.previous_at))/60 >
            case o.timeframe
              when '1m' then 1.5 when '3m' then 4.5 when '5m' then 7.5
              when '15m' then 22.5 when '15min' then 22.5 when '30m' then 45
              when '30min' then 45 when '1h' then 90 when '4h' then 360
              else 7.5
            end
      ) as gap_count,
      max(extract(epoch from (o.candle_open_at-o.previous_at))/60)
        filter (where i.asset_class='crypto' and o.previous_at is not null)
        as max_gap_minutes
    from ordered o
    join public.market_instruments i using (instrument_key)
    where i.enabled
    group by o.instrument_key,o.timeframe
  ),
  health as (
    select i.instrument_key,i.asset_class,i.provider,i.timeframe,
      coalesce(s.candle_count,0) as candle_count,s.last_closed_at,
      case when s.last_closed_at is null then null
        else extract(epoch from (now()-s.last_closed_at))/60 end as age_minutes,
      coalesce(s.gap_count,0)::integer as gap_count,s.max_gap_minutes,
      coalesce(s.null_volume_count,0) as null_volume_count,
      case
        when s.last_closed_at is null then 'NO_DATA'
        when i.asset_class='crypto' and s.last_closed_at < now()-make_interval(mins =>
          case i.timeframe
            when '1m' then 3 when '3m' then 9 when '5m' then 15
            when '15m' then 45 when '15min' then 45 when '30min' then 90
            when '1h' then 180 else 720
          end) then 'STALE'
        when i.asset_class='crypto' and coalesce(s.gap_count,0)>0 then 'GAPS'
        when i.asset_class in ('forex','equity') then 'CALENDAR_UNVALIDATED'
        else 'HEALTHY'
      end as quality_status
    from public.market_instruments i
    left join per_timeframe s
      on s.instrument_key=i.instrument_key and s.timeframe=i.timeframe
    where i.enabled
  )
  insert into public.market_instrument_health (
    instrument_key,asset_class,provider,timeframe,candle_count,last_closed_at,age_minutes,
    gap_count,max_gap_minutes,null_volume_count,quality_status,checked_at,details
  )
  select instrument_key,asset_class,provider,timeframe,candle_count,last_closed_at,age_minutes,
    gap_count,max_gap_minutes,null_volume_count,quality_status,now(),
    jsonb_build_object('audit_run_id',v_run_id,'calendar_aware',asset_class='crypto')
  from health
  on conflict (instrument_key) do update set
    asset_class=excluded.asset_class,provider=excluded.provider,timeframe=excluded.timeframe,
    candle_count=excluded.candle_count,last_closed_at=excluded.last_closed_at,
    age_minutes=excluded.age_minutes,gap_count=excluded.gap_count,
    max_gap_minutes=excluded.max_gap_minutes,null_volume_count=excluded.null_volume_count,
    quality_status=excluded.quality_status,checked_at=excluded.checked_at,details=excluded.details;

  insert into public.market_candle_quality_issues(run_id,instrument_key,check_code,severity,details)
  select v_run_id,h.instrument_key,'NO_CLOSED_CANDLES','critical',
    jsonb_build_object('provider',h.provider,'timeframe',h.timeframe)
  from public.market_instrument_health h
  where h.details->>'audit_run_id'=v_run_id::text and h.quality_status='NO_DATA'
  on conflict do nothing;

  insert into public.market_candle_quality_issues(run_id,instrument_key,check_code,severity,details)
  select v_run_id,h.instrument_key,'STALE_CANDLES','warning',
    jsonb_build_object('last_closed_at',h.last_closed_at,'age_minutes',h.age_minutes,'timeframe',h.timeframe)
  from public.market_instrument_health h
  where h.details->>'audit_run_id'=v_run_id::text and h.quality_status='STALE'
  on conflict do nothing;

  insert into public.market_candle_quality_issues(run_id,instrument_key,check_code,severity,details)
  select v_run_id,h.instrument_key,'TIME_GAPS','warning',
    jsonb_build_object('gap_count',h.gap_count,'max_gap_minutes',h.max_gap_minutes)
  from public.market_instrument_health h
  where h.details->>'audit_run_id'=v_run_id::text and h.gap_count>0
  on conflict do nothing;

  insert into public.market_candle_quality_issues(run_id,instrument_key,check_code,severity,details)
  select v_run_id,h.instrument_key,'MISSING_VOLUME','info',
    jsonb_build_object('null_volume_count',h.null_volume_count)
  from public.market_instrument_health h
  join public.market_instruments i using (instrument_key)
  where h.details->>'audit_run_id'=v_run_id::text
    and h.null_volume_count>0 and i.asset_class in ('crypto','equity')
  on conflict do nothing;

  insert into public.market_candle_quality_issues(run_id,instrument_key,check_code,severity,details)
  select v_run_id,h.instrument_key,'MARKET_CALENDAR_REQUIRED','warning',
    jsonb_build_object('asset_class',h.asset_class,'provider',h.provider)
  from public.market_instrument_health h
  where h.details->>'audit_run_id'=v_run_id::text
    and h.quality_status='CALENDAR_UNVALIDATED'
  on conflict do nothing;

  select count(*) into v_instruments from public.market_instrument_health
    where details->>'audit_run_id'=v_run_id::text;
  select coalesce(sum(candle_count),0) into v_candles from public.market_instrument_health
    where details->>'audit_run_id'=v_run_id::text;
  select count(*) into v_issues from public.market_candle_quality_issues where run_id=v_run_id;

  update public.market_quality_runs set completed_at=now(),status='success',
    instruments_checked=v_instruments,candles_checked=v_candles,issues_count=v_issues
  where run_id=v_run_id;

  return query select v_run_id,v_instruments,v_candles,v_issues;
exception when others then
  update public.market_quality_runs set completed_at=now(),status='failed',
    metadata=jsonb_build_object('error',sqlerrm) where run_id=v_run_id;
  raise;
end;
$$;