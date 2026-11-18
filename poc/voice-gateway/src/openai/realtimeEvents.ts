/**
 * Turns raw Realtime API server events into the few things the gateway cares
 * about. Every Realtime-specific event name lives in this file, so a Live API
 * adapter only needs its own version of this mapping.
 *
 * Events used (Realtime GA):
 *  input_audio_buffer.committed                          caller finished a turn (gives item order)
 *  conversation.item.input_audio_transcription.completed caller transcript
 *  conversation.item.input_audio_transcription.failed    caller transcript failed
 *  response.output_audio_transcript.done                 AIVA's spoken transcript
 *  response.done                                         usage + function calls
 *  error
 */

export interface ResponseUsage {
  audioIn: number;
  textIn: number;
  cachedAudioIn: number;
  cachedTextIn: number;
  audioOut: number;
  textOut: number;
}

export type TranscriptionUsage =
  | { type: "tokens"; inputTokens: number; outputTokens: number }
  | { type: "duration"; seconds: number };

export interface FunctionCall {
  callId: string;
  name: string;
  arguments: string;
}

export type GatewayEvent =
  | { kind: "caller_turn_committed"; itemId: string }
  | { kind: "caller_transcript"; itemId: string; text: string; usage: TranscriptionUsage | null }
  | { kind: "caller_transcript_failed"; itemId: string }
  | { kind: "assistant_transcript"; itemId: string; text: string }
  | { kind: "response_done"; status: string | null; usage: ResponseUsage | null; functionCalls: FunctionCall[] }
  | { kind: "error"; message: string }
  | { kind: "ignored"; type: string };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

function parseResponseUsage(raw: unknown): ResponseUsage | null {
  if (!isObj(raw)) return null;
  const input = isObj(raw.input_token_details) ? raw.input_token_details : {};
  const output = isObj(raw.output_token_details) ? raw.output_token_details : {};
  const cached = isObj(input.cached_tokens_details) ? input.cached_tokens_details : null;
  return {
    audioIn: count(input.audio_tokens),
    textIn: count(input.text_tokens),
    // Without the per-modality split, count all cached tokens as text, which
    // over- rather than under-estimates cost (audio input is the dearer rate).
    cachedAudioIn: cached ? count(cached.audio_tokens) : 0,
    cachedTextIn: cached ? count(cached.text_tokens) : count(input.cached_tokens),
    audioOut: count(output.audio_tokens),
    textOut: count(output.text_tokens),
  };
}

function parseTranscriptionUsage(raw: unknown): TranscriptionUsage | null {
  if (!isObj(raw)) return null;
  if (raw.type === "duration") return { type: "duration", seconds: count(raw.seconds) };
  if (raw.type === "tokens") {
    return { type: "tokens", inputTokens: count(raw.input_tokens), outputTokens: count(raw.output_tokens) };
  }
  return null;
}

export function normalizeRealtimeEvent(raw: unknown): GatewayEvent {
  if (!isObj(raw)) return { kind: "ignored", type: "<not an object>" };
  const type = str(raw.type) ?? "<no type>";

  switch (type) {
    case "input_audio_buffer.committed": {
      const itemId = str(raw.item_id);
      return itemId ? { kind: "caller_turn_committed", itemId } : { kind: "ignored", type };
    }
    case "conversation.item.input_audio_transcription.completed": {
      const itemId = str(raw.item_id);
      if (!itemId) return { kind: "ignored", type };
      return {
        kind: "caller_transcript",
        itemId,
        text: (str(raw.transcript) ?? "").trim(),
        usage: parseTranscriptionUsage(raw.usage),
      };
    }
    case "conversation.item.input_audio_transcription.failed": {
      const itemId = str(raw.item_id);
      return itemId ? { kind: "caller_transcript_failed", itemId } : { kind: "ignored", type };
    }
    case "response.output_audio_transcript.done": {
      const itemId = str(raw.item_id);
      if (!itemId) return { kind: "ignored", type };
      return { kind: "assistant_transcript", itemId, text: (str(raw.transcript) ?? "").trim() };
    }
    case "response.done": {
      const response = isObj(raw.response) ? raw.response : {};
      const output = Array.isArray(response.output) ? response.output : [];
      const functionCalls: FunctionCall[] = [];
      for (const item of output) {
        if (!isObj(item) || item.type !== "function_call") continue;
        const callId = str(item.call_id);
        const name = str(item.name);
        if (callId && name) functionCalls.push({ callId, name, arguments: str(item.arguments) ?? "{}" });
      }
      return {
        kind: "response_done",
        status: str(response.status),
        usage: parseResponseUsage(response.usage),
        functionCalls,
      };
    }
    case "error": {
      const error = isObj(raw.error) ? raw.error : {};
      return { kind: "error", message: str(error.message) ?? "unknown Realtime error" };
    }
    default:
      return { kind: "ignored", type };
  }
}
