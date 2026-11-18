/**
 * Call control for OpenAI's Realtime SIP API (/v1/realtime/calls/{call_id}/...).
 * Endpoints confirmed against OpenAI's SIP guide on 2026-11-18. The newer Live
 * API (/v1/live/sessions/{id}/...) has the same four verbs; a second
 * implementation of this interface is all the switch needs on this side.
 */
export interface CallControl {
  accept(callId: string, session: Record<string, unknown>): Promise<void>;
  reject(callId: string, statusCode?: number): Promise<void>;
  refer(callId: string, targetUri: string): Promise<void>;
  hangup(callId: string): Promise<void>;
}

export class OpenAIRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export class OpenAIRealtimeCallControl implements CallControl {
  constructor(
    private readonly apiBase: string,
    private readonly apiKey: string,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  accept(callId: string, session: Record<string, unknown>): Promise<void> {
    return this.post(callId, "accept", session);
  }

  reject(callId: string, statusCode = 486): Promise<void> {
    return this.post(callId, "reject", { status_code: statusCode });
  }

  refer(callId: string, targetUri: string): Promise<void> {
    return this.post(callId, "refer", { target_uri: targetUri });
  }

  hangup(callId: string): Promise<void> {
    return this.post(callId, "hangup");
  }

  private async post(callId: string, verb: string, body?: unknown): Promise<void> {
    const path = `/realtime/calls/${encodeURIComponent(callId)}/${verb}`;
    const response = await this.fetchFn(`${this.apiBase}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => "");
      throw new OpenAIRequestError(
        `POST ${path} failed with ${response.status}: ${detail.slice(0, 500)}`,
        response.status,
      );
    }
  }
}
