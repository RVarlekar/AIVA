# AIVA voice gateway: Phase 0 proof of concept

A small Node.js service that answers forwarded phone calls with OpenAI's Realtime SIP API. It exists to answer the Phase 0 questions in [../../docs/phase-0-test-plan.md](../../docs/phase-0-test-plan.md), not to become the product backend. Phase 1 replaces the JSON file store with PostgreSQL and adds accounts.

What it does on each call:

1. Verifies OpenAI's signed `realtime.call.incoming` webhook and ignores repeat deliveries.
2. Reads the caller number and carrier diversion headers, and runs the **loop guard** (see below).
3. Accepts the call with AIVA's caller-safe instructions and tools, then attaches the server-side "sideband" WebSocket.
4. Builds the live transcript in speaking order, saves the caller's message (`create_callback_task`), flags "wants to talk to you" (`request_human_transfer`), and hangs up when AIVA says goodbye (`end_call`).
5. On **Take over**, AIVA tells the caller it's connecting them, then the call is transferred (SIP REFER) to `TAKEOVER_TARGET_URI`.
6. After the call: totals token usage, estimates the cost per minute, and writes a summary with the Responses API.

A viewer at `http://localhost:8787` shows calls live, with Take over and Hang up buttons.

## Try it without any accounts

```bash
npm install
```

```bash
npm run sim
```

This runs the real gateway against a local mock of OpenAI and plays a scripted Hinglish call. Open the URL it prints and paste the admin token it prints. `npm run sim -- --once` runs a fast version and exits with a pass/fail check. Set any `RATE_USD_*` variables to see a priced cost.

## Run it with real calls

You need: an OpenAI API key, an Indian SIP provider that can route a number to OpenAI over **SIP TLS with SRTP media**, and a public HTTPS URL for the webhook.

1. `cp .env.example .env` and fill it in. Generate `ADMIN_TOKEN` with the command in the file.
2. Expose the gateway (cloudflared is installed on this machine):

   ```bash
   cloudflared tunnel --url http://localhost:8787
   ```

3. In the OpenAI dashboard: **Project → Webhooks**, add `https://<tunnel-host>/webhooks/openai` for the event `realtime.call.incoming`, and put the signing secret in `OPENAI_WEBHOOK_SECRET`.
4. At the SIP provider, route the virtual number to `sip:<project-id>@sip-in.api.openai.com;transport=tls` (the India endpoint; `sip.api.openai.com` is the global one). The project id starts with `proj_`.
5. On your own SIM, turn on conditional call forwarding to the virtual number (codes are in the test plan).
6. `npm start`, open `http://localhost:8787`, and call your mobile from another phone. Decline it, and AIVA should answer.

## The loop guard

**Take over** transfers the caller to your phone. If you decline or miss it, your phone's busy/no-answer forwarding sends the caller straight back to AIVA. The new call is treated as a **bounce** when the caller was transferred to you within `BOUNCE_WINDOW_SEC`, when it arrives from the AIVA number itself, or when the carrier reports `MAX_DIVERSIONS` or more diversions. A bounced call is answered in message-only mode: the transfer tool isn't offered and Take over is refused. The caller can't ring round in circles.

Test T5 in the test plan checks this on real networks. The REFER leg's caller ID and the Diversion headers depend on the provider and carrier.

## Security

- `/api/*` (the viewer, Take over, Hang up) needs `ADMIN_TOKEN`. The tunnel exposes the whole server, so keep the token long and private.
- Webhooks are checked with the Standard Webhooks scheme. A test cross-checks this against the reference library.
- SIP headers are treated as untrusted. The caller's display name never goes into the prompt. A fake `<sip:...>` hidden in a display name is ignored.
- The caller-facing AI has no tool that returns your data. Tool arguments are validated and size-capped. A call is capped at `MAX_CALL_SECONDS`.
- If the monitoring socket drops mid-call, the gateway hangs the call up rather than leave the AI running unmonitored.
- `data/` holds call transcripts, which are personal data about callers. It is git-ignored; delete it when you're done testing.

## Not yet verified against live OpenAI

The unit tests and the simulator use a mock that follows OpenAI's documented Realtime protocol. These still need a real call (test T3):

- The event names in [src/openai/realtimeEvents.ts](src/openai/realtimeEvents.ts). This is the only file that knows the Realtime protocol.
- `tool_choice: "none"` on the takeover announcement's `response.create`.
- The model names in `.env.example`. Check them against your account.
- How OpenAI's newer **Live API** (`/v1/live/...`) compares. It isn't supported here. Switching means a new `CallControl` and a new version of `realtimeEvents.ts`; nothing else changes.
- Hearing the call live in the app. OpenAI's SIP docs only describe transcript-level monitoring.

## Layout

| Path | What |
|---|---|
| `src/app.ts` | HTTP routes: webhook, admin API, server-sent events, viewer |
| `src/calls/callManager.ts` | One call from webhook to summary: tools, takeover, hangup |
| `src/calls/loopGuard.ts`, `src/calls/sip.ts` | Bounce detection; SIP header parsing |
| `src/ai/` | Caller-facing instructions, tools, accept-session config, summary |
| `src/openai/` | Realtime SIP call control, sideband socket, event mapping |
| `src/webhook/` | Signature verification, repeat-delivery filter |
| `src/cost.ts` | Cost estimate from usage and `RATE_USD_*` |
| `public/index.html` | The live viewer |
| `scripts/simulate.ts` | Mock OpenAI + scripted call |
| `test/` | 63 tests (`npm test`) |
