import type { Rates } from "./config.js";
import type { CostEstimate, UsageTotals } from "./calls/types.js";

const round = (usd: number): number => Math.round(usd * 1e6) / 1e6;

/**
 * Estimates what a call cost. Any part whose rate isn't configured is left
 * null and listed in missingRates, so the estimate never silently undercounts.
 * Cached input tokens are a subset of input tokens and are billed at the
 * cached rate instead of the normal one.
 */
export function estimateCost(usage: UsageTotals, durationSec: number, rates: Rates): CostEstimate {
  const missingRates: string[] = [];
  const need = (value: number | null, name: string): number | null => {
    if (value === null) missingRates.push(name);
    return value;
  };

  const minutes = durationSec / 60;

  let aiUsd: number | null = null;
  if (usage.responses > 0) {
    const audioIn = need(rates.audioInPer1M, "RATE_USD_PER_1M_AUDIO_IN");
    const audioOut = need(rates.audioOutPer1M, "RATE_USD_PER_1M_AUDIO_OUT");
    const textIn = need(rates.textInPer1M, "RATE_USD_PER_1M_TEXT_IN");
    const textOut = need(rates.textOutPer1M, "RATE_USD_PER_1M_TEXT_OUT");
    const cached = need(rates.cachedInPer1M, "RATE_USD_PER_1M_CACHED_IN");
    if (audioIn !== null && audioOut !== null && textIn !== null && textOut !== null && cached !== null) {
      const uncachedAudioIn = Math.max(0, usage.audioInTokens - usage.cachedAudioInTokens);
      const uncachedTextIn = Math.max(0, usage.textInTokens - usage.cachedTextInTokens);
      aiUsd = round(
        (uncachedAudioIn * audioIn +
          uncachedTextIn * textIn +
          (usage.cachedAudioInTokens + usage.cachedTextInTokens) * cached +
          usage.audioOutTokens * audioOut +
          usage.textOutTokens * textOut) /
          1_000_000,
      );
    }
  } else {
    aiUsd = 0;
  }

  const transcribeRate = need(rates.transcribePerMin, "RATE_USD_TRANSCRIBE_PER_MIN");
  const transcriptionUsd = transcribeRate === null ? null : round(minutes * transcribeRate);

  const telephonyRate = need(rates.telephonyPerMin, "RATE_USD_TELEPHONY_PER_MIN");
  // Telephony is normally billed per started minute.
  const telephonyUsd = telephonyRate === null ? null : round(Math.ceil(minutes) * telephonyRate);

  const parts = [aiUsd, transcriptionUsd, telephonyUsd];
  const totalUsd = parts.every((p): p is number => p !== null)
    ? round(parts.reduce((sum, p) => sum + p, 0))
    : null;
  const usdPerMinute = totalUsd !== null && minutes > 0 ? round(totalUsd / minutes) : null;

  return { durationSec, aiUsd, transcriptionUsd, telephonyUsd, totalUsd, usdPerMinute, missingRates };
}
