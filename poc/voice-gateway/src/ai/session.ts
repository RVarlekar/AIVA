import type { Config } from "../config.js";
import { buildInstructions } from "./instructions.js";
import { toolDefinitions } from "./tools.js";

/**
 * Session config sent with POST /realtime/calls/{id}/accept (Realtime GA shape).
 * No audio format: SIP negotiates it.
 */
export function buildAcceptSession(
  config: Pick<Config, "realtimeModel" | "transcribeModel" | "voice" | "ownerName">,
  options: { takeoverAvailable: boolean; bounced: boolean },
): Record<string, unknown> {
  return {
    type: "realtime",
    model: config.realtimeModel,
    instructions: buildInstructions({
      ownerName: config.ownerName,
      takeoverAvailable: options.takeoverAvailable,
      bounced: options.bounced,
    }),
    audio: {
      input: {
        transcription: {
          model: config.transcribeModel,
          prompt: "Phone call in English, Hindi, or a mix of both (Hinglish).",
        },
      },
      output: { voice: config.voice },
    },
    tools: toolDefinitions({ takeoverAvailable: options.takeoverAvailable }),
    tool_choice: "auto",
  };
}
