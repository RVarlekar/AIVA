# AIVA spec review

Reviewed: 2026-11-18
Source: [AIVA-project-archive.md](AIVA-project-archive.md)

Labels used below:
- **Verified**: checked against the official docs on 2026-11-18.
- **Test**: the docs can't settle it; prove it in the Phase 0 proof of concept.

## Verdict

The product idea is sound, and the spec is honest about what Android and iOS won't allow. Three things need fixing before any app code is written:

1. The spec never says **how a call actually gets from the user's phone to the AI** for one caller but not another. This is the core mechanism of the product, and it is missing.
2. The biggest risk, **Indian telecom regulation**, sits in the last phase. It should be the first thing settled.
3. **Human takeover** as described can create a forwarding loop.

The spec also still carries leftovers from the earlier call-centre design, and it has two roadmaps that disagree.

---

## Must fix

### 1. The routing mechanism is missing

**Verified (Android `CallScreeningService`):**
- The service can only allow, silence, block or reject a call.
- It **cannot** answer, forward or redirect a call, or access the call's audio.
- It must respond within **5 seconds** of being bound, or the framework ignores it.
- Rejecting a call disconnects it "as if the user had manually rejected it".
- Calls from saved contacts reach the service only if the user has granted `READ_CONTACTS`. This comes from a summarised part of the page, so confirm it on a device.

So the design that actually works is:

| Step | Android | iOS |
|---|---|---|
| One-time setup | User turns on carrier *conditional* forwarding (busy, no answer, unreachable) to the AIVA number | Same |
| Caller the rules send to AI | Screening service **rejects** the call → the carrier treats it as busy → busy-forwarding sends it to AIVA | Not possible per caller. Only calls the user declines or doesn't answer reach AIVA |
| Caller the rules let through | The phone rings normally. If unanswered, no-answer forwarding sends it to AIVA | Same |
| Where rules run | **On the device.** The 5-second limit leaves no time for a backend round trip | No per-call hook |

Consequences:
- **Test:** Does a screening-service rejection trigger busy-forwarding on Jio, Airtel and Vi (VoLTE and non-VoLTE)? The whole Android rule system depends on this.
- **Test:** What happens on iOS to a call blocked through a Call Directory Extension? Is it forwarded, sent to voicemail, or dropped?
- "Always forward" (unconditional) mode means the phone never rings, so screening rules do nothing and takeover breaks (see #3). Don't make it the default.
- **Setting up forwarding.** Third-party Android apps have no public API to set call forwarding. Plan to pre-fill the dialer with the MMI code (`ACTION_DIAL`) for the user to confirm. On iOS, `tel:` links containing `*` or `#` are not dialled, so the user must type the code themselves. Codes differ between carriers, so ship a per-carrier code table and a "verify forwarding" test call.
- On iOS, per-contact rules can only show up in the UI as "what AIVA does when you decline or miss a call from X". Say so in the product copy.

### 2. Settle Indian regulation in Phase 0, not Phase 6

Forwarding a mobile call to a virtual number and bridging it over SIP to an AI service may raise DoT licensing and toll-bypass questions. Outbound AI calls also fall under TRAI's calling rules. Get a written answer from the Indian telephony provider you choose, and ideally from a telecom lawyer, before writing app code.

- **Verified:** OpenAI runs an India SIP endpoint (`sip-in.api.openai.com`) as well as global and EU ones. This may help keep call media in India. Confirm with the provider and the lawyer whether it's enough.
- Name the actual law in the spec: the **DPDP Act 2023** and its Rules, not just "data-protection obligations". Callers are third parties whose voice and words you process, so the spec needs a lawful basis, a disclosure at the start of each call, retention limits, and deletion.

### 3. Human takeover can loop

Suppose AIVA transfers the caller back to the user's own mobile number while forwarding is on:
- With unconditional forwarding, the call bounces straight back to AIVA.
- With busy or no-answer forwarding, it bounces back whenever the user declines or misses it.

**Fix:**
- Ring the user through the **app** instead: a VoIP call via CallKit or the Android Telecom framework, joined to the cloud call. Or transfer to a SIP destination you control.
- Add loop detection: check the Diversion / History-Info headers and cap the number of hops.

**Verified (OpenAI SIP):**
- Calls can be transferred with a REFER endpoint (`.../refer`, `tel:` or `sip:` targets) and hung up through the API.
- The server can attach a "sideband" WebSocket that receives transcripts and events.
- The docs do **not** describe streaming live audio out to a listener.

So "listen live", as opposed to reading the live transcript, is unproven with direct OpenAI SIP. If you need it, put your own media layer (for example LiveKit or FreeSWITCH) between the carrier and the model. Decide this in Phase 0.

### 4. Treat the caller as untrusted

Unknown callers talk to an AI that, as the spec stands, has tools such as `get_contact_details()` and `get_user_preferences()`. A caller can social-engineer it ("I'm his wife, what's his address?") or try prompt injection.

- Give the **caller-facing** AI only: `create_call_summary`, `create_callback_task`, `request_human_transfer` and `end_ai_call`. Pre-load the caller's display name before the call starts, rather than giving the AI a lookup tool.
- Keep tools that return the owner's data out of caller-facing sessions entirely. Enforce this on the backend; don't rely on the prompt.
- **Verified:** OpenAI's docs say SIP headers are untrusted caller metadata. They also say to verify the `webhook-signature` and de-duplicate by `webhook-id`. Use that to meet the spec's own "idempotent lifecycle" requirement.
- Emergencies: the AI cannot call 112. It should tell the caller to dial 112 and send the owner a high-priority alert.

---

## Should fix

5. **Stale content.**
   - Conversation 2 (call centre, Twilio, tickets, `get_order_status()`) has been superseded. Mark it as historical so nobody builds it.
   - OpenAI's docs now show a newer **Live API** (`/v1/live/sessions/...`) alongside the legacy **Realtime SIP** API (`/v1/realtime/calls/...`). They use different event names and endpoints, and outbound SIP calls are documented only in the newer one. Pick one in Phase 0 and update the spec's "OpenAI Realtime" wording to match.
   - **Verified limits:** a call can ring for at most 3 minutes and stay connected for at most 2 hours.
6. **Two roadmaps disagree.** The Part 1 phases and the Part 4 releases don't match. The MVP includes forwarding but leaves screening for 1.1, and transcripts and summaries (the core value) don't arrive until 1.3. Replace both with the single build order at the end of this review.
7. **API gaps.** Add:
   - a live transcript stream (WebSocket or SSE) for the live call screen
   - forwarding setup and verification status
   - virtual number provisioning
   - outbound task status
   - `DELETE` for calls, transcripts and recordings
   - account deletion and data export (DPDP rights)
   - the telephony and OpenAI webhook endpoints
8. **Call states.** Add the device-side outcomes (`SCREENED_ALLOWED`, `SCREENED_TO_AI`) and `FORWARDED`. Without them the history can't explain why a call went to the AI.
9. **Android manifest.**
   - The VoIP call service on Android 14+ needs the `phoneCall` foreground service type (`FOREGROUND_SERVICE_PHONE_CALL`), not only the microphone type.
   - Consider Jetpack `core-telecom` for the takeover VoIP leg.
   - The example manifest leaves out the foreground-service permissions that the permissions table lists.
10. **iOS.**
    - A PushKit VoIP push must report an incoming CallKit call every time. Use it only to ring the user for takeover, never for "AIVA is on a call" status.
    - Use time-sensitive notifications and a Live Activity for live status.
    - Live Caller ID Lookup needs Apple's approval and a privacy-preserving lookup server. Leave it out of v1.
11. **Contacts privacy.** The rules run on the device anyway, so keep the contact list there. Upload only what the cloud AI needs, such as VIP display names for greetings. This also makes the Play Store user-data disclosure lighter.
12. **Name.** "AIVA" is already the name of an established AI music-composition product. That is a real trademark risk in the same software class. Run a trademark search before doing any brand work.
13. **Cost and language.** The AI's cost per minute will decide the business model (Q3), so measure it in Phase 0. Test Hindi and Hinglish quality with real callers early.

---

## Recommended answers to the open questions

| # | Question | Recommendation | Why |
|---|---|---|---|
| Q1 | Final name | Keep "AIVA" as a codename only. Choose the final name after a trademark search | An existing AI product already uses the name |
| Q2 | Default incoming behaviour | Conditional forwarding (busy + no answer + unreachable). On Android, screening rules send chosen callers to the AI | "Always forward" disables screening and breaks takeover |
| Q3 | Business model | A free tier with a monthly cap on AI minutes, plus a premium subscription. Set the numbers after Phase 0 | Every AI minute costs real money |

---

## Build order (replaces both roadmaps)

| Phase | Scope | Exit criteria |
|---|---|---|
| **0. Telephony POC** (no app) | Indian provider number → forwarding from real Jio, Airtel and Vi SIMs → OpenAI SIP (India endpoint) → webhook → accept → sideband transcript → summary | Screening-reject triggers busy-forwarding on each carrier; takeover works with no loop; Hindi quality is acceptable; cost per minute is known; regulatory answer is in writing. **Go / no-go.** |
| 1. Backend MVP | Auth, calls, transcripts, summaries, rules, webhooks, deletion | Signed, idempotent webhooks; audit log |
| 2. Android | Screening rules, forwarding setup and verification, live call screen, takeover | End-to-end on 3 carriers |
| 3. iOS | Forwarding setup, notifications and Live Activity, CallKit takeover | End-to-end on 3 carriers |
| 4. Outbound AI calls | Only after regulatory sign-off for outbound | Consent, opt-out list, rate limits |
| 5. Launch | Security testing, DPDP compliance, store review, billing, monitoring | |
