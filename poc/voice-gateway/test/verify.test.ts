import { randomBytes } from "node:crypto";
import { Webhook } from "standardwebhooks";
import { describe, expect, it } from "vitest";
import { signWebhook, verifyWebhook, WebhookVerificationError } from "../src/webhook/verify.js";

const secret = `whsec_${randomBytes(32).toString("base64")}`;
const body = Buffer.from(JSON.stringify({ type: "realtime.call.incoming", data: { call_id: "rtc_1" } }));
const now = Math.floor(Date.now() / 1000);

const headersOf = (h: Record<string, string>) => ({
  id: h["webhook-id"],
  timestamp: h["webhook-timestamp"],
  signature: h["webhook-signature"],
});

describe("verifyWebhook", () => {
  it("accepts a signature made by the reference Standard Webhooks library", () => {
    const signature = new Webhook(secret).sign("msg_1", new Date(now * 1000), body.toString());
    expect(() =>
      verifyWebhook(body, { id: "msg_1", timestamp: String(now), signature }, secret, { nowSec: now }),
    ).not.toThrow();
  });

  it("produces signatures the reference library accepts", () => {
    const headers = signWebhook(body, secret, "msg_2");
    expect(() => new Webhook(secret).verify(body.toString(), headers)).not.toThrow();
  });

  it("rejects a tampered body", () => {
    const headers = signWebhook(body, secret, "msg_3", now);
    const tampered = Buffer.from(body.toString().replace("rtc_1", "rtc_2"));
    expect(() => verifyWebhook(tampered, headersOf(headers), secret, { nowSec: now })).toThrow(
      WebhookVerificationError,
    );
  });

  it("rejects a signature made with another secret", () => {
    const other = `whsec_${randomBytes(32).toString("base64")}`;
    const headers = signWebhook(body, other, "msg_4", now);
    expect(() => verifyWebhook(body, headersOf(headers), secret, { nowSec: now })).toThrow(/No matching/);
  });

  it("rejects a reused id with a different timestamp (replay with forged time)", () => {
    const headers = signWebhook(body, secret, "msg_5", now);
    expect(() =>
      verifyWebhook(body, { ...headersOf(headers), timestamp: String(now + 1) }, secret, { nowSec: now }),
    ).toThrow(WebhookVerificationError);
  });

  it("rejects timestamps outside the tolerance", () => {
    const headers = signWebhook(body, secret, "msg_6", now - 301);
    expect(() => verifyWebhook(body, headersOf(headers), secret, { nowSec: now })).toThrow(/tolerance/);
  });

  it("accepts any valid entry in a space-separated signature list", () => {
    const good = signWebhook(body, secret, "msg_7", now)["webhook-signature"];
    const signature = `v1,${Buffer.alloc(32).toString("base64")} ${good}`;
    expect(() =>
      verifyWebhook(body, { id: "msg_7", timestamp: String(now), signature }, secret, { nowSec: now }),
    ).not.toThrow();
  });

  it("rejects missing headers", () => {
    expect(() =>
      verifyWebhook(body, { id: undefined, timestamp: String(now), signature: "v1,x" }, secret),
    ).toThrow(/Missing/);
  });
});
