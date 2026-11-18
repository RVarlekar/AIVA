import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verifies a webhook signed with the Standard Webhooks scheme, which OpenAI's
 * webhooks guide says it follows:
 *   signed content = "<webhook-id>.<webhook-timestamp>.<raw body>"
 *   signature      = base64(HMAC-SHA256(secret bytes, signed content))
 *   header         = space-separated "v1,<signature>" entries
 *   secret         = "whsec_" + base64(secret bytes)
 * test/verify.test.ts cross-checks this against the reference
 * `standardwebhooks` library.
 */

export class WebhookVerificationError extends Error {}

export interface WebhookHeaders {
  id: string | undefined;
  timestamp: string | undefined;
  signature: string | undefined;
}

export interface VerifyOptions {
  /** Maximum clock difference accepted, in seconds. Default 300. */
  toleranceSec?: number;
  nowSec?: number;
}

export function decodeSecret(secret: string): Buffer {
  const encoded = secret.startsWith("whsec_") ? secret.slice("whsec_".length) : secret;
  const bytes = Buffer.from(encoded, "base64");
  if (bytes.length === 0) {
    throw new Error("Webhook secret is empty or not base64.");
  }
  return bytes;
}

function sign(secret: Buffer, id: string, timestamp: string, body: Buffer): Buffer {
  return createHmac("sha256", secret)
    .update(`${id}.${timestamp}.`)
    .update(body)
    .digest();
}

export function verifyWebhook(
  rawBody: Buffer,
  headers: WebhookHeaders,
  secret: string,
  options: VerifyOptions = {},
): void {
  const { id, timestamp, signature } = headers;
  if (!id || !timestamp || !signature) {
    throw new WebhookVerificationError("Missing webhook-id, webhook-timestamp or webhook-signature header.");
  }
  if (!/^\d+$/.test(timestamp)) {
    throw new WebhookVerificationError("Invalid webhook-timestamp.");
  }
  const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = options.toleranceSec ?? 300;
  if (Math.abs(nowSec - Number(timestamp)) > toleranceSec) {
    throw new WebhookVerificationError("webhook-timestamp is outside the allowed tolerance.");
  }

  const expected = sign(decodeSecret(secret), id, timestamp, rawBody);
  for (const entry of signature.split(" ")) {
    const comma = entry.indexOf(",");
    if (comma < 0 || entry.slice(0, comma) !== "v1") continue;
    const given = Buffer.from(entry.slice(comma + 1), "base64");
    if (given.length === expected.length && timingSafeEqual(given, expected)) return;
  }
  throw new WebhookVerificationError("No matching webhook signature.");
}

/** Produces a valid header set for a body. Used by tests and the local simulator. */
export function signWebhook(
  rawBody: Buffer,
  secret: string,
  id: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): Record<"webhook-id" | "webhook-timestamp" | "webhook-signature", string> {
  const timestamp = String(timestampSec);
  const sig = sign(decodeSecret(secret), id, timestamp, rawBody).toString("base64");
  return { "webhook-id": id, "webhook-timestamp": timestamp, "webhook-signature": `v1,${sig}` };
}
