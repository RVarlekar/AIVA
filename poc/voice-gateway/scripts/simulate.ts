/**
 * End-to-end simulation with no OpenAI account and no phone.
 *
 * Starts the real gateway (real HTTP call control, real WebSocket sideband,
 * real webhook verification) against a local mock of OpenAI's Realtime SIP API,
 * sends a signed incoming-call webhook, and plays a scripted Hinglish call.
 *
 *   npm run sim              one paced call; the viewer stays up on http://localhost:8787
 *   npm run sim -- --once    a fast call, prints a pass/fail check, exits
 *
 * Optional env: SIM_GATEWAY_PORT (8787), SIM_MOCK_PORT (8790), SIM_ADMIN_TOKEN,
 * and any RATE_USD_* variables to see a priced cost estimate.
 */
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { WebSocketServer } from "ws";
import type { CallRecord } from "../src/calls/types.js";
import { loadConfig } from "../src/config.js";
import { consoleLogger, startGateway } from "../src/server.js";
import { signWebhook } from "../src/webhook/verify.js";

type Json = Record<string, unknown>;

const once = process.argv.includes("--once");
const pace = once ? 0.05 : 1;
const GATEWAY_PORT = Number(process.env.SIM_GATEWAY_PORT ?? 8787);
const MOCK_PORT = Number(process.env.SIM_MOCK_PORT ?? 8790);
const API_KEY = `sk-sim-${randomBytes(8).toString("hex")}`;
const WEBHOOK_SECRET = `whsec_${randomBytes(32).toString("base64")}`;
const ADMIN_TOKEN = process.env.SIM_ADMIN_TOKEN ?? `sim-${randomBytes(18).toString("base64url")}`;
const CALL_ID = `rtc_sim_${Date.now().toString(36)}`;

const mockLog = consoleLogger("[mock-openai] ");
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms * pace));

// ---------------------------------------------------------------- mock OpenAI

const control: { verb: string; callId: string; body: Json | null }[] = [];
const sockets = new Map<string, import("ws").WebSocket>();

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

const SIM_SUMMARY = {
  summary:
    "Ravi from a courier company called about delivering a parcel. He plans to come at 5 pm today, or tomorrow morning if nobody is home.",
  caller_intent: "parcel delivery",
  caller_name: "Ravi",
  urgency: "normal",
  callback_requested: false,
  callback_number: null,
  action_items: ["Be home at 5 pm for the parcel, or expect it tomorrow morning"],
  language: "mixed",
  suspicious: false,
};

const mock = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${API_KEY}`) {
    res.writeHead(401).end(JSON.stringify({ error: { message: "invalid api key" } }));
    return;
  }
  const raw = await readBody(req);
  const path = new URL(req.url ?? "/", "http://mock").pathname;
  const call = path.match(/^\/v1\/realtime\/calls\/([^/]+)\/(accept|reject|refer|hangup)$/);
  if (req.method === "POST" && call) {
    const [, callId = "", verb = ""] = call;
    control.push({ verb, callId, body: raw ? (JSON.parse(raw) as Json) : null });
    mockLog.info(`${verb} ${callId}`);
    if (verb === "hangup" || verb === "refer") setTimeout(() => sockets.get(callId)?.close(1000, verb), 50);
    res.writeHead(200).end();
    return;
  }
  if (req.method === "POST" && path === "/v1/responses") {
    mockLog.info("responses (summary)");
    const output = [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(SIM_SUMMARY) }] }];
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ output }));
    return;
  }
  res.writeHead(404).end();
});

const wss = new WebSocketServer({
  server: mock,
  path: "/v1/realtime",
  verifyClient: (info: { req: IncomingMessage }) => info.req.headers.authorization === `Bearer ${API_KEY}`,
});

const usage = (audioIn: number, textIn: number, audioOut: number, textOut: number) => ({
  input_tokens: audioIn + textIn,
  output_tokens: audioOut + textOut,
  input_token_details: {
    audio_tokens: audioIn,
    text_tokens: textIn,
    cached_tokens: Math.round(textIn * 0.6),
    cached_tokens_details: { audio_tokens: 0, text_tokens: Math.round(textIn * 0.6) },
  },
  output_token_details: { audio_tokens: audioOut, text_tokens: textOut },
});

wss.on("connection", (ws, req) => {
  const callId = new URL(req.url ?? "/", "http://mock").searchParams.get("call_id") ?? "";
  sockets.set(callId, ws);
  mockLog.info(`sideband attached for ${callId}`);

  const inbox: Json[] = [];
  let wake: (() => void) | null = null;
  ws.on("message", (data) => {
    inbox.push(JSON.parse(data.toString()) as Json);
    wake?.();
  });
  const next = async (type: string): Promise<Json> => {
    for (;;) {
      const index = inbox.findIndex((e) => e.type === type);
      if (index >= 0) return inbox.splice(index, 1)[0] as Json;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  };
  const send = (event: Json) => {
    if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(event));
  };

  let turn = 0;
  const aivaSays = async (text: string, functionCall?: Json) => {
    const itemId = `item_a${turn++}`;
    await sleep(700);
    send({ type: "response.output_audio_transcript.done", item_id: itemId, output_index: 0, content_index: 0, transcript: text });
    send({
      type: "response.done",
      response: {
        status: "completed",
        output: [{ type: "message", id: itemId }, ...(functionCall ? [functionCall] : [])],
        usage: usage(120 * turn, 900 + 150 * turn, 160, 40),
      },
    });
  };
  const callerSays = async (text: string) => {
    const itemId = `item_c${turn++}`;
    await sleep(1800);
    send({ type: "input_audio_buffer.committed", item_id: itemId, previous_item_id: null });
    await sleep(600);
    send({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: itemId,
      content_index: 0,
      transcript: text,
      usage: { type: "tokens", input_tokens: 60, output_tokens: 18, total_tokens: 78 },
    });
  };

  void (async () => {
    await next("response.create"); // the gateway asks for the greeting
    await aivaSays("Namaste! I'm Asha's AI assistant. This call is recorded and transcribed. How can I help?");
    await callerSays("Namaste ji, main Ravi bol raha hoon, courier se. Asha ji ka parcel deliver karna tha.");
    await aivaSays("Ji Ravi ji, namaste. Asha abhi phone nahi utha sakti. Parcel ke baare mein kya message dena hai?");
    await callerSays("Main aaj shaam paanch baje aaunga. Agar ghar pe koi nahi hoga to kal subah. Please unhe bata dijiye.");
    await aivaSays("Theek hai, main yeh message save kar rahi hoon.", {
      type: "function_call",
      call_id: "call_task_1",
      name: "create_callback_task",
      arguments: JSON.stringify({
        caller_name: "Ravi (courier)",
        reason: "Parcel delivery at 5 pm today; if nobody is home, tomorrow morning.",
        urgency: "normal",
        best_time: "Before 5 pm today",
      }),
    });
    const taskOutput = await next("conversation.item.create");
    mockLog.info(`tool result: ${JSON.stringify((taskOutput.item as Json).output)}`);
    await next("response.create");
    await aivaSays("Message save ho gaya, Asha ko bata diya jayega. Dhanyavaad Ravi ji, namaste!", {
      type: "function_call",
      call_id: "call_end_1",
      name: "end_call",
      arguments: "{}",
    });
    await next("conversation.item.create");
    // The gateway now waits END_CALL_GRACE_MS and hangs up; /hangup closes this socket.
  })().catch((error: unknown) => mockLog.error(String(error)));
});

// ---------------------------------------------------------------- run

async function waitFor<T>(probe: () => T | null | undefined, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function report(record: CallRecord): string[] {
  const failures: string[] = [];
  const check = (ok: boolean, what: string) => {
    if (!ok) failures.push(what);
  };
  const accept = control.find((c) => c.verb === "accept")?.body ?? {};
  const toolNames = ((accept.tools as { name: string }[] | undefined) ?? []).map((t) => t.name);
  check(accept.type === "realtime", "accept body has type=realtime");
  check(toolNames.includes("create_callback_task") && toolNames.includes("end_call"), "accept body declares the tools");
  check(control.map((c) => c.verb).join(",") === "accept,hangup", `control calls were accept,hangup (got ${control.map((c) => c.verb).join(",")})`);
  check(record.status === "COMPLETED", `status COMPLETED (got ${record.status})`);
  check(record.from === "+919876543210" && record.hops === 1, "caller number and diversion parsed");
  check(record.transcript.length === 6 && record.transcript.every((e) => !e.pending), `6 transcript turns (got ${record.transcript.length})`);
  check(record.transcript[1]?.speaker === "caller", "caller's first turn is in order");
  check(record.tasks.length === 1 && record.tasks[0]?.callerName === "Ravi (courier)", "message saved");
  check(record.usage.responses === 4 && record.usage.audioOutTokens === 640, "usage summed across responses");
  check(record.summary?.callerName === "Ravi", "summary stored");

  console.log("\n─── Simulated call ───────────────────────────────");
  for (const entry of record.transcript) console.log(`${entry.speaker === "caller" ? "Caller" : "AIVA  "}: ${entry.text}`);
  console.log(`\nMessage: ${record.tasks.map((t) => `${t.urgency}: ${t.reason}`).join(" | ")}`);
  console.log(`Summary: ${record.summary?.summary ?? record.summaryError}`);
  console.log(`Usage:   ${JSON.stringify(record.usage)}`);
  console.log(`Cost:    ${record.cost?.totalUsd ?? "not priced"}${record.cost?.missingRates.length ? ` (set ${record.cost.missingRates.length} RATE_USD_* vars to price it)` : ""}`);
  console.log(failures.length ? `\nFAIL:\n - ${failures.join("\n - ")}` : "\nPASS: all end-to-end checks");
  return failures;
}

const rateEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("RATE_USD_")));
const config = loadConfig({
  ...rateEnv,
  PORT: String(GATEWAY_PORT),
  OPENAI_API_KEY: API_KEY,
  OPENAI_WEBHOOK_SECRET: WEBHOOK_SECRET,
  OPENAI_API_BASE: `http://localhost:${MOCK_PORT}/v1`,
  OPENAI_REALTIME_WS: `ws://localhost:${MOCK_PORT}/v1/realtime`,
  OWNER_NAME: "Asha",
  TAKEOVER_TARGET_URI: "tel:+919800000001",
  ADMIN_TOKEN,
  END_CALL_GRACE_MS: String(Math.round(4000 * pace)),
  DATA_DIR: "./data/sim",
});

await new Promise<void>((resolve) => mock.listen(MOCK_PORT, resolve));
const gateway = await startGateway(config, consoleLogger("[gateway] "));
console.log(`\nViewer: http://localhost:${GATEWAY_PORT}  (admin token: ${ADMIN_TOKEN})\n`);
if (!once) await sleep(4000); // time to open the viewer before the phone "rings"

const event = Buffer.from(
  JSON.stringify({
    object: "event",
    id: `evt_${CALL_ID}`,
    type: "realtime.call.incoming",
    created_at: Math.floor(Date.now() / 1000),
    data: {
      call_id: CALL_ID,
      sip_headers: [
        { name: "From", value: '"Ravi" <sip:+919876543210@trunk.sim;user=phone>;tag=sim' },
        { name: "To", value: "<sip:+918000000000@sip.api.openai.com>" },
        { name: "Diversion", value: "<sip:+919800000001@carrier.sim>;reason=user-busy;counter=1" },
        { name: "Call-ID", value: "sim-call@trunk.sim" },
      ],
    },
  }),
);
const response = await fetch(`http://localhost:${GATEWAY_PORT}/webhooks/openai`, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...signWebhook(event, WEBHOOK_SECRET, `wh_${CALL_ID}`) },
  body: event,
});
if (!response.ok) throw new Error(`Gateway rejected the webhook: ${response.status}`);

let failures: string[];
try {
  const record = await waitFor(() => {
    const r = gateway.store.get(CALL_ID);
    return r && (r.summary || r.summaryError) ? r : null;
  }, once ? 15_000 : 120_000);
  failures = report(record);
} catch (error) {
  failures = [String(error)];
  console.error(`\nFAIL: ${String(error)}`);
}

if (once) {
  await gateway.stop();
  wss.close();
  mock.closeAllConnections();
  mock.close();
  process.exit(failures.length ? 1 : 0);
} else {
  console.log(`\nThe viewer is still running at http://localhost:${GATEWAY_PORT}. Press Ctrl+C to stop.`);
}
