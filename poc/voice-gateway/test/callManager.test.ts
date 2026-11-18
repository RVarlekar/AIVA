import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeManager, sipHeaders } from "./helpers.js";

const CALLER = "+919876543210";

function functionCallDone(callId: string, name: string, args: Record<string, unknown>) {
  return {
    type: "response.done",
    response: {
      status: "completed",
      output: [{ type: "function_call", call_id: callId, name, arguments: JSON.stringify(args) }],
      usage: {
        input_token_details: { text_tokens: 100, audio_tokens: 50, cached_tokens: 0 },
        output_token_details: { text_tokens: 10, audio_tokens: 0 },
      },
    },
  };
}

async function startCall(ctx: ReturnType<typeof makeManager>, callId = "rtc_1", from = CALLER) {
  await ctx.manager.handleIncoming(callId, sipHeaders(from, "+918000000000", [
    { name: "Diversion", value: `<sip:+919800000001@carrier>;reason=user-busy` },
  ]));
  ctx.sideband.open();
}

describe("CallManager", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("accepts the call, greets first, and keeps the transcript in speaking order", async () => {
    const ctx = makeManager();
    await startCall(ctx);

    expect(ctx.control.calls[0]).toMatchObject({ verb: "accept", callId: "rtc_1" });
    expect(ctx.sideband.sentTypes()).toEqual(["response.create"]);
    expect(ctx.store.get("rtc_1")).toMatchObject({ status: "AI_ACTIVE", from: CALLER, hops: 1, bounced: false });

    ctx.sideband.emit({ type: "response.output_audio_transcript.done", item_id: "a0", transcript: "Namaste! I'm Asha's AI assistant." });
    ctx.sideband.emit({ type: "input_audio_buffer.committed", item_id: "c1" });
    ctx.sideband.emit({ type: "response.output_audio_transcript.done", item_id: "a2", transcript: "Sure, what's it about?" });
    // The caller's transcription finishes after AIVA's reply started.
    ctx.sideband.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "c1", transcript: "Asha ji se baat karni hai" });

    expect(ctx.store.get("rtc_1")?.transcript.map((e) => [e.speaker, e.text])).toEqual([
      ["assistant", "Namaste! I'm Asha's AI assistant."],
      ["caller", "Asha ji se baat karni hai"],
      ["assistant", "Sure, what's it about?"],
    ]);
  });

  it("saves a message from a tool call, answers it once, and asks the model to continue", async () => {
    const ctx = makeManager();
    await startCall(ctx);
    const done = functionCallDone("call_1", "create_callback_task", { caller_name: "Ravi", reason: "Parcel at 5pm", urgency: "high" });

    ctx.sideband.emit(done);
    ctx.sideband.emit(done); // a repeat must not save twice

    const record = ctx.store.get("rtc_1");
    expect(record?.tasks).toHaveLength(1);
    expect(record?.tasks[0]).toMatchObject({ callerName: "Ravi", reason: "Parcel at 5pm", urgency: "high" });
    expect(record?.usage).toMatchObject({ responses: 2, textInTokens: 200, audioInTokens: 100 });
    expect(ctx.sideband.sentTypes()).toEqual(["response.create", "conversation.item.create", "response.create"]);
    expect(ctx.sideband.sent[1]).toMatchObject({ item: { type: "function_call_output", call_id: "call_1" } });
  });

  it("reports owner_unavailable when takeover isn't configured", async () => {
    const ctx = makeManager({ takeoverTargetUri: null });
    await startCall(ctx);
    ctx.sideband.emit(functionCallDone("call_2", "request_human_transfer", { reason: "urgent" }));

    const output = JSON.parse(String((ctx.sideband.sent[1]?.item as { output: string }).output));
    expect(output).toMatchObject({ ok: false, error: "owner_unavailable" });
    expect(ctx.store.get("rtc_1")?.status).toBe("AI_ACTIVE");
  });

  it("flags the call when the caller asks for the owner", async () => {
    const ctx = makeManager();
    await startCall(ctx);
    ctx.sideband.emit(functionCallDone("call_3", "request_human_transfer", { reason: "Hospital, needs Asha now" }));

    const record = ctx.store.get("rtc_1");
    expect(record?.status).toBe("TRANSFER_REQUESTED");
    expect(record?.transferRequests[0]?.reason).toBe("Hospital, needs Asha now");
  });

  it("hangs up after the goodbye grace period, then completes with a summary", async () => {
    const ctx = makeManager();
    await startCall(ctx);
    ctx.sideband.emit({ type: "input_audio_buffer.committed", item_id: "c9" }); // never transcribed
    ctx.sideband.emit(functionCallDone("call_4", "end_call", {}));

    expect(ctx.sideband.sentTypes()).toEqual(["response.create", "conversation.item.create"]);
    await vi.advanceTimersByTimeAsync(3999);
    expect(ctx.control.verbs()).toEqual(["accept"]);
    await vi.advanceTimersByTimeAsync(1);
    expect(ctx.control.verbs()).toEqual(["accept", "hangup"]);

    ctx.sideband.close(1000);
    await ctx.manager.settle();

    const record = ctx.store.get("rtc_1");
    expect(record?.status).toBe("COMPLETED");
    expect(record?.endReason).toBe("AIVA ended the call");
    expect(record?.transcript.find((e) => e.id === "c9")).toMatchObject({ pending: false, text: "[no transcript]" });
    expect(record?.cost?.missingRates.length).toBeGreaterThan(0);
    expect(record?.summary?.summary).toBe("Stub summary.");
    expect(ctx.control.verbs()).toEqual(["accept", "hangup"]); // no second hangup
    expect(ctx.manager.isActive("rtc_1")).toBe(false);
  });

  it("makes sure the call is down when the socket closes unexpectedly", async () => {
    const ctx = makeManager();
    await startCall(ctx);
    ctx.sideband.close(1006, "connection lost");
    await ctx.manager.settle();

    expect(ctx.control.verbs()).toEqual(["accept", "hangup"]);
    expect(ctx.store.get("rtc_1")).toMatchObject({ status: "COMPLETED" });
    expect(ctx.store.get("rtc_1")?.endReason).toMatch(/1006/);
  });

  it("enforces MAX_CALL_SECONDS", async () => {
    const ctx = makeManager({ maxCallSeconds: 30 });
    await startCall(ctx);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(ctx.control.verbs()).toEqual(["accept", "hangup"]);
    expect(ctx.store.get("rtc_1")?.endReason).toMatch(/30s call limit/);
  });

  it("marks the call FAILED when accept fails", async () => {
    const ctx = makeManager();
    ctx.control.failNext.accept = new Error("403 Forbidden");
    await ctx.manager.handleIncoming("rtc_1", sipHeaders(CALLER));

    expect(ctx.store.get("rtc_1")).toMatchObject({ status: "FAILED" });
    expect(ctx.manager.isActive("rtc_1")).toBe(false);
  });

  it("ignores a duplicate incoming event for the same call", async () => {
    const ctx = makeManager();
    await ctx.manager.handleIncoming("rtc_1", sipHeaders(CALLER));
    await ctx.manager.handleIncoming("rtc_1", sipHeaders(CALLER));
    expect(ctx.control.verbs()).toEqual(["accept"]);
  });

  describe("takeover", () => {
    it("announces, transfers, and treats the caller's quick return as a bounce", async () => {
      const ctx = makeManager();
      await startCall(ctx);

      const pending = ctx.manager.takeover("rtc_1");
      expect(ctx.sideband.sent.at(-1)).toMatchObject({ type: "response.create", response: { tool_choice: "none" } });
      await vi.advanceTimersByTimeAsync(3500);
      expect(await pending).toEqual({ ok: true });
      expect(ctx.control.calls.at(-1)).toEqual({ verb: "refer", callId: "rtc_1", arg: "tel:+919800000001" });
      expect(ctx.store.get("rtc_1")?.status).toBe("TRANSFERRED");

      // The transfer leaves OpenAI; the socket closes. No hangup, status stays TRANSFERRED.
      ctx.sideband.close(1000);
      await ctx.manager.settle();
      expect(ctx.control.verbs()).toEqual(["accept", "refer"]);
      expect(ctx.store.get("rtc_1")?.status).toBe("TRANSFERRED");

      // Owner declined; their phone forwards the caller back to AIVA.
      await ctx.manager.handleIncoming("rtc_2", sipHeaders("09876543210"));
      const bounced = ctx.store.get("rtc_2");
      expect(bounced).toMatchObject({ bounced: true });
      const session = ctx.control.calls.at(-1)?.arg as { tools: { name: string }[]; instructions: string };
      expect(session.tools.map((t) => t.name)).not.toContain("request_human_transfer");
      expect(session.instructions).toContain("couldn't pick up");

      ctx.sideband.open();
      const again = await ctx.manager.takeover("rtc_2");
      expect(again).toMatchObject({ ok: false, status: 409 });
    });

    it("recovers when the transfer fails", async () => {
      const ctx = makeManager();
      await startCall(ctx);
      ctx.control.failNext.refer = new Error("REFER rejected");

      const pending = ctx.manager.takeover("rtc_1");
      await vi.advanceTimersByTimeAsync(3500);
      expect(await pending).toMatchObject({ ok: false, status: 502 });

      const record = ctx.store.get("rtc_1");
      expect(record?.status).toBe("AI_ACTIVE");
      expect(record?.errors.some((e) => e.includes("REFER rejected"))).toBe(true);
      expect(ctx.sideband.sent.at(-1)).toMatchObject({ type: "response.create" });
    });

    it("refuses when the call isn't active or takeover isn't configured", async () => {
      const ctx = makeManager({ takeoverTargetUri: null });
      expect(await ctx.manager.takeover("nope")).toMatchObject({ ok: false, status: 404 });
      await startCall(ctx);
      expect(await ctx.manager.takeover("rtc_1")).toMatchObject({ ok: false, status: 400 });
    });

    it("doesn't transfer if the call ends during the announcement", async () => {
      const ctx = makeManager();
      await startCall(ctx);
      const pending = ctx.manager.takeover("rtc_1");
      ctx.sideband.close(1000); // caller hung up
      await vi.advanceTimersByTimeAsync(3500);
      expect(await pending).toMatchObject({ ok: false, status: 409 });
      expect(ctx.control.verbs()).not.toContain("refer");
    });
  });
});
