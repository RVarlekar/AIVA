import { randomBytes } from "node:crypto";
import { CallManager, type Logger } from "../src/calls/callManager.js";
import { LoopGuard } from "../src/calls/loopGuard.js";
import type { SipHeader } from "../src/calls/sip.js";
import { CallStore } from "../src/calls/store.js";
import type { CallRecord, CallSummary } from "../src/calls/types.js";
import type { Config } from "../src/config.js";
import type { CallControl } from "../src/openai/callControl.js";
import type { SidebandConnector, SidebandHandlers } from "../src/openai/sideband.js";

export const WEBHOOK_SECRET = `whsec_${randomBytes(32).toString("base64")}`;
export const ADMIN_TOKEN = "test-admin-token-0123456789abcdef";

export function makeConfig(overrides: Partial<Config> = {}): Config {
  return {
    port: 0,
    openaiApiKey: "sk-test",
    openaiWebhookSecret: WEBHOOK_SECRET,
    openaiApiBase: "https://api.openai.test/v1",
    openaiRealtimeWs: "wss://api.openai.test/v1/realtime",
    realtimeModel: "gpt-realtime-test",
    transcribeModel: "transcribe-test",
    voice: "marin",
    summaryModel: "summary-test",
    ownerName: "Asha",
    takeoverTargetUri: "tel:+919800000001",
    adminToken: ADMIN_TOKEN,
    maxCallSeconds: 600,
    endCallGraceMs: 4000,
    takeoverAnnounceMs: 3500,
    bounceWindowSec: 180,
    maxDiversions: 2,
    dataDir: "",
    rates: {
      audioInPer1M: null,
      audioOutPer1M: null,
      textInPer1M: null,
      textOutPer1M: null,
      cachedInPer1M: null,
      transcribePerMin: null,
      telephonyPerMin: null,
    },
    ...overrides,
  };
}

export const silentLog: Logger = { info() {}, warn() {}, error() {} };

export class FakeControl implements CallControl {
  readonly calls: { verb: string; callId: string; arg?: unknown }[] = [];
  failNext: Partial<Record<"accept" | "refer" | "hangup", Error>> = {};

  private take(verb: "accept" | "refer" | "hangup"): void {
    const error = this.failNext[verb];
    if (error) {
      delete this.failNext[verb];
      throw error;
    }
  }

  async accept(callId: string, session: Record<string, unknown>): Promise<void> {
    this.calls.push({ verb: "accept", callId, arg: session });
    this.take("accept");
  }
  async reject(callId: string, statusCode?: number): Promise<void> {
    this.calls.push({ verb: "reject", callId, arg: statusCode });
  }
  async refer(callId: string, targetUri: string): Promise<void> {
    this.calls.push({ verb: "refer", callId, arg: targetUri });
    this.take("refer");
  }
  async hangup(callId: string): Promise<void> {
    this.calls.push({ verb: "hangup", callId });
    this.take("hangup");
  }

  verbs(): string[] {
    return this.calls.map((c) => c.verb);
  }
}

/** Stands in for OpenAI's sideband socket; the test drives open/events/close. */
export class FakeSideband {
  readonly sent: Record<string, unknown>[] = [];
  private handlers: SidebandHandlers | null = null;
  closedByClient = false;

  readonly connector: SidebandConnector = (_callId, handlers) => {
    this.handlers = handlers;
    return {
      send: (event) => this.sent.push(event),
      close: () => {
        this.closedByClient = true;
      },
    };
  };

  private get h(): SidebandHandlers {
    if (!this.handlers) throw new Error("sideband not connected");
    return this.handlers;
  }
  open(): void {
    this.h.onOpen();
  }
  emit(event: Record<string, unknown>): void {
    this.h.onEvent(event);
  }
  close(code = 1000, reason = ""): void {
    this.h.onClose(code, reason);
  }
  sentTypes(): string[] {
    return this.sent.map((e) => String(e.type));
  }
}

export const STUB_SUMMARY: CallSummary = {
  summary: "Stub summary.",
  callerIntent: "test",
  callerName: null,
  urgency: "normal",
  callbackRequested: false,
  callbackNumber: null,
  actionItems: [],
  language: "en",
  suspicious: false,
};

export function makeManager(configOverrides: Partial<Config> = {}) {
  const config = makeConfig(configOverrides);
  const store = new CallStore(null);
  const control = new FakeControl();
  const sideband = new FakeSideband();
  const summarized: CallRecord[] = [];
  const loopGuard = new LoopGuard(config.bounceWindowSec * 1000, config.maxDiversions);
  const manager = new CallManager({
    config,
    store,
    control,
    connectSideband: sideband.connector,
    summarize: async (record) => {
      summarized.push(record);
      return STUB_SUMMARY;
    },
    loopGuard,
    log: silentLog,
  });
  return { config, store, control, sideband, manager, summarized, loopGuard };
}

export function sipHeaders(from: string, to = "+918000000000", extra: SipHeader[] = []): SipHeader[] {
  return [
    { name: "From", value: `"Caller" <sip:${from}@trunk.example;user=phone>;tag=abc` },
    { name: "To", value: `<sip:${to}@sip.api.openai.com>` },
    { name: "Call-ID", value: "abc@trunk.example" },
    ...extra,
  ];
}
