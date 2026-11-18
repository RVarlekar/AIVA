import { timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { type RequestHandler } from "express";
import { z } from "zod";
import type { CallManager, Logger } from "./calls/callManager.js";
import type { CallStore } from "./calls/store.js";
import type { CallRecord } from "./calls/types.js";
import type { Config } from "./config.js";
import type { SeenIds } from "./webhook/seenIds.js";
import { verifyWebhook } from "./webhook/verify.js";

export interface AppDeps {
  config: Pick<Config, "openaiWebhookSecret" | "adminToken">;
  store: CallStore;
  manager: CallManager;
  seen: SeenIds;
  log: Logger;
}

const sipHeader = z.object({ name: z.string(), value: z.string() });

const realtimeCallIncoming = z.object({
  type: z.literal("realtime.call.incoming"),
  data: z.object({
    call_id: z.string().min(1).max(256),
    sip_headers: z.array(sipHeader).max(200).optional(),
  }),
});

const LIVE_API_EVENTS = new Set(["live.transport.incoming", "live.call.incoming"]);

function requireAdmin(token: string): RequestHandler {
  const expected = Buffer.from(token);
  return (req, res, next) => {
    const header = req.header("authorization") ?? "";
    const given = Buffer.from(header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "");
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      res.status(401).json({ error: "Unauthorized." });
      return;
    }
    next();
  };
}

/** List view: everything except the long transcript. */
function listItem(record: CallRecord, active: boolean) {
  const { transcript, ...rest } = record;
  return { ...rest, active, transcriptLength: transcript.length };
}

export function createApp({ config, store, manager, seen, log }: AppDeps): express.Express {
  const app = express();
  app.disable("x-powered-by");

  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });

  // OpenAI webhooks. The raw body is needed to check the signature.
  app.post("/webhooks/openai", express.raw({ type: () => true, limit: "1mb" }), (req, res) => {
    const body: Buffer = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const webhookId = req.header("webhook-id");
    try {
      verifyWebhook(
        body,
        { id: webhookId, timestamp: req.header("webhook-timestamp"), signature: req.header("webhook-signature") },
        config.openaiWebhookSecret,
      );
    } catch (error) {
      log.warn(`webhook rejected: ${error instanceof Error ? error.message : String(error)}`);
      res.status(400).json({ error: "Invalid signature." });
      return;
    }
    if (!seen.markIfNew(webhookId as string)) {
      res.json({ ok: true, duplicate: true });
      return;
    }

    let event: unknown;
    try {
      event = JSON.parse(body.toString("utf8"));
    } catch {
      res.status(400).json({ error: "Body is not JSON." });
      return;
    }
    const type = (event as { type?: unknown } | null)?.type;
    const incoming = realtimeCallIncoming.safeParse(event);

    // Acknowledge first; answering the call happens in the background.
    res.json({ ok: true });

    if (incoming.success) {
      manager
        .handleIncoming(incoming.data.data.call_id, incoming.data.data.sip_headers ?? [])
        .catch((error: unknown) =>
          log.error(`incoming call failed: ${error instanceof Error ? error.message : String(error)}`),
        );
    } else if (typeof type === "string" && LIVE_API_EVENTS.has(type)) {
      log.warn(
        `received ${type}: this POC handles the Realtime SIP API only. Subscribe the webhook to realtime.call.incoming.`,
      );
    } else if (type === "realtime.call.incoming") {
      log.warn("received a realtime.call.incoming event with an unexpected shape; ignored");
    } else {
      log.info(`ignored webhook event ${String(type)}`);
    }
  });

  // Admin API for the viewer. Everything under /api needs ADMIN_TOKEN.
  const api = express.Router();
  api.use(requireAdmin(config.adminToken));

  api.get("/calls", (_req, res) => {
    res.json(store.list().map((r) => listItem(r, manager.isActive(r.id))));
  });

  api.get("/calls/:id", (req, res) => {
    const record = store.get(req.params.id);
    if (!record) {
      res.status(404).json({ error: "Unknown call." });
      return;
    }
    res.json({ ...record, active: manager.isActive(record.id) });
  });

  api.post("/calls/:id/takeover", async (req, res) => {
    const result = await manager.takeover(req.params.id);
    if (result.ok) res.json({ ok: true });
    else res.status(result.status).json({ error: result.error });
  });

  api.post("/calls/:id/hangup", async (req, res) => {
    const result = await manager.hangup(req.params.id);
    if (result.ok) res.json({ ok: true });
    else res.status(result.status).json({ error: result.error });
  });

  // Server-sent events: one "call" event with the full record per change.
  api.get("/events", (req, res) => {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    const onUpdate = (record: CallRecord) => {
      res.write(`event: call\ndata: ${JSON.stringify({ ...record, active: manager.isActive(record.id) })}\n\n`);
    };
    store.on("updated", onUpdate);
    const keepAlive = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    res.write(": connected\n\n");
    req.on("close", () => {
      clearInterval(keepAlive);
      store.off("updated", onUpdate);
    });
  });

  app.use("/api", api);
  app.use(express.static(fileURLToPath(new URL("../public", import.meta.url)), { index: "index.html" }));

  return app;
}
