# Sensei backend (development stub)

This is a **mock** Go server that implements the full streaming contract so the
Chrome extension can be tested before model integration. It does not call any
LLM and has no API keys. Replies are canned summaries of the provided context.

**Read [`../docs/BACKEND.md`](../docs/BACKEND.md) for the request/response
contract, prompt guidance, cancellation semantics, and production guardrails.**
When you build the real backend, replace `buildReply` with your provider call
and keep the transport/validation patterns.

## Run

```bash
cd backend
GOWORK=off go run .
# Sensei dev backend listening on http://127.0.0.1:8787
```

Then open the extension side panel → Settings → Backend URL
`http://127.0.0.1:8787` → **Test connection**.

- Health: `GET /health`
- Turn: `POST /v1/turn` (SSE)
- Optional auth: `SENSEI_DEV_TOKEN=dev-secret go run .`
- Address: `SENSEI_ADDR=127.0.0.1:8787`
- Stream delay: `SENSEI_MOCK_DELAY_MS=40`

`GOWORK=off` avoids a parent `go.work` that references unrelated modules.

## What the stub demonstrates

- SSE `meta` → `delta`* → `done` streaming and client-abort handling
- Bounded request validation (body, utterance, context, image)
- Per-session/IP rate limiting with `429`
- Optional bearer auth with constant-time comparison
- CORS and SSE proxy headers
- No logging of page text, images, or transcripts
- Canned "explain first" and explicit "read out loud" responses
- Frame receipt acknowledgment (without vision analysis)

## Production TODOs

1. Replace `buildReply` with a streaming provider call (OpenAI, Anthropic,
   Gemini, local vLLM, …). Stream provider deltas into `stream.send("delta", …)`.
   Cancel upstream when `r.Context()` is done.
2. Add the Sensei system prompt and bounded turn assembly from
   `docs/BACKEND.md`.
3. Add persistent per-user budgets, daily caps, and short-lived session tokens.
4. Disable provider retention and content logging; keep TLS in front.
5. Add integration tests for cancellation, rate limits, malformed payloads, and
   provider failures.

The extension never sends provider keys. Do not add any.
