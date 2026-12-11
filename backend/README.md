# Sensei Go backend

The backend supports two providers behind the same streaming contract:

- `mock` — default when no API key is present; canned local responses for UI development.
- `openai` — real streaming explanations and image understanding through the Responses API.

Explicit verbatim requests are served directly from the source-preserving text
captured by the extension. They do not call a model, so wording stays exact and
the turn does not consume provider output tokens.

Read [`../docs/BACKEND.md`](../docs/BACKEND.md) for the request/response schema,
prompt rules, cancellation semantics, and guardrails.

## Run with the mock provider

```bash
cd backend
GOWORK=off go run .
```

## Run with OpenAI

```bash
cd backend
SENSEI_PROVIDER=openai \
OPENAI_API_KEY=your-project-key \
SENSEI_DEV_TOKEN=choose-a-session-secret \
GOWORK=off go run .
```

Put the same `SENSEI_DEV_TOKEN` value in the extension's Settings. Never put
`OPENAI_API_KEY` in the extension.

The adapter uses `gpt-6.2-sol` by default. Override it when needed:

```bash
SENSEI_OPENAI_MODEL=gpt-6.2-astra
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SENSEI_PROVIDER` | `openai` when `OPENAI_API_KEY` exists; otherwise `mock` | Provider selection. |
| `OPENAI_API_KEY` | — | OpenAI project key, server-side only. |
| `SENSEI_OPENAI_MODEL` | `gpt-6.2-sol` | Text-and-vision model. |
| `SENSEI_OPENAI_BASE_URL` | `https://api.openai.com/v1` | Responses API base URL; useful for protocol tests or compatible gateways. |
| `SENSEI_OPENAI_REASONING_EFFORT` | `low` | Keeps first-word latency appropriate for spoken explanations. |
| `SENSEI_MAX_OUTPUT_TOKENS` | `600` | Hard provider output ceiling. |
| `SENSEI_DAILY_TURN_LIMIT` | `200` for real providers | In-memory daily model-call cap per token/IP. Set `0` to disable. |
| `SENSEI_PROVIDER_TIMEOUT_MS` | `90000` | Upstream turn timeout. |
| `SENSEI_DEV_TOKEN` | empty | Optional bearer token required from the extension. Use one outside localhost. |
| `SENSEI_ADDR` | `127.0.0.1:8787` | Listen address. |
| `SENSEI_MOCK_DELAY_MS` | `40` | Delay between mock chunks. |

The OpenAI request is stateless (`store: false`) and sends bounded conversation
history on every turn. Provider abuse-monitoring retention is a separate account
policy; `store: false` does not by itself guarantee Zero Data Retention.

## Implemented safeguards

- SSE `meta → delta* → done` streaming.
- Client cancellation propagates through the Go request context to the provider.
- Source text and frames are never logged.
- Bounded body, utterance, context, image, history, and output sizes.
- Per-session/IP minute rate limiting.
- Optional constant-time bearer authentication.
- Prompt-injection delimiters with escaped document text.
- `store: false` on every Responses API request.
- Exact local handling for explicit verbatim reading.
- Protocol, vision-payload, race, and cancellation integration tests.

## Remaining production hardening

1. Replace the in-memory rate limiter with shared persistent per-user budgets.
2. Add a pairing/login flow that mints short-lived, revocable session tokens.
3. Put TLS and a buffering-disabled reverse proxy in front of the service.
4. Add content-free latency, failure, token, and cost telemetry.
5. Confirm the provider retention policy required for the intended users.

`GOWORK=off` avoids a parent `go.work` that references unrelated modules.
