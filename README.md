# AIVA: personal AI call assistant

AIVA answers the calls you decline or miss, talks to the caller in English or Hindi, takes a message, and lets you take the call over. "AIVA" is a working name only (see the spec review).

| Where | What |
|---|---|
| [docs/AIVA-project-archive.md](docs/AIVA-project-archive.md) | The original product spec and conversation archive |
| [docs/spec-review.md](docs/spec-review.md) | Review of the spec: required fixes, answers to the open questions, build order |
| [docs/phase-0-test-plan.md](docs/phase-0-test-plan.md) | The real-world tests that decide go / no-go |
| [poc/voice-gateway](poc/voice-gateway/README.md) | Phase 0 proof of concept: OpenAI SIP call handling with a live viewer |

## Status

Phase 0 in progress. The voice gateway is built and tested against a mock of OpenAI (`npm run sim`). The real-network tests (provider, carriers, quality, cost, regulation) haven't been run yet.
