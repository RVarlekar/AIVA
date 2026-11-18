import { describe, expect, it } from "vitest";
import { buildAcceptSession } from "../src/ai/session.js";
import { parseToolCall } from "../src/ai/tools.js";
import { emptyUsage } from "../src/calls/types.js";
import { estimateCost } from "../src/cost.js";
import { normalizeRealtimeEvent } from "../src/openai/realtimeEvents.js";
import { makeConfig } from "./helpers.js";

describe("normalizeRealtimeEvent", () => {
  it("maps caller turn commit and transcript", () => {
    expect(normalizeRealtimeEvent({ type: "input_audio_buffer.committed", item_id: "item_1" })).toEqual({
      kind: "caller_turn_committed",
      itemId: "item_1",
    });
    expect(
      normalizeRealtimeEvent({
        type: "conversation.item.input_audio_transcription.completed",
        item_id: "item_1",
        transcript: " Namaste, Asha ji hain? ",
        usage: { type: "tokens", input_tokens: 40, output_tokens: 9, total_tokens: 49 },
      }),
    ).toEqual({
      kind: "caller_transcript",
      itemId: "item_1",
      text: "Namaste, Asha ji hain?",
      usage: { type: "tokens", inputTokens: 40, outputTokens: 9 },
    });
  });

  it("maps the assistant's spoken transcript", () => {
    expect(
      normalizeRealtimeEvent({ type: "response.output_audio_transcript.done", item_id: "item_2", transcript: "Hello!" }),
    ).toEqual({ kind: "assistant_transcript", itemId: "item_2", text: "Hello!" });
  });

  it("extracts usage and function calls from response.done", () => {
    const event = normalizeRealtimeEvent({
      type: "response.done",
      response: {
        status: "completed",
        output: [
          { type: "message", id: "item_3" },
          { type: "function_call", call_id: "call_1", name: "create_callback_task", arguments: '{"reason":"x","urgency":"low"}' },
        ],
        usage: {
          input_token_details: {
            text_tokens: 1000,
            audio_tokens: 200,
            cached_tokens: 300,
            cached_tokens_details: { text_tokens: 250, audio_tokens: 50 },
          },
          output_token_details: { text_tokens: 20, audio_tokens: 400 },
        },
      },
    });
    expect(event).toEqual({
      kind: "response_done",
      status: "completed",
      usage: { audioIn: 200, textIn: 1000, cachedAudioIn: 50, cachedTextIn: 250, audioOut: 400, textOut: 20 },
      functionCalls: [{ callId: "call_1", name: "create_callback_task", arguments: '{"reason":"x","urgency":"low"}' }],
    });
  });

  it("ignores unknown and malformed events", () => {
    expect(normalizeRealtimeEvent({ type: "response.output_audio.delta" }).kind).toBe("ignored");
    expect(normalizeRealtimeEvent(null).kind).toBe("ignored");
    expect(normalizeRealtimeEvent({ type: "response.output_audio_transcript.done" }).kind).toBe("ignored");
  });
});

describe("parseToolCall", () => {
  it("parses and trims a callback task", () => {
    const result = parseToolCall(
      "create_callback_task",
      JSON.stringify({ caller_name: "  Ravi ", reason: " Parcel delivery at 5 ", urgency: "high", callback_number: "" }),
    );
    expect(result).toEqual({
      ok: true,
      tool: "create_callback_task",
      args: { callerName: "Ravi", reason: "Parcel delivery at 5", callbackNumber: null, urgency: "high", bestTime: null },
    });
  });

  it("falls back to normal urgency for an unknown value", () => {
    const result = parseToolCall("create_callback_task", '{"reason":"x","urgency":"critical"}');
    expect(result.ok && result.tool === "create_callback_task" && result.args.urgency).toBe("normal");
  });

  it("caps very long text", () => {
    const result = parseToolCall("create_callback_task", JSON.stringify({ reason: "a".repeat(5000), urgency: "low" }));
    expect(result.ok && result.tool === "create_callback_task" && result.args.reason.length).toBe(500);
  });

  it("rejects bad input instead of throwing", () => {
    expect(parseToolCall("create_callback_task", "{not json")).toEqual({ ok: false, error: "arguments_not_json" });
    expect(parseToolCall("create_callback_task", '{"urgency":"low"}').ok).toBe(false);
    expect(parseToolCall("get_owner_address", "{}")).toEqual({ ok: false, error: "unknown_tool: get_owner_address" });
  });
});

describe("buildAcceptSession", () => {
  const config = makeConfig();

  it("offers request_human_transfer only when takeover is available", () => {
    const names = (s: Record<string, unknown>) => (s.tools as { name: string }[]).map((t) => t.name);
    expect(names(buildAcceptSession(config, { takeoverAvailable: true, bounced: false }))).toEqual([
      "create_callback_task",
      "request_human_transfer",
      "end_call",
    ]);
    expect(names(buildAcceptSession(config, { takeoverAvailable: false, bounced: true }))).toEqual([
      "create_callback_task",
      "end_call",
    ]);
  });

  it("discloses the AI and recording, and switches the bounce instruction", () => {
    const normal = buildAcceptSession(config, { takeoverAvailable: true, bounced: false }).instructions as string;
    expect(normal).toContain("Asha's AI assistant");
    expect(normal).toContain("recorded and transcribed");
    expect(normal).toContain("112");
    const bounced = buildAcceptSession(config, { takeoverAvailable: false, bounced: true }).instructions as string;
    expect(bounced).toContain("was just tried and couldn't pick up");
  });

  it("uses the Realtime GA session shape with input transcription", () => {
    const session = buildAcceptSession(config, { takeoverAvailable: false, bounced: false });
    expect(session).toMatchObject({
      type: "realtime",
      model: "gpt-realtime-test",
      audio: { input: { transcription: { model: "transcribe-test" } }, output: { voice: "marin" } },
    });
  });
});

describe("estimateCost", () => {
  const rates = {
    audioInPer1M: 32,
    audioOutPer1M: 64,
    textInPer1M: 4,
    textOutPer1M: 16,
    cachedInPer1M: 0.4,
    transcribePerMin: 0.006,
    telephonyPerMin: 0.01,
  };

  it("prices each part and bills cached input at the cached rate", () => {
    const usage = {
      ...emptyUsage(),
      responses: 3,
      audioInTokens: 1_000_000,
      cachedAudioInTokens: 500_000,
      textInTokens: 0,
      audioOutTokens: 100_000,
    };
    const cost = estimateCost(usage, 90, rates);
    // 0.5M uncached audio * 32 + 0.5M cached * 0.4 + 0.1M out * 64 = 16 + 0.2 + 6.4
    expect(cost.aiUsd).toBeCloseTo(22.6, 6);
    expect(cost.transcriptionUsd).toBeCloseTo(0.009, 6);
    expect(cost.telephonyUsd).toBeCloseTo(0.02, 6); // 2 started minutes
    expect(cost.totalUsd).toBeCloseTo(22.629, 6);
    expect(cost.usdPerMinute).toBeCloseTo(22.629 / 1.5, 5);
    expect(cost.missingRates).toEqual([]);
  });

  it("refuses to give a total when a rate is missing", () => {
    const cost = estimateCost({ ...emptyUsage(), responses: 1, audioInTokens: 10 }, 60, { ...rates, audioOutPer1M: null });
    expect(cost.aiUsd).toBeNull();
    expect(cost.totalUsd).toBeNull();
    expect(cost.missingRates).toContain("RATE_USD_PER_1M_AUDIO_OUT");
  });
});
