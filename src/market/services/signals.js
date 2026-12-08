const PROFILES = {
  crypto: { minBars: 30, minMovePct: 0.7, minScore: 65, requireVolume: true },
  equity: { minBars: 30, minMovePct: 0.5, minScore: 65, requireVolume: true },
  forex: { minBars: 30, minMovePct: 0.12, minScore: 62, requireVolume: false },
  index: { minBars: 30, minMovePct: 0.35, minScore: 65, requireVolume: false },
  commodity: { minBars: 30, minMovePct: 0.35, minScore: 65, requireVolume: false }
};

function mean(values) { return values.reduce((a,b) => a+b, 0) / values.length; }
function std(values) {
  if (values.length < 2) return 0;
  const m = mean(values);
  return Math.sqrt(mean(values.map(v => (v-m)**2)));
}

export function evaluateCandles(instrument, input) {
  const profile = PROFILES[instrument.asset_class];
  if (!profile) return { eligible: false, reason: "UNSUPPORTED_ASSET_CLASS" };
  const candles = input.filter(c => c.is_closed !== false).sort((a,b) => Date.parse(a.candle_open_at)-Date.parse(b.candle_open_at));
  if (candles.length < profile.minBars) return { eligible: false, reason: "NOT_ENOUGH_CANDLES" };

  const current = candles.at(-1);
  const lookback = candles.slice(-25, -1);
  const prior = candles.at(-2);
  const closes = candles.slice(-21, -1).map(c => c.close);
  const returns = candles.slice(-20).slice(1).map((c,i) => (c.close / candles.slice(-20)[i].close - 1) * 100);
  const movePct = (current.close / candles.at(-6).close - 1) * 100;
  const avgVolume = lookback.map(c => c.volume).filter(Number.isFinite);
  const hasVolume = avgVolume.length >= 10 && Number.isFinite(current.volume);
  const volumeRatio = hasVolume && mean(avgVolume) > 0 ? current.volume / mean(avgVolume) : null;
  const volatilityPct = std(returns);
  const rollingHigh = Math.max(...lookback.map(c => c.high));
  const rollingLow = Math.min(...lookback.map(c => c.low));
  const rangePosition = rollingHigh === rollingLow ? 0.5 : (current.close - rollingLow) / (rollingHigh - rollingLow);

  let score = 0;
  const reasons = [];
  const add = (points, reason) => { score += points; reasons.push({ points, reason }); };

  if (movePct >= profile.minMovePct * 3) add(30, "STRONG_SHORT_TERM_MOMENTUM");
  else if (movePct >= profile.minMovePct * 1.8) add(22, "POSITIVE_SHORT_TERM_MOMENTUM");
  else if (movePct >= profile.minMovePct) add(14, "EARLY_POSITIVE_MOMENTUM");

  if (current.close > rollingHigh) add(25, "CLOSE_ABOVE_PREVIOUS_24_BAR_HIGH");
  else if (rangePosition >= 0.85) add(14, "NEAR_RANGE_HIGH");

  if (hasVolume) {
    if (volumeRatio >= 3) add(25, "VOLUME_EXPANSION_3X");
    else if (volumeRatio >= 2) add(19, "VOLUME_EXPANSION_2X");
    else if (volumeRatio >= 1.4) add(12, "VOLUME_EXPANSION");
  } else if (profile.requireVolume) {
    return { eligible: false, reason: "INSUFFICIENT_VOLUME_HISTORY" };
  } else {
    add(8, "VOLUME_NOT_USED_FOR_THIS_MARKET");
  }

  if (current.close > current.open && current.close > prior.close) add(10, "POSITIVE_CANDLE_CONFIRMATION");
  if (volatilityPct > 0 && volatilityPct < 3) add(10, "CONTROLLED_REALIZED_VOLATILITY");

  score = Math.min(score, 100);
  const signal = score >= profile.minScore && movePct >= profile.minMovePct &&
    (!profile.requireVolume || (volumeRatio !== null && volumeRatio >= 1.4));

  return {
    eligible: true,
    result: {
      instrument_key: instrument.instrument_key,
      asset_class: instrument.asset_class,
      provider: instrument.provider,
      timeframe: instrument.timeframe,
      observed_at: current.candle_close_at || current.candle_open_at,
      current_price: current.close,
      previous_price: prior.close,
      momentum_pct: movePct,
      volume_ratio: volumeRatio,
      realized_volatility_pct: volatilityPct,
      range_position: rangePosition,
      score,
      is_signal: signal,
      reasons,
      candle_open_at: current.candle_open_at
    }
  };
}

export const signalProfiles = PROFILES;
