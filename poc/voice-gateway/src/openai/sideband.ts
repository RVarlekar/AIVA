import WebSocket from "ws";

export interface SidebandHandlers {
  onOpen(): void;
  onEvent(event: unknown): void;
  onClose(code: number, reason: string): void;
  onError(error: Error): void;
}

export interface SidebandConnection {
  send(event: Record<string, unknown>): void;
  close(): void;
}

/** Opens the server-side ("sideband") WebSocket for an accepted call. */
export type SidebandConnector = (callId: string, handlers: SidebandHandlers) => SidebandConnection;

/**
 * Realtime SIP sideband: wss://api.openai.com/v1/realtime?call_id=<id>, with the
 * API key as a Bearer token. Events sent before the socket opens are queued.
 */
export function openAIRealtimeSideband(wsBase: string, apiKey: string): SidebandConnector {
  return (callId, handlers) => {
    const url = `${wsBase}?call_id=${encodeURIComponent(callId)}`;
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    const queue: string[] = [];

    socket.on("open", () => {
      for (const message of queue.splice(0)) socket.send(message);
      handlers.onOpen();
    });
    socket.on("message", (data) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        return;
      }
      handlers.onEvent(parsed);
    });
    socket.on("close", (code, reason) => handlers.onClose(code, reason.toString()));
    socket.on("error", (error) => handlers.onError(error));

    return {
      send(event) {
        const message = JSON.stringify(event);
        if (socket.readyState === WebSocket.OPEN) socket.send(message);
        else if (socket.readyState === WebSocket.CONNECTING) queue.push(message);
      },
      close() {
        socket.close();
      },
    };
  };
}
