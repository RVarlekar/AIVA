import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { Script } from "node:vm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { SeenIds } from "../src/webhook/seenIds.js";
import { signWebhook } from "../src/webhook/verify.js";
import { ADMIN_TOKEN, makeManager, silentLog, WEBHOOK_SECRET } from "./helpers.js";

let server: Server;
let base: string;
let ctx: ReturnType<typeof makeManager>;

beforeEach(async () => {
  ctx = makeManager();
  const app = createApp({ config: ctx.config, store: ctx.store, manager: ctx.manager, seen: new SeenIds(), log: silentLog });
  server = app.listen(0);
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const incomingEvent = (callId: string, type = "realtime.call.incoming") =>
  JSON.stringify({
    object: "event",
    id: `evt_${callId}`,
    type,
    created_at: 1750287018,
    data: {
      call_id: callId,
      sip_headers: [
        { name: "From", value: "sip:+919876543210@trunk.example" },
        { name: "To", value: "sip:+918000000000@sip.example.com" },
      ],
    },
  });

async function postWebhook(body: string, webhookId: string, secret = WEBHOOK_SECRET) {
  return fetch(`${base}/webhooks/openai`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...signWebhook(Buffer.from(body), secret, webhookId) },
    body,
  });
}

const until = async (check: () => boolean) => {
  for (let i = 0; i < 50 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("POST /webhooks/openai", () => {
  it("accepts a signed incoming-call event and answers the call", async () => {
    const res = await postWebhook(incomingEvent("rtc_a"), "wh_1");
    expect(res.status).toBe(200);
    await until(() => ctx.control.calls.length > 0);
    expect(ctx.control.calls[0]).toMatchObject({ verb: "accept", callId: "rtc_a" });
    expect(ctx.store.get("rtc_a")?.from).toBe("+919876543210");
  });

  it("rejects a bad signature without touching the call", async () => {
    const res = await postWebhook(incomingEvent("rtc_b"), "wh_2", `whsec_${Buffer.alloc(32, 7).toString("base64")}`);
    expect(res.status).toBe(400);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.control.calls).toHaveLength(0);
  });

  it("processes a redelivered webhook once", async () => {
    const body = incomingEvent("rtc_c");
    expect((await postWebhook(body, "wh_3")).status).toBe(200);
    const second = await postWebhook(body, "wh_3");
    expect(await second.json()).toEqual({ ok: true, duplicate: true });
    await until(() => ctx.control.calls.length > 0);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.control.verbs()).toEqual(["accept"]);
  });

  it("acknowledges but ignores Live API events", async () => {
    const res = await postWebhook(incomingEvent("live_1", "live.transport.incoming"), "wh_4");
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 30));
    expect(ctx.control.calls).toHaveLength(0);
  });
});

describe("admin API", () => {
  const auth = { Authorization: `Bearer ${ADMIN_TOKEN}` };

  it("requires the admin token", async () => {
    expect((await fetch(`${base}/api/calls`)).status).toBe(401);
    expect((await fetch(`${base}/api/calls`, { headers: { Authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await fetch(`${base}/api/calls/x/hangup`, { method: "POST" })).status).toBe(401);
  });

  it("lists calls without transcripts and returns one call in full", async () => {
    await ctx.manager.handleIncoming("rtc_d", []);
    const list = (await (await fetch(`${base}/api/calls`, { headers: auth })).json()) as Record<string, unknown>[];
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: "rtc_d", active: true, transcriptLength: 0 });
    expect(list[0]).not.toHaveProperty("transcript");

    const one = await (await fetch(`${base}/api/calls/rtc_d`, { headers: auth })).json();
    expect(one).toMatchObject({ id: "rtc_d", transcript: [], active: true });
  });

  it("returns 404 for an unknown call takeover", async () => {
    const res = await fetch(`${base}/api/calls/missing/takeover`, { method: "POST", headers: auth });
    expect(res.status).toBe(404);
  });

  it("streams call updates over server-sent events", async () => {
    const controller = new AbortController();
    const res = await fetch(`${base}/api/events`, { headers: auth, signal: controller.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    // Read the connect comment, then trigger an update.
    text += decoder.decode((await reader.read()).value);
    await ctx.manager.handleIncoming("rtc_e", []);
    while (!text.includes("event: call")) text += decoder.decode((await reader.read()).value);
    controller.abort();
    expect(text).toContain('"id":"rtc_e"');
  });

  it("serves the viewer page without a token", async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("AIVA Call Monitor");
  });

  it("ships a viewer script that parses", () => {
    const html = readFileSync(new URL("../public/index.html", import.meta.url), "utf8");
    const script = html.match(/<script>([\s\S]*)<\/script>/)?.[1];
    expect(script).toBeTruthy();
    expect(() => new Script(script as string)).not.toThrow();
  });
});
