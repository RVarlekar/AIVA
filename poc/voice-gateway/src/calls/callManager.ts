import { buildAcceptSession } from "../ai/session.js";
import { parseToolCall } from "../ai/tools.js";
import type { Config } from "../config.js";
import { estimateCost } from "../cost.js";
import type { CallControl } from "../openai/callControl.js";
import { normalizeRealtimeEvent, type FunctionCall, type GatewayEvent } from "../openai/realtimeEvents.js";
import type { SidebandConnection, SidebandConnector } from "../openai/sideband.js";
import type { LoopGuard } from "./loopGuard.js";
import { countHops, extractNumber, headerValues, parseDiversions, type SipHeader } from "./sip.js";
import type { CallStore } from "./store.js";
import { TERMINAL_STATUSES, type CallRecord, type CallSummary, type Speaker } from "./types.js";

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface CallManagerDeps {
  config: Config;
  store: CallStore;
  control: CallControl;
  connectSideband: SidebandConnector;
  summarize: (record: CallRecord) => Promise<CallSummary>;
  loopGuard: LoopGuard;
  log: Logger;
  now?: () => Date;
}

export type ActionResult = { ok: true } | { ok: false; status: number; error: string };

interface ActiveCall {
  connection: SidebandConnection | null;
  takeoverAvailable: boolean;
  /** We asked OpenAI to hang up; the socket close that follows is expected. */
  ending: boolean;
  /** A takeover (REFER) is announced or in flight. */
  transferring: boolean;
  handledToolCalls: Set<string>;
  timers: ReturnType<typeof setTimeout>[];
}

interface ToolOutcome {
  output: Record<string, unknown>;
  next: "respond" | "end";
}

const MAX_TASKS_PER_CALL = 5;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function upsertTranscript(
  record: CallRecord,
  id: string,
  speaker: Speaker,
  text: string,
  pending: boolean,
  now: Date,
): void {
  const index = record.transcript.findIndex((e) => e.id === id);
  if (!pending && text === "") {
    // Noise the transcriber turned into nothing: drop the placeholder.
    if (index >= 0) record.transcript.splice(index, 1);
    return;
  }
  const existing = index >= 0 ? record.transcript[index] : undefined;
  if (existing) {
    existing.text = text;
    existing.pending = pending;
  } else {
    record.transcript.push({ id, speaker, text, pending, at: now.toISOString() });
  }
}

/**
 * Runs each call from the incoming webhook to the summary:
 * accept -> attach sideband -> greet -> transcript + tools -> hang up or
 * transfer -> cost -> summary.
 */
export class CallManager {
  private readonly active = new Map<string, ActiveCall>();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly deps: CallManagerDeps) {}

  isActive(callId: string): boolean {
    return this.active.has(callId);
  }

  /** Waits for background work (end-of-call processing, summaries). Used by tests and shutdown. */
  async settle(): Promise<void> {
    while (this.pending.size > 0) await Promise.allSettled([...this.pending]);
  }

  async handleIncoming(callId: string, sipHeaders: readonly SipHeader[]): Promise<void> {
    const { store, config, control, loopGuard, log } = this.deps;
    if (store.has(callId)) {
      log.info(`call ${callId}: duplicate incoming event ignored`);
      return;
    }

    const from = extractNumber(headerValues(sipHeaders, "From")[0]);
    const to = extractNumber(headerValues(sipHeaders, "To")[0]);
    const hops = countHops(sipHeaders);
    const verdict = loopGuard.check({ from, to, hops }, this.now().getTime());
    store.create(
      {
        id: callId,
        status: "RINGING",
        from,
        to,
        diversions: parseDiversions(sipHeaders),
        hops,
        bounced: verdict.bounced,
        bounceReason: verdict.reason,
      },
      this.now(),
    );
    log.info(
      `call ${callId}: incoming from ${from ?? "unknown"}` + (verdict.bounced ? ` (bounce: ${verdict.reason})` : ""),
    );

    const takeoverAvailable = config.takeoverTargetUri !== null && !verdict.bounced;
    try {
      await control.accept(callId, buildAcceptSession(config, { takeoverAvailable, bounced: verdict.bounced }));
    } catch (error) {
      this.fail(callId, `accept failed: ${errorText(error)}`);
      return;
    }
    store.update(callId, (r) => {
      r.status = "CONNECTED";
      r.connectedAt = this.now().toISOString();
    });
    this.attach(callId, takeoverAvailable);
  }

  /** Owner pressed "Take over": announce, then transfer the caller to TAKEOVER_TARGET_URI. */
  async takeover(callId: string): Promise<ActionResult> {
    const { config, store, control, loopGuard, log } = this.deps;
    const record = store.get(callId);
    if (!record) return { ok: false, status: 404, error: "Unknown call." };
    const call = this.active.get(callId);
    if (!call || call.ending) return { ok: false, status: 409, error: "This call isn't active." };
    if (!config.takeoverTargetUri) return { ok: false, status: 400, error: "TAKEOVER_TARGET_URI isn't set." };
    if (record.bounced) {
      return {
        ok: false,
        status: 409,
        error: `Takeover is off for this call because ${record.bounceReason}. Transferring again could loop the caller.`,
      };
    }
    if (call.transferring) return { ok: false, status: 409, error: "A takeover is already in progress." };

    call.transferring = true;
    store.update(callId, (r) => {
      r.status = "TRANSFER_REQUESTED";
    });
    call.connection?.send({
      type: "response.create",
      response: {
        instructions: `In one short sentence, in the language you are speaking, tell the caller you are connecting them to ${config.ownerName} now.`,
        tool_choice: "none",
      },
    });
    await delay(config.takeoverAnnounceMs);

    if (!this.active.has(callId) || call.ending) {
      call.transferring = false;
      return { ok: false, status: 409, error: "The call ended before it could be transferred." };
    }

    // Record before the REFER so a fast bounce is already recognised.
    loopGuard.recordReferral(record.from, this.now().getTime());
    try {
      await control.refer(callId, config.takeoverTargetUri);
    } catch (error) {
      call.transferring = false;
      store.update(callId, (r) => {
        r.status = "AI_ACTIVE";
        r.errors.push(`refer: ${errorText(error)}`);
      });
      call.connection?.send({
        type: "response.create",
        response: {
          instructions: `Tell the caller you couldn't connect them to ${config.ownerName} right now, and offer to take a message.`,
        },
      });
      return { ok: false, status: 502, error: `Transfer failed: ${errorText(error)}` };
    }

    store.update(callId, (r) => {
      r.status = "TRANSFERRED";
      r.endReason = `transferred to ${config.ownerName}`;
    });
    log.info(`call ${callId}: transferred to ${config.takeoverTargetUri}`);
    return { ok: true };
  }

  async hangup(callId: string, reason = "hung up from the viewer"): Promise<ActionResult> {
    const call = this.active.get(callId);
    if (!call) return { ok: false, status: 409, error: "This call isn't active." };
    if (call.ending) return { ok: true };
    call.ending = true;
    this.deps.store.update(callId, (r) => {
      r.endReason ??= reason;
    });
    try {
      await this.deps.control.hangup(callId);
      return { ok: true };
    } catch (error) {
      call.ending = false;
      this.deps.log.warn(`call ${callId}: hangup failed: ${errorText(error)}`);
      this.deps.store.update(callId, (r) => {
        r.errors.push(`hangup: ${errorText(error)}`);
      });
      return { ok: false, status: 502, error: `Hangup failed: ${errorText(error)}` };
    }
  }

  /** Hangs up every active call, so none keeps running unmonitored after the gateway stops. */
  async shutdown(): Promise<void> {
    await Promise.allSettled([...this.active.keys()].map((id) => this.hangup(id, "gateway shutting down")));
    await this.settle();
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  private track<T>(work: Promise<T>): void {
    this.pending.add(work);
    work
      .catch((error: unknown) => this.deps.log.error(`background task failed: ${errorText(error)}`))
      .finally(() => this.pending.delete(work));
  }

  private attach(callId: string, takeoverAvailable: boolean): void {
    const { store, log, config } = this.deps;
    const call: ActiveCall = {
      connection: null,
      takeoverAvailable,
      ending: false,
      transferring: false,
      handledToolCalls: new Set(),
      timers: [],
    };
    this.active.set(callId, call);

    call.connection = this.deps.connectSideband(callId, {
      onOpen: () => {
        store.update(callId, (r) => {
          if (r.status === "CONNECTED") r.status = "AI_ACTIVE";
        });
        // Ask the model to speak first: the greeting and recording notice.
        call.connection?.send({ type: "response.create" });
      },
      onEvent: (raw) => this.onEvent(callId, call, normalizeRealtimeEvent(raw)),
      onClose: (code, reason) =>
        this.track(this.finish(callId, `call ended (sideband closed ${code}${reason ? `: ${reason}` : ""})`)),
      onError: (error) => {
        log.warn(`call ${callId}: sideband error: ${error.message}`);
        store.update(callId, (r) => {
          r.errors.push(`sideband: ${error.message}`);
        });
      },
    });

    call.timers.push(
      setTimeout(() => {
        log.warn(`call ${callId}: reached MAX_CALL_SECONDS, hanging up`);
        this.track(this.hangup(callId, `reached the ${config.maxCallSeconds}s call limit`));
      }, config.maxCallSeconds * 1000),
    );
  }

  private onEvent(callId: string, call: ActiveCall, event: GatewayEvent): void {
    const { store, log } = this.deps;
    switch (event.kind) {
      case "caller_turn_committed":
        // Placeholder keeps the caller's turn in the right place; the text arrives later.
        store.update(callId, (r) => upsertTranscript(r, event.itemId, "caller", "", true, this.now()));
        break;
      case "caller_transcript":
        store.update(callId, (r) => {
          upsertTranscript(r, event.itemId, "caller", event.text, false, this.now());
          if (event.usage?.type === "tokens") {
            r.usage.transcriptionInTokens += event.usage.inputTokens;
            r.usage.transcriptionOutTokens += event.usage.outputTokens;
          } else if (event.usage?.type === "duration") {
            r.usage.transcriptionSeconds += event.usage.seconds;
          }
        });
        break;
      case "caller_transcript_failed":
        store.update(callId, (r) =>
          upsertTranscript(r, event.itemId, "caller", "[couldn't transcribe]", false, this.now()),
        );
        break;
      case "assistant_transcript":
        if (event.text) {
          store.update(callId, (r) => upsertTranscript(r, event.itemId, "assistant", event.text, false, this.now()));
        }
        break;
      case "response_done":
        store.update(callId, (r) => {
          r.usage.responses += 1;
          if (event.usage) {
            r.usage.audioInTokens += event.usage.audioIn;
            r.usage.textInTokens += event.usage.textIn;
            r.usage.cachedAudioInTokens += event.usage.cachedAudioIn;
            r.usage.cachedTextInTokens += event.usage.cachedTextIn;
            r.usage.audioOutTokens += event.usage.audioOut;
            r.usage.textOutTokens += event.usage.textOut;
          }
        });
        if (event.functionCalls.length > 0) this.runTools(callId, call, event.functionCalls);
        break;
      case "error":
        log.warn(`call ${callId}: realtime error: ${event.message}`);
        store.update(callId, (r) => {
          r.errors.push(`realtime: ${event.message}`);
        });
        break;
      case "ignored":
        break;
    }
  }

  private runTools(callId: string, call: ActiveCall, functionCalls: readonly FunctionCall[]): void {
    let respond = false;
    let end = false;
    for (const fc of functionCalls) {
      if (call.handledToolCalls.has(fc.callId)) continue;
      call.handledToolCalls.add(fc.callId);
      const outcome = this.runTool(callId, call, fc);
      call.connection?.send({
        type: "conversation.item.create",
        item: { type: "function_call_output", call_id: fc.callId, output: JSON.stringify(outcome.output) },
      });
      if (outcome.next === "end") end = true;
      else respond = true;
    }
    if (end) {
      // The model said goodbye before calling end_call; give the audio time to play out.
      call.timers.push(
        setTimeout(
          () => this.track(this.hangup(callId, "AIVA ended the call")),
          this.deps.config.endCallGraceMs,
        ),
      );
    } else if (respond) {
      call.connection?.send({ type: "response.create" });
    }
  }

  private runTool(callId: string, call: ActiveCall, fc: FunctionCall): ToolOutcome {
    const { store, config, log } = this.deps;
    const owner = config.ownerName;
    const parsed = parseToolCall(fc.name, fc.arguments);
    if (!parsed.ok) {
      log.warn(`call ${callId}: bad tool call ${fc.name}: ${parsed.error}`);
      return { output: { ok: false, error: parsed.error }, next: "respond" };
    }

    switch (parsed.tool) {
      case "create_callback_task": {
        if ((store.get(callId)?.tasks.length ?? 0) >= MAX_TASKS_PER_CALL) {
          return {
            output: { ok: false, error: "too_many_messages", instruction: "This caller's message is already saved." },
            next: "respond",
          };
        }
        store.update(callId, (r) => {
          r.tasks.push({ ...parsed.args, at: this.now().toISOString() });
        });
        log.info(`call ${callId}: message saved (${parsed.args.urgency})`);
        return {
          output: { ok: true, instruction: `Saved. Briefly confirm to the caller that ${owner} will get the message.` },
          next: "respond",
        };
      }
      case "request_human_transfer": {
        if (!call.takeoverAvailable) {
          return {
            output: {
              ok: false,
              error: "owner_unavailable",
              instruction: `Tell the caller ${owner} can't come to the phone right now, and take a message.`,
            },
            next: "respond",
          };
        }
        store.update(callId, (r) => {
          r.transferRequests.push({ reason: parsed.args.reason, at: this.now().toISOString() });
          if (!call.transferring) r.status = "TRANSFER_REQUESTED";
        });
        log.info(`call ${callId}: caller asked for ${owner}; waiting for Take over`);
        return {
          output: {
            ok: true,
            status: "owner_notified",
            instruction: `Tell the caller you've let ${owner} know. Keep taking their message; if ${owner} picks up, the call will be connected.`,
          },
          next: "respond",
        };
      }
      case "end_call":
        return { output: { ok: true }, next: "end" };
    }
  }

  private fail(callId: string, reason: string): void {
    this.deps.log.error(`call ${callId}: ${reason}`);
    this.deps.store.update(callId, (r) => {
      r.status = "FAILED";
      r.endedAt = this.now().toISOString();
      r.endReason = reason;
      r.errors.push(reason);
    });
  }

  private async finish(callId: string, why: string): Promise<void> {
    const call = this.active.get(callId);
    if (!call) return;
    this.active.delete(callId);
    for (const timer of call.timers) clearTimeout(timer);
    const { store, config, control, log } = this.deps;

    if (!call.ending && !call.transferring) {
      // The socket closed without us ending the call. Usually the caller hung up,
      // but if the socket merely dropped, the AI would carry on unmonitored, so
      // make sure the call is down. Fails harmlessly if it already is.
      await control.hangup(callId).catch(() => undefined);
    }

    const now = this.now();
    const record = store.update(callId, (r) => {
      if (!TERMINAL_STATUSES.has(r.status)) r.status = "COMPLETED";
      r.endedAt = now.toISOString();
      r.endReason ??= why;
      for (const entry of r.transcript) {
        if (entry.pending) {
          entry.pending = false;
          entry.text ||= "[no transcript]";
        }
      }
      const durationSec = r.connectedAt ? Math.max(0, Math.round((now.getTime() - Date.parse(r.connectedAt)) / 1000)) : 0;
      r.cost = estimateCost(r.usage, durationSec, config.rates);
    });
    if (!record) return;
    log.info(`call ${callId}: ${record.status.toLowerCase()} after ${record.cost?.durationSec ?? 0}s`);

    try {
      const summary = await this.deps.summarize(record);
      store.update(callId, (r) => {
        r.summary = summary;
      });
    } catch (error) {
      log.warn(`call ${callId}: summary failed: ${errorText(error)}`);
      store.update(callId, (r) => {
        r.summaryError = errorText(error);
      });
    }
  }
}
