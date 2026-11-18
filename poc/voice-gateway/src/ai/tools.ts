import { z } from "zod";
import type { Urgency } from "../calls/types.js";

/**
 * Tools for the caller-facing AI. Deliberately minimal: none of them returns
 * anything about the owner, so a manipulative caller has nothing to extract.
 */

const CREATE_CALLBACK_TASK = {
  type: "function",
  name: "create_callback_task",
  description:
    "Save the caller's message for the owner. Call it once you know why they called; call it again only if they add something important.",
  parameters: {
    type: "object",
    properties: {
      caller_name: { type: "string", description: "The caller's name as they gave it. Omit if they didn't say." },
      reason: {
        type: "string",
        description: "Why they called and what they want, in one or two sentences, in English.",
      },
      callback_number: {
        type: "string",
        description: "A callback number, only if the caller gave one different from the number they are calling from.",
      },
      urgency: {
        type: "string",
        enum: ["low", "normal", "high"],
        description: "high = time-sensitive, an emergency, or the caller says it is urgent.",
      },
      best_time: { type: "string", description: "When the caller wants a call back, if they said." },
    },
    required: ["reason", "urgency"],
    additionalProperties: false,
  },
} as const;

const REQUEST_HUMAN_TRANSFER = {
  type: "function",
  name: "request_human_transfer",
  description:
    "Notify the owner that the caller wants to speak to them directly. The owner decides whether to pick up; keep taking the message meanwhile.",
  parameters: {
    type: "object",
    properties: {
      reason: { type: "string", description: "Why the caller needs the owner now, in one sentence, in English." },
    },
    required: ["reason"],
    additionalProperties: false,
  },
} as const;

const END_CALL = {
  type: "function",
  name: "end_call",
  description: "Hang up. Say a short goodbye to the caller before calling this.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
} as const;

export function toolDefinitions(options: { takeoverAvailable: boolean }): readonly object[] {
  return options.takeoverAvailable
    ? [CREATE_CALLBACK_TASK, REQUEST_HUMAN_TRANSFER, END_CALL]
    : [CREATE_CALLBACK_TASK, END_CALL];
}

const requiredText = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .transform((s) => s.slice(0, max));

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .nullish()
    .transform((s) => (s ? s.slice(0, max) : null));

const callbackTaskArgs = z.object({
  caller_name: optionalText(100),
  reason: requiredText(500),
  callback_number: optionalText(32),
  urgency: z.enum(["low", "normal", "high"]).catch("normal"),
  best_time: optionalText(100),
});

const transferArgs = z.object({ reason: requiredText(300) });

export interface CallbackTaskArgs {
  callerName: string | null;
  reason: string;
  callbackNumber: string | null;
  urgency: Urgency;
  bestTime: string | null;
}

export type ParsedToolCall =
  | { ok: true; tool: "create_callback_task"; args: CallbackTaskArgs }
  | { ok: true; tool: "request_human_transfer"; args: { reason: string } }
  | { ok: true; tool: "end_call" }
  | { ok: false; error: string };

function describe(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`).join("; ");
}

export function parseToolCall(name: string, rawArguments: string): ParsedToolCall {
  let args: unknown;
  try {
    args = rawArguments.trim() ? JSON.parse(rawArguments) : {};
  } catch {
    return { ok: false, error: "arguments_not_json" };
  }

  switch (name) {
    case "create_callback_task": {
      const result = callbackTaskArgs.safeParse(args);
      if (!result.success) return { ok: false, error: `invalid_arguments: ${describe(result.error)}` };
      const a = result.data;
      return {
        ok: true,
        tool: "create_callback_task",
        args: {
          callerName: a.caller_name,
          reason: a.reason,
          callbackNumber: a.callback_number,
          urgency: a.urgency,
          bestTime: a.best_time,
        },
      };
    }
    case "request_human_transfer": {
      const result = transferArgs.safeParse(args);
      if (!result.success) return { ok: false, error: `invalid_arguments: ${describe(result.error)}` };
      return { ok: true, tool: "request_human_transfer", args: { reason: result.data.reason } };
    }
    case "end_call":
      return { ok: true, tool: "end_call" };
    default:
      return { ok: false, error: `unknown_tool: ${name}` };
  }
}
