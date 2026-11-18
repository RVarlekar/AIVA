export interface Rates {
  audioInPer1M: number | null;
  audioOutPer1M: number | null;
  textInPer1M: number | null;
  textOutPer1M: number | null;
  cachedInPer1M: number | null;
  transcribePerMin: number | null;
  telephonyPerMin: number | null;
}

export interface Config {
  port: number;
  openaiApiKey: string;
  openaiWebhookSecret: string;
  openaiApiBase: string;
  openaiRealtimeWs: string;
  realtimeModel: string;
  transcribeModel: string;
  voice: string;
  summaryModel: string;
  ownerName: string;
  takeoverTargetUri: string | null;
  adminToken: string;
  maxCallSeconds: number;
  endCallGraceMs: number;
  takeoverAnnounceMs: number;
  bounceWindowSec: number;
  maxDiversions: number;
  dataDir: string;
  rates: Rates;
}

export class ConfigError extends Error {}

const TAKEOVER_URI = /^(tel:\+[1-9]\d{6,14}|sips?:[^\s]+)$/;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const missing: string[] = [];
  const str = (name: string, fallback?: string): string => {
    const value = env[name]?.trim();
    if (value) return value;
    if (fallback !== undefined) return fallback;
    missing.push(name);
    return "";
  };
  const num = (name: string, fallback: number): number => {
    const raw = env[name]?.trim();
    if (!raw) return fallback;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      throw new ConfigError(`${name} must be a non-negative number, got "${raw}".`);
    }
    return value;
  };
  const rate = (name: string): number | null => {
    const raw = env[name]?.trim();
    if (!raw) return null;
    return num(name, 0);
  };

  const config: Config = {
    port: num("PORT", 8787),
    openaiApiKey: str("OPENAI_API_KEY"),
    openaiWebhookSecret: str("OPENAI_WEBHOOK_SECRET"),
    openaiApiBase: str("OPENAI_API_BASE", "https://api.openai.com/v1").replace(/\/+$/, ""),
    openaiRealtimeWs: str("OPENAI_REALTIME_WS", "wss://api.openai.com/v1/realtime"),
    realtimeModel: str("OPENAI_REALTIME_MODEL", "gpt-realtime-2.1"),
    transcribeModel: str("OPENAI_TRANSCRIBE_MODEL", "gpt-4o-transcribe"),
    voice: str("OPENAI_VOICE", "marin"),
    summaryModel: str("OPENAI_SUMMARY_MODEL", "gpt-5-mini"),
    ownerName: str("OWNER_NAME"),
    takeoverTargetUri: env.TAKEOVER_TARGET_URI?.trim() || null,
    adminToken: str("ADMIN_TOKEN"),
    maxCallSeconds: num("MAX_CALL_SECONDS", 600),
    endCallGraceMs: num("END_CALL_GRACE_MS", 4000),
    takeoverAnnounceMs: num("TAKEOVER_ANNOUNCE_MS", 3500),
    bounceWindowSec: num("BOUNCE_WINDOW_SEC", 180),
    maxDiversions: num("MAX_DIVERSIONS", 2),
    dataDir: str("DATA_DIR", "./data"),
    rates: {
      audioInPer1M: rate("RATE_USD_PER_1M_AUDIO_IN"),
      audioOutPer1M: rate("RATE_USD_PER_1M_AUDIO_OUT"),
      textInPer1M: rate("RATE_USD_PER_1M_TEXT_IN"),
      textOutPer1M: rate("RATE_USD_PER_1M_TEXT_OUT"),
      cachedInPer1M: rate("RATE_USD_PER_1M_CACHED_IN"),
      transcribePerMin: rate("RATE_USD_TRANSCRIBE_PER_MIN"),
      telephonyPerMin: rate("RATE_USD_TELEPHONY_PER_MIN"),
    },
  };

  if (missing.length > 0) {
    throw new ConfigError(
      `Missing required environment variables: ${missing.join(", ")}. Copy .env.example to .env and fill them in.`,
    );
  }
  if (config.adminToken.length < 24) {
    throw new ConfigError("ADMIN_TOKEN must be at least 24 characters.");
  }
  if (config.takeoverTargetUri && !TAKEOVER_URI.test(config.takeoverTargetUri)) {
    throw new ConfigError(
      "TAKEOVER_TARGET_URI must be tel:+<E.164 number> or a sip:/sips: URI.",
    );
  }
  if (config.maxDiversions < 1) {
    throw new ConfigError("MAX_DIVERSIONS must be at least 1 (a forwarded call has one diversion).");
  }
  return config;
}
