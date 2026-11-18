export type CallStatus =
  | "CREATED"
  | "RINGING"
  | "CONNECTED"
  | "AI_ACTIVE"
  | "TRANSFER_REQUESTED"
  | "TRANSFERRED"
  | "COMPLETED"
  | "FAILED"
  | "MISSED"
  | "CANCELLED";

export const TERMINAL_STATUSES: ReadonlySet<CallStatus> = new Set<CallStatus>([
  "TRANSFERRED",
  "COMPLETED",
  "FAILED",
  "MISSED",
  "CANCELLED",
]);

export type Speaker = "caller" | "assistant";

export interface TranscriptEntry {
  /** Realtime conversation item id. */
  id: string;
  speaker: Speaker;
  text: string;
  /** True while the caller's turn is committed but its transcription hasn't arrived. */
  pending: boolean;
  at: string;
}

export type Urgency = "low" | "normal" | "high";

export interface CallbackTask {
  callerName: string | null;
  reason: string;
  callbackNumber: string | null;
  urgency: Urgency;
  bestTime: string | null;
  at: string;
}

export interface Diversion {
  number: string | null;
  reason: string | null;
}

export interface UsageTotals {
  responses: number;
  audioInTokens: number;
  textInTokens: number;
  cachedAudioInTokens: number;
  cachedTextInTokens: number;
  audioOutTokens: number;
  textOutTokens: number;
  transcriptionInTokens: number;
  transcriptionOutTokens: number;
  transcriptionSeconds: number;
}

export interface CostEstimate {
  durationSec: number;
  aiUsd: number | null;
  transcriptionUsd: number | null;
  telephonyUsd: number | null;
  totalUsd: number | null;
  usdPerMinute: number | null;
  /** Rate variables that were missing, so the matching part couldn't be priced. */
  missingRates: string[];
}

export interface CallSummary {
  summary: string;
  callerIntent: string;
  callerName: string | null;
  urgency: "low" | "normal" | "high" | "emergency";
  callbackRequested: boolean;
  callbackNumber: string | null;
  actionItems: string[];
  language: "en" | "hi" | "mixed" | "unknown";
  suspicious: boolean;
}

export interface CallRecord {
  id: string;
  status: CallStatus;
  /** Caller number from the SIP From header. Untrusted: display and loop checks only. */
  from: string | null;
  /** Dialled number from the SIP To header (normally the AIVA virtual number). */
  to: string | null;
  diversions: Diversion[];
  /** Number of times the call was diverted before reaching AIVA. */
  hops: number;
  /** Loop guard verdict: this call bounced back after a takeover, or was diverted too often. */
  bounced: boolean;
  bounceReason: string | null;
  createdAt: string;
  connectedAt: string | null;
  endedAt: string | null;
  endReason: string | null;
  transcript: TranscriptEntry[];
  tasks: CallbackTask[];
  transferRequests: { reason: string; at: string }[];
  usage: UsageTotals;
  cost: CostEstimate | null;
  summary: CallSummary | null;
  summaryError: string | null;
  errors: string[];
}

export function emptyUsage(): UsageTotals {
  return {
    responses: 0,
    audioInTokens: 0,
    textInTokens: 0,
    cachedAudioInTokens: 0,
    cachedTextInTokens: 0,
    audioOutTokens: 0,
    textOutTokens: 0,
    transcriptionInTokens: 0,
    transcriptionOutTokens: 0,
    transcriptionSeconds: 0,
  };
}
